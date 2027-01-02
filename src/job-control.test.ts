import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import net, { type Socket } from "node:net";
import tls from "node:tls";
import {
  JobControlStartError,
  buildDummyJobWritePacket,
  buildNamedJobWritePacket,
  buildJobReadPacket,
  runJobListCommit,
  runJobNumberCommit,
} from "./job-control.js";
import { getLogLevel, setLogLevel } from "./logger.js";
import { buildIsPacket, buildUnlockPacket } from "./protocol.js";
import { TEST_TLS_CERT, TEST_TLS_FINGERPRINT, TEST_TLS_KEY } from "./test-support/tls-test-cert.js";

describe("FF-680W job-control packet builders", () => {
  it("builds the JobList dummy JOBW packet observed in the Mac trace", () => {
    expect(buildDummyJobWritePacket().toString("hex")).toBe(
      "49532300000c0000003a00000000003200000000" +
        "4a4f425700000000000000000000000000000000011a18000000000a0000" +
        "440075006d006d00790003000000020000020100",
    );
  });

  it("builds the JobNumber JOBR packet observed in the Mac trace", () => {
    expect(buildJobReadPacket().toString("hex")).toBe(
      "49532300000c0000000c000000000004000000084a4f4252",
    );
  });
});

describe("named JOBW packet builder", () => {
  it("preserves every existing dummy-job byte for a named Dummy", () => {
    expect(buildNamedJobWritePacket(["Dummy"])).toEqual(buildDummyJobWritePacket());
  });

  it("encodes two jobs in order with the observed JOBW count and length layout", () => {
    // The TEST-A / TEST-B capture confirms the count, lengths and UTF-16LE
    // names. The record's opaque trailer deliberately matches our existing
    // dummy job instead of copying DCP's scan-specific metadata.
    const command =
      "4a4f425700000000000000000000000000000000021a3300000000" +
      "0c000054004500530054002d00410003000000020000020100" +
      "0c000054004500530054002d00420003000000020000020100";
    expect(buildNamedJobWritePacket(["TEST-A", "TEST-B"]).toString("hex")).toBe(
      "49532300000c0000005500000000004d00000000" + command,
    );
  });

  it("accepts 30 jobs and 30 UTF-16 code units, with the name length in bytes", () => {
    const names = Array.from({ length: 30 }, () => "😀".repeat(15));
    const packet = buildNamedJobWritePacket(names);
    const command = packet.subarray(20);
    expect(command[20]).toBe(30);
    expect(command[21]).toBe(26);
    expect(command.readUInt32LE(22)).toBe(1 + 30 * (3 + 60 + 10));
    expect(command.readUInt16LE(27)).toBe(60);
    expect(command.subarray(30, 90).toString("utf16le")).toBe(names[0]);
  });

  it.each([{ names: [] }, { names: Array.from({ length: 31 }, () => "A") }])(
    "rejects an invalid job count",
    ({ names }) => {
      expect(() => buildNamedJobWritePacket(names)).toThrow(/1-30 jobs/);
    },
  );

  it.each(["", "   ", "x".repeat(31), "😀".repeat(16), "A\u0000B", "A\nB", "\ud800"])(
    "rejects an invalid job name (%j)",
    (name) => {
      expect(() => buildNamedJobWritePacket([name])).toThrow(/job 1 needs a non-blank name/);
    },
  );
});

// Minimal scripted socket: replies to each write via `onWrite`, and records
// writes / end-payloads / destroy so the error-path behaviour is observable.
class FakeJobSocket extends EventEmitter {
  readonly readyState = "open" as const;
  readonly writes: Buffer[] = [];
  readonly ends: Buffer[] = [];
  destroyed = false;

  constructor(private readonly onWrite: (data: Buffer) => Buffer | null) {
    super();
  }

  write(data: Buffer): boolean {
    this.writes.push(data);
    const resp = this.onWrite(data);
    if (resp) setImmediate(() => this.emit("data", resp));
    return true;
  }

  end(data?: Buffer): this {
    if (data) this.ends.push(data);
    setImmediate(() => this.emit("close"));
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    setImmediate(() => this.emit("close"));
    return this;
  }
}

const asSocket = (f: FakeJobSocket): Socket => f as unknown as Socket;
const isType = (buf: Buffer): number => buf.readUInt16BE(2);

describe("runJobControl over TLS (issue #260)", () => {
  // A TLS socket is "open" as soon as TCP connects; the welcome only arrives
  // after the handshake. The fake reports its cert and fires secureConnect.
  class FakeTlsJobSocket extends FakeJobSocket {
    constructor(
      onWrite: (data: Buffer) => Buffer | null,
      private readonly fingerprint256: string,
    ) {
      super(onWrite);
    }
    getPeerCertificate(): { fingerprint256: string } {
      return { fingerprint256: this.fingerprint256 };
    }
  }

  const welcome = buildIsPacket(0x8000, Buffer.from([0x01, 0x04, 0x00, 0x00, 0x00]));
  const scripted = (data: Buffer): Buffer | null => {
    switch (isType(data)) {
      case 0x2100:
        return buildIsPacket(0xa100, Buffer.from([0x06]));
      case 0x2300:
        return buildIsPacket(0xa300, Buffer.alloc(0));
      case 0x2101:
        return buildIsPacket(0xa101, Buffer.alloc(0));
      default:
        return null;
    }
  };

  it("waits for the handshake, not the TCP connect, before the exchange", async () => {
    const fake = new FakeTlsJobSocket(scripted, "AA");
    const p = runJobListCommit({
      printerIp: "192.0.2.1",
      timeoutMs: 200,
      tls: { servername: "\x02" },
      socketFactory: () => asSocket(fake),
    });
    let settled = false;
    void p.then(
      () => (settled = true),
      () => (settled = true),
    );
    fake.emit("connect");
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(fake.writes).toEqual([]);

    fake.emit("secureConnect");
    setImmediate(() => fake.emit("data", welcome));
    await p;
    expect(fake.writes.map(isType)).toEqual([0x2100, 0x2300, 0x2101]);
  });

  it("writes the named list in the same commit transaction", async () => {
    const fake = new FakeTlsJobSocket(scripted, "AA");
    const names = ["TEST-A", "TEST-B"];
    const pending = runJobListCommit(
      {
        printerIp: "192.0.2.1",
        timeoutMs: 200,
        tls: { servername: "\x02" },
        socketFactory: () => asSocket(fake),
      },
      names,
    );
    fake.emit("secureConnect");
    setImmediate(() => fake.emit("data", welcome));
    await pending;
    expect(fake.writes.map(isType)).toEqual([0x2100, 0x2300, 0x2101]);
    expect(fake.writes[1]).toEqual(buildNamedJobWritePacket(names));
  });

  it("refuses a cert that does not match the pin, before sending anything", async () => {
    const fake = new FakeTlsJobSocket(scripted, "BB");
    const p = runJobListCommit({
      printerIp: "192.0.2.1",
      timeoutMs: 200,
      tls: { servername: "\x02", certFingerprint: "AA" },
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("secureConnect"));

    await expect(p).rejects.toThrow(
      /JOBW: printer cert fingerprint mismatch — expected AA, got BB/,
    );
    expect(fake.writes).toEqual([]);
    expect(fake.destroyed).toBe(true);
  });
});

describe("runJobControl against a real TLS server (issue #260)", () => {
  // A loopback printer: welcome on connect, then the job-control replies.
  // This runs the default socket factory, the handshake wait and the pin
  // against a real TLSSocket, which the fakes above cannot.
  async function withTlsPrinter<T>(
    run: (port: number, received: number[]) => Promise<T>,
  ): Promise<T> {
    const received: number[] = [];
    const server = tls.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (socket) => {
      socket.on("error", () => {});
      socket.write(buildIsPacket(0x8000, Buffer.from([0x01, 0x04, 0x00, 0x00, 0x00])));
      socket.on("data", (data: Buffer) => {
        const type = isType(data);
        received.push(type);
        if (type === 0x2100) socket.write(buildIsPacket(0xa100, Buffer.from([0x06])));
        if (type === 0x2300) socket.write(buildIsPacket(0xa300, Buffer.alloc(0)));
        if (type === 0x2101) socket.write(buildIsPacket(0xa101, Buffer.alloc(0)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      return await run(port, received);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("completes JOBW over TLS with the session's SNI name and a matching pin", async () => {
    await withTlsPrinter(async (port, received) => {
      await runJobListCommit({
        printerIp: "127.0.0.1",
        port,
        timeoutMs: 2000,
        tls: { servername: "\x02", certFingerprint: TEST_TLS_FINGERPRINT },
      });
      expect(received).toEqual([0x2100, 0x2300, 0x2101]);
    });
  });

  it("sends nothing to a server whose cert does not match the pin", async () => {
    await withTlsPrinter(async (port, received) => {
      const wrongPin = TEST_TLS_FINGERPRINT.replace(/^75/, "00");
      await expect(
        runJobListCommit({
          printerIp: "127.0.0.1",
          port,
          timeoutMs: 2000,
          tls: { servername: "\x02", certFingerprint: wrongPin },
        }),
      ).rejects.toThrow(/JOBW: printer cert fingerprint mismatch/);
      expect(received).toEqual([]);
    });
  });

  it("gets no welcome from the same server over plain TCP, and says so by type", async () => {
    await withTlsPrinter(async (port) => {
      await expect(
        runJobListCommit({ printerIp: "127.0.0.1", port, timeoutMs: 150 }),
      ).rejects.toMatchObject({ beforeExchange: true, noWelcome: true });
    });
  });
});

describe("runJobControl failures before the exchange", () => {
  it("does not call a wrong first packet a missing welcome", async () => {
    // The printer answered, so the transport is not in question.
    const fake = new FakeJobSocket(() => null);
    const p = runJobListCommit({
      printerIp: "192.0.2.1",
      timeoutMs: 200,
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("data", buildIsPacket(0xa100, Buffer.from([0x15]))));

    const err: unknown = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(JobControlStartError);
    expect((err as Error).message).toMatch(/JOBW welcome: expected IS 0x8000, got 0xa100/);
  });

  it("names the step and the TLS handshake when the handshake fails", async () => {
    // A plain-TCP listener: the ClientHello gets garbage back.
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end("not tls"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      const err: unknown = await runJobListCommit({
        printerIp: "127.0.0.1",
        port,
        timeoutMs: 1000,
        tls: { servername: "" },
      }).catch((e: unknown) => e);
      expect(err).toMatchObject({ beforeExchange: true, noWelcome: false });
      expect((err as Error).message).toMatch(/^JOBW: TLS handshake failed: /);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("runJobControl debug log (issue #260)", () => {
  // The printer's side of an exchange as an FF-680W sends it. Bytes 4-5 of its
  // IS header are 0x380c, which parseIsPacket does not return.
  const welcome = Buffer.from("49538000380c0000000500000104000000", "hex");
  const lockAck = Buffer.from("4953a100380c00000001000006", "hex");
  const unlockAck = Buffer.from("4953a101380c000000000000", "hex");
  const jobwReply = Buffer.from("4953a300380c000000000000", "hex");
  const jobrReplyHeader = Buffer.from("4953a300380c000000080000", "hex");
  const jobrReplyPayload = Buffer.from("0300020000020001", "hex");

  /** A printer that welcomes, acks the lock and unlock, and answers the job packet with `onJob`. */
  const printer = (onJob: (fake: FakeJobSocket) => Buffer | null): FakeJobSocket => {
    const fake: FakeJobSocket = new FakeJobSocket((data) => {
      switch (isType(data)) {
        case 0x2100:
          return lockAck;
        case 0x2300:
          return onJob(fake);
        case 0x2101:
          return unlockAck;
        default:
          return null;
      }
    });
    setImmediate(() => fake.emit("data", welcome));
    return fake;
  };

  /** Runs `exchange` at `level` and returns what job control logged during it. */
  const logged = async (
    level: "debug" | "info",
    exchange: () => Promise<unknown>,
  ): Promise<string[]> => {
    const previous = getLogLevel();
    setLogLevel(level);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await exchange();
      const marker = "[job-control] ";
      return logSpy.mock.calls
        .map((c) => c.map(String).join(" "))
        .filter((line) => line.includes(marker))
        .map((line) => line.slice(line.indexOf(marker) + marker.length));
    } finally {
      logSpy.mockRestore();
      setLogLevel(previous);
    }
  };

  const jobw = (): Promise<void> => {
    const fake = printer(() => jobwReply);
    return runJobListCommit({ printerIp: "192.0.2.9", socketFactory: () => asSocket(fake) });
  };

  it("logs each packet the printer sends whole, header included", async () => {
    expect(await logged("debug", jobw)).toEqual([
      "JOBW welcome: received 49538000380c0000000500000104000000",
      "JOBW lock ack: received 4953a100380c00000001000006",
      "JOBW reply: received 4953a300380c000000000000",
      "JOBW unlock ack: received 4953a101380c000000000000",
      "JOBW control transaction completed",
    ]);
  });

  it("logs none of it above debug", async () => {
    expect(await logged("info", jobw)).toEqual([]);
  });

  it("logs a packet that arrives in two chunks once, whole", async () => {
    // The JOBR reply's header and payload are separate segments on the wire.
    const fake = printer((socket) => {
      setTimeout(() => socket.emit("data", jobrReplyPayload), 5);
      return jobrReplyHeader;
    });
    const lines = await logged("debug", () =>
      runJobNumberCommit({ printerIp: "192.0.2.9", socketFactory: () => asSocket(fake) }),
    );
    expect(lines).toEqual([
      "JOBR welcome: received 49538000380c0000000500000104000000",
      "JOBR lock ack: received 4953a100380c00000001000006",
      "JOBR reply: received 4953a300380c0000000800000300020000020001",
      "JOBR unlock ack: received 4953a101380c000000000000",
      "JOBR control transaction completed",
    ]);
  });

  it("logs the bytes of a packet the printer never finished", async () => {
    // The reply header declares 8 bytes; 4 arrive, then nothing.
    const cutShort = Buffer.concat([jobrReplyHeader, jobrReplyPayload.subarray(0, 4)]);
    const fake = printer(() => cutShort);
    const lines = await logged("debug", () =>
      expect(
        runJobNumberCommit({
          printerIp: "192.0.2.9",
          timeoutMs: 50,
          socketFactory: () => asSocket(fake),
        }),
      ).rejects.toThrow(/JOBR reply: read timeout after 50ms/),
    );
    expect(lines).toEqual([
      "JOBR welcome: received 49538000380c0000000500000104000000",
      "JOBR lock ack: received 4953a100380c00000001000006",
      "JOBR: 16 unparsed bytes from the printer: 4953a300380c00000008000003000200",
    ]);
  });

  it("logs the start of bytes that are not a packet at all, with their count", async () => {
    const fake = new FakeJobSocket(() => null);
    const lines = await logged("debug", async () => {
      const p = runJobListCommit({ printerIp: "192.0.2.9", socketFactory: () => asSocket(fake) });
      setImmediate(() => fake.emit("data", Buffer.alloc(100, 0x41)));
      await expect(p).rejects.toThrow(/JOBW welcome: expected IS packet, got 4141/);
    });
    expect(lines).toEqual([
      `JOBW: 100 unparsed bytes from the printer, first 64: ${"41".repeat(64)}`,
    ]);
  });
});

describe("runJobControl error handling", () => {
  it("sends UNLOCK before closing when the job reply fails after the lock is held", async () => {
    const welcome = buildIsPacket(0x8000, Buffer.from([0x01, 0x04, 0x00, 0x00, 0x00]));
    const lockAck = buildIsPacket(0xa100, Buffer.from([0x06]));
    const badReply = buildIsPacket(0xa300, Buffer.alloc(4)); // JOBR expects 8 bytes

    const fake = new FakeJobSocket((data) => {
      const t = isType(data);
      if (t === 0x2100) return lockAck; // lock → ack
      if (t === 0x2300) return badReply; // JOBR → wrong-length reply, throws
      return null;
    });

    const p = runJobNumberCommit({
      printerIp: "192.0.2.9",
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("data", welcome));

    // The error carries the actual reply bytes so a rejected handshake is
    // diagnosable from the debug log alone, without a pcap (issue #128).
    await expect(p).rejects.toThrow(/reply payload length 4, expected 8 \(payload=00000000\)/);
    // Lock was acquired, so the error path must flush an UNLOCK (via end()).
    expect(fake.ends.some((b) => b.equals(buildUnlockPacket()))).toBe(true);
    expect(fake.destroyed).toBe(false);
  });

  it("fails on a socket error that lands between two reads, naming it, not a timeout", async () => {
    const welcome = buildIsPacket(0x8000, Buffer.from([0x01, 0x04, 0x00, 0x00, 0x00]));
    // The printer resets the connection as the lock goes out, before the
    // lock-ack read is listening.
    const fake: FakeJobSocket = new FakeJobSocket((data) => {
      if (isType(data) === 0x2100) {
        fake.emit("error", new Error("read ECONNRESET"));
        fake.emit("close");
      }
      return null;
    });
    const p = runJobNumberCommit({
      printerIp: "192.0.2.9",
      timeoutMs: 2000,
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("data", welcome));

    await expect(p).rejects.toThrow(/^JOBR lock ack: read ECONNRESET$/);
  });

  it("reports the reply type and bytes when a packet has an unexpected IS type", async () => {
    const welcome = buildIsPacket(0x8000, Buffer.from([0x01, 0x04, 0x00, 0x00, 0x00]));
    const lockAck = buildIsPacket(0xa100, Buffer.from([0x06]));
    // JOBR reply comes back as the wrong IS type — the failure mode we'd expect
    // if the DS-575W doesn't accept the FF-680W-derived job-control commands.
    const wrongTypeReply = buildIsPacket(0xa301, Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    const fake = new FakeJobSocket((data) => {
      const t = isType(data);
      if (t === 0x2100) return lockAck;
      if (t === 0x2300) return wrongTypeReply;
      return null;
    });

    const p = runJobNumberCommit({
      printerIp: "192.0.2.9",
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("data", welcome));

    await expect(p).rejects.toThrow(
      /JOBR reply: expected IS 0xa300, got 0xa301 \(payload=deadbeef\)/,
    );
  });

  it("fails fast on a desynced stream (oversized declared IS payload)", async () => {
    const bogus = Buffer.alloc(12);
    bogus.write("IS", 0, "latin1");
    bogus.writeUInt16BE(0x8000, 2);
    bogus.writeUInt32BE(0x00100000, 6); // 1 MB declared — far past the sanity cap

    const fake = new FakeJobSocket(() => null);
    const p = runJobNumberCommit({
      printerIp: "192.0.2.9",
      socketFactory: () => asSocket(fake),
    });
    setImmediate(() => fake.emit("data", bogus));

    await expect(p).rejects.toThrow(/framing desync/);
  });

  it("fails a timed-out welcome on a real socket without an uncaught socket error", async () => {
    // The printer accepts the connection and never sends its welcome.
    const server = net.createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      await expect(
        runJobNumberCommit({ printerIp: "127.0.0.1", port, timeoutMs: 100 }),
      ).rejects.toThrow(/JOBR welcome: read timeout after 100ms/);
      // The socket's error event, if any, is emitted after the rejection.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
