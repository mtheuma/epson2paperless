import net from "node:net";
import tls from "node:tls";
import {
  buildIsPacket,
  buildLockPacket,
  buildUnlockPacket,
  parseIsPacket,
  type IsPacket,
} from "./protocol.js";
import { createLogger } from "./logger.js";
import { MAX_JOBS, MAX_JOB_NAME_CODE_UNITS, isValidJobName } from "./job-names.js";

const log = createLogger("job-control");

const DEFAULT_JOB_CONTROL_PORT = 1865;
const DEFAULT_TIMEOUT_MS = 3000;
const JOB_LOCK_TIMEOUT_SECONDS = 30;
// Sanity cap on a declared IS payload length. Job-control replies are a handful
// of bytes; anything past this signals a desynced stream, so fail fast instead
// of blocking read() until the timeout.
const MAX_JOB_REPLY_PAYLOAD = 65536;
// How much of a buffer that never became a packet goes in the debug log.
// Unlike a packet, it has no length the reader has checked.
const MAX_UNPARSED_BYTES_LOGGED = 64;

export type JobControlSocketFactory = (host: string, port: number) => net.Socket;

/**
 * TLS settings for a printer whose port 1865 is TLS. They mirror the scan
 * session's: the same SNI name, and the same optional sha256 pin.
 */
export interface JobControlTlsOptions {
  servername: string;
  certFingerprint?: string;
}

export interface JobControlOptions {
  printerIp: string;
  port?: number;
  timeoutMs?: number;
  /** Set when the printer speaks TLS on this port; unset means plain TCP. */
  tls?: JobControlTlsOptions;
  socketFactory?: JobControlSocketFactory;
}

/**
 * Job control failed before the exchange began: nothing was written to the
 * printer, so trying again is safe. `noWelcome` narrows that to "connected,
 * and not one byte came back", which on a plain connection is what a TLS-only
 * port looks like. A wrong or malformed first packet is neither: the printer
 * answered, and the transport is not in question.
 */
export class JobControlStartError extends Error {
  readonly beforeExchange = true;
  constructor(
    message: string,
    readonly noWelcome: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const JOBW_DUMMY_COMMAND = Buffer.from(
  "4a4f425700000000000000000000000000000000011a18000000000a0000440075006d006d00790003000000020000020100",
  "hex",
);
const JOBR_COMMAND = Buffer.from("JOBR", "ascii");

export function buildJobPacket(command: Buffer, replySize: number): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(command.length, 0);
  header.writeUInt32BE(replySize, 4);
  return buildIsPacket(0x2300, Buffer.concat([header, command]));
}

export function buildDummyJobWritePacket(): Buffer {
  return buildJobPacket(JOBW_DUMMY_COMMAND, 0);
}

/**
 * A JOBW list uses array order as the zero-based job number (issue #295).
 * Keep the existing dummy record's opaque trailing metadata for every name;
 * this packet advertises choices, not the actual scan settings.
 */
export function buildNamedJobWritePacket(names: readonly string[]): Buffer {
  if (names.length < 1 || names.length > MAX_JOBS) {
    throw new Error(`JOBW requires 1-${MAX_JOBS} jobs`);
  }
  const trailer = JOBW_DUMMY_COMMAND.subarray(-10);
  const records = names.map((name, index) => {
    if (!isValidJobName(name)) {
      throw new Error(
        `JOBW job ${index + 1} needs a non-blank name of at most ${MAX_JOB_NAME_CODE_UNITS} UTF-16 code units without control or invalid characters`,
      );
    }
    const encoded = Buffer.from(name, "utf16le");
    const prefix = Buffer.alloc(3);
    prefix.writeUInt16LE(encoded.length, 0);
    return Buffer.concat([prefix, encoded, trailer]);
  });
  const body = Buffer.concat([Buffer.alloc(1), ...records]);
  const header = Buffer.from(JOBW_DUMMY_COMMAND.subarray(0, 26));
  header[20] = names.length;
  header[21] = header.length;
  header.writeUInt32LE(body.length, 22);
  return buildJobPacket(Buffer.concat([header, body]), 0);
}

export function buildJobReadPacket(): Buffer {
  return buildJobPacket(JOBR_COMMAND, 8);
}

export async function runJobListCommit(
  opts: JobControlOptions,
  names?: readonly string[],
): Promise<void> {
  const packet = names === undefined ? buildDummyJobWritePacket() : buildNamedJobWritePacket(names);
  await runJobControl(opts, packet, 0, "JOBW");
}

export async function runJobNumberCommit(opts: JobControlOptions): Promise<Buffer> {
  return runJobControl(opts, buildJobReadPacket(), 8, "JOBR");
}

async function runJobControl(
  opts: JobControlOptions,
  jobPacket: Buffer,
  expectedReplyBytes: number,
  label: "JOBW" | "JOBR",
): Promise<Buffer> {
  const port = opts.port ?? DEFAULT_JOB_CONTROL_PORT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tlsOpts = opts.tls;
  const socketFactory =
    opts.socketFactory ??
    (tlsOpts
      ? (host, p) =>
          tls.connect({
            host,
            port: p,
            // Printers present a self-signed cert; the pin below is the check.
            rejectUnauthorized: false,
            servername: tlsOpts.servername,
            minVersion: "TLSv1.2",
            maxVersion: "TLSv1.2",
          })
      : (host, p) => net.connect(p, host));
  const socket = socketFactory(opts.printerIp, port);
  const reader = new IsPacketReader(socket, timeoutMs);
  let locked = false;

  try {
    try {
      await waitForConnect(socket, timeoutMs, label, tlsOpts ? "secureConnect" : "connect");
    } catch (err) {
      throw new JobControlStartError(messageOf(err), false, { cause: err });
    }
    if (tlsOpts?.certFingerprint) {
      const actual = (socket as tls.TLSSocket).getPeerCertificate?.()?.fingerprint256;
      if (actual !== tlsOpts.certFingerprint) {
        throw new Error(
          `${label}: printer cert fingerprint mismatch — expected ${tlsOpts.certFingerprint}, ` +
            `got ${actual ?? "(none)"}`,
        );
      }
    }

    try {
      await expectPacket(reader, 0x8000, `${label} welcome`);
    } catch (err) {
      // Silence only: once the printer has sent anything, it is a reply.
      if (reader.bytesReceived > 0) throw err;
      throw new JobControlStartError(messageOf(err), true, { cause: err });
    }
    socket.write(buildLockPacket(JOB_LOCK_TIMEOUT_SECONDS));

    await expectPacket(reader, 0xa100, `${label} lock ack`, (packet) => packet.payload[0] === 0x06);
    locked = true;
    socket.write(jobPacket);

    const jobReply = await expectPacket(reader, 0xa300, `${label} reply`);
    if (jobReply.payload.length !== expectedReplyBytes) {
      throw new Error(
        `${label} reply payload length ${jobReply.payload.length}, expected ${expectedReplyBytes} ` +
          `(payload=${jobReply.payload.toString("hex")})`,
      );
    }

    socket.write(buildUnlockPacket());
    await expectPacket(reader, 0xa101, `${label} unlock ack`);
    locked = false;
    socket.end();

    log.debug(`${label} control transaction completed`);
    return Buffer.from(jobReply.payload);
  } catch (err) {
    // If we acquired the lock but failed before unlocking, best-effort send an
    // UNLOCK so the printer doesn't sit locked for JOB_LOCK_TIMEOUT_SECONDS and
    // reject the scan-session lock that opens on this same port moments later.
    // end() flushes the UNLOCK then half-closes; fall back to destroy on throw.
    if (locked && !socket.destroyed) {
      try {
        socket.end(buildUnlockPacket());
      } catch {
        socket.destroy();
      }
    } else {
      // No error argument: the caller gets it from the throw below.
      socket.destroy();
    }
    throw err;
  } finally {
    reader.dispose(label);
  }
}

class IsPacketReader {
  private buffer = Buffer.alloc(0);
  private failure: Error | null = null;
  private closed = false;
  /** Every byte the printer has sent on this connection. */
  bytesReceived = 0;

  constructor(
    private readonly socket: net.Socket,
    private readonly timeoutMs: number,
  ) {
    // The waits listen only while they wait. These stay for the socket's
    // lifetime: an error or close in a gap between waits fails the next read
    // at once, and a late error during teardown can't go uncaught.
    socket.on("error", (err) => {
      this.failure ??= err;
      log.debug("job-control socket error", err);
    });
    socket.on("close", () => {
      this.closed = true;
    });
  }

  async read(label: string): Promise<IsPacket> {
    while (true) {
      this.assertSanePrefix(label);
      const packet = parseIsPacket(this.buffer);
      if (packet !== null) {
        // The whole packet, header included: parseIsPacket returns only the
        // type and payload. On a TLS port this log is the one place the
        // printer's job-control replies can be read (issue #260). They are a
        // few bytes each, and assertSanePrefix bounds a wrong one.
        log.debug(
          `${label}: received ${this.buffer.subarray(0, packet.totalSize).toString("hex")}`,
        );
        this.buffer = this.buffer.subarray(packet.totalSize);
        return packet;
      }

      if (this.failure) throw new Error(`${label}: ${this.failure.message}`);
      if (this.closed) throw new Error(`${label}: socket closed before packet arrived`);
      const chunk = await waitForData(this.socket, this.timeoutMs, label);
      this.bytesReceived += chunk.length;
      this.buffer = Buffer.concat([this.buffer, chunk]);
    }
  }

  /**
   * Drops the buffer. Bytes still in it never became a packet: a wrong prefix,
   * a packet cut short by a timeout or a close, or something sent after the
   * last packet read. They go to the debug log first, or it would say nothing
   * about them.
   */
  dispose(label: string): void {
    const left = this.buffer.length;
    if (left > 0) {
      const shown = this.buffer.subarray(0, MAX_UNPARSED_BYTES_LOGGED).toString("hex");
      const first = left > MAX_UNPARSED_BYTES_LOGGED ? `, first ${MAX_UNPARSED_BYTES_LOGGED}` : "";
      log.debug(
        `${label}: ${left} unparsed byte${left === 1 ? "" : "s"} from the printer${first}: ${shown}`,
      );
    }
    this.buffer = Buffer.alloc(0);
  }

  private assertSanePrefix(label: string): void {
    if (this.buffer.length >= 2 && (this.buffer[0] !== 0x49 || this.buffer[1] !== 0x53)) {
      throw new Error(
        `${label}: expected IS packet, got ${this.buffer.subarray(0, 2).toString("hex")}`,
      );
    }
    // Once the 12-byte IS header is buffered, sanity-cap the declared payload
    // length (offset 6, BE u32). Job-control replies are tiny; a wild size from
    // a desynced/corrupt stream would otherwise make read() block on more data
    // until the timeout. Fail fast with a clear framing error instead.
    if (this.buffer.length >= 12) {
      const declared = this.buffer.readUInt32BE(6);
      if (declared > MAX_JOB_REPLY_PAYLOAD) {
        throw new Error(
          `${label}: IS payload length ${declared} exceeds ${MAX_JOB_REPLY_PAYLOAD} — framing desync`,
        );
      }
    }
  }
}

async function expectPacket(
  reader: IsPacketReader,
  type: number,
  label: string,
  validate?: (packet: IsPacket) => boolean,
): Promise<IsPacket> {
  const packet = await reader.read(label);
  if (packet.type !== type) {
    // Include the reply payload so a rejected handshake is diagnosable from the
    // debug log alone (no pcap needed) — matters for the button-only scanners we
    // triage remotely without owning the hardware. See issue #128.
    throw new Error(
      `${label}: expected IS 0x${hex(type)}, got 0x${hex(packet.type)} (payload=${packet.payload.toString("hex")})`,
    );
  }
  if (validate && !validate(packet)) {
    throw new Error(`${label}: invalid payload ${packet.payload.toString("hex")}`);
  }
  return packet;
}

function waitForConnect(
  socket: net.Socket,
  timeoutMs: number,
  label: string,
  readyEvent: "connect" | "secureConnect",
): Promise<void> {
  // A TLS socket is "open" once TCP connects, before its handshake is done,
  // so only a plain socket can be ready already.
  if (readyEvent === "connect" && socket.readyState === "open") return Promise.resolve();
  // Name the stage that failed: a TLS handshake stalls or fails after TCP has
  // connected, and "connect" would point at the network, not the transport.
  const stage = readyEvent === "connect" ? "connect" : "TLS handshake";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label}: ${stage} timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off(readyEvent, onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(new Error(`${label}: ${stage} failed: ${err.message}`, { cause: err }));
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`${label}: socket closed before ${stage}`));
    };

    socket.once(readyEvent, onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function waitForData(socket: net.Socket, timeoutMs: number, label: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label}: read timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      cleanup();
      resolve(chunk);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`${label}: socket closed before packet arrived`));
    };

    socket.once("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hex(n: number): string {
  return n.toString(16).padStart(4, "0");
}
