import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { PDFDocument } from "pdf-lib";
import { runEsci2Scan, runEsci2ScanOverPlain } from "./scanner.js";
import { buildIsPacket, buildPassthruPacket } from "../protocol.js";
import { buildFsY } from "../commands-fs.js";
import { parseEsci2ReplyHeader } from "./commands.js";
import { FakeTlsSocket } from "./test-support/fake-tls-socket.js";
import { FakePlainSocket } from "./test-support/fake-plain-socket.js";
import { loadFixture, driveFixture, extractScannerParaWrite } from "./test-support/replay.js";
import { readInit1Bodies } from "./test-support/capability-bodies.js";
import type { FixtureEvent } from "./test-support/replay.js";
import { readJsonl, trimStatCycles, replayCapture } from "./test-support/frida-replay.js";
import { makeParaSpec } from "./dialects/dispatch.js";
import { composePara, type ParaSpec } from "./para-composer.js";
import { readJpegOrientation } from "../exif.js";
import sharp from "sharp";
import { recordedDialect } from "./test-support/dialects.js";
import { changedParaSegments } from "./test-support/para-diff.js";

const XP7100_FP = "56d26c61896ca417807ac68d37775036fa1e702ee44c0beaa27d8a6ea9fa457e";

function waitImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// Recover the captured scan PARA body bytes from a fixture's host→printer
// events. The driver emits each PARA as two consecutive h>p IS frames:
//   frame 1: 12-byte IS header + 8-byte preamble + 12-byte "PARAx0000NNN"
//   frame 2: 12-byte IS header + 8-byte preamble + <NNN bytes of PARA body>
// Most dialects send exactly one PARA. The FF-680W sends a tiny 12-byte
// "#D&T" date/time PARA *before* the real scan PARA, so when more than one
// PARA is present we select the scan PARA — the one whose body carries the
// "#RSM" resolution segment (mirrors analyze-para.ts). The scanner never
// emits the #D&T PARA, so its single PARA write lines up with this one.
function extractCapturedParaBody(fixture: FixtureEvent[]): Buffer {
  const bodies = extractAllCapturedParaBodies(fixture);
  if (bodies.length === 0) {
    throw new Error("extractCapturedParaBody: PARA header not found in fixture");
  }
  if (bodies.length === 1) return bodies[0];
  const RSM = Buffer.from("#RSM", "ascii");
  const scan = bodies.find((b) => b.includes(RSM));
  if (!scan) {
    throw new Error("extractCapturedParaBody: no scan PARA (#RSM) found among multiple PARAs");
  }
  return scan;
}

// Walk every PARA in the fixture and return each declared body, in capture
// order. Each PARA is a "PARAx0000NNN" header frame followed by a body frame
// (or frames) carrying NNN payload bytes after the 20-byte IS header + preamble.
function extractAllCapturedParaBodies(fixture: FixtureEvent[]): Buffer[] {
  const PARA_HDR_HEX = Buffer.from("PARAx", "ascii").toString("hex");
  const bodies: Buffer[] = [];
  for (let i = 0; i < fixture.length; i++) {
    const e = fixture[i];
    if (e.dir !== "h>p" || !("hex" in e)) continue;
    if (!e.hex.includes(PARA_HDR_HEX)) continue;
    const m = e.hex.match(/5041524178([0-9a-fA-F]{14})/);
    if (!m) throw new Error("extractAllCapturedParaBodies: PARA header malformed");
    const declared = parseInt(Buffer.from(m[1], "hex").toString("ascii"), 16);
    // Body wrapper is the next h>p event. Skip its 12-byte IS header +
    // 8-byte cmd_size/reply_size preamble = 20 bytes (40 hex chars).
    let bodyHex = "";
    let isFirst = true;
    for (let j = i + 1; j < fixture.length && bodyHex.length / 2 < declared; j++) {
      const ev = fixture[j];
      if (ev.dir !== "h>p" || !("hex" in ev)) continue;
      bodyHex += isFirst ? ev.hex.slice(40) : ev.hex;
      isFirst = false;
    }
    bodies.push(Buffer.from(bodyHex.slice(0, declared * 2), "hex"));
  }
  return bodies;
}

// Defensive poll for the composed .pdf. finalizeSession awaits the PDF compose
// + write before the session promise settles, so the file is normally already on
// disk once callers await that promise; this loop only guards against scheduler/
// filesystem lag. Bounded at 50×10ms; callers assert the .pdf count afterwards,
// so a miss fails loudly.
async function waitForPdf(outputDir: string): Promise<void> {
  for (
    let i = 0;
    i < 50 && readdirSync(outputDir).filter((f) => f.endsWith(".pdf")).length === 0;
    i++
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Fixed capability-body packets used by driveScannerToPara for both init cycles.
// RESA_BODY_PACKET stays synthetic — the scanner only checks the declared
// length. CAPA_BODY_PACKET and INFO_BODY_PACKET must use the real ET-4950
// bodies: INIT1_CAPA fingerprints the CAPA reply to resolve the dialect, and
// the ET-4950 family's scan windows are the generic ones, computed from the
// scan areas in its INFO reply.
const RESA_BODY_PACKET = buildIsPacket(0xa000, Buffer.alloc(164, 0x2d));

// Real ET-4950 INIT1 bodies, extracted from the committed Frida fixture.
// Synthetic filler (Buffer.alloc(336, 0x2d)) would fingerprint to a value not
// in the model overrides and abort every helper-driven test at INIT1 CAPA. Loading the
// real body keeps these tests resolving to the ET-4950 family model override.
const ET4950_INIT1 = readInit1Bodies(
  "tools/frida-capture/captures/2026-04-24T09-05-08-flatbed-1p-jpg.jsonl",
);
const INFO_BODY_PACKET = buildIsPacket(0xa000, ET4950_INIT1.info);
const INFO_HEADER = `INFOx${ET4950_INIT1.info.length.toString(16).toUpperCase().padStart(7, "0")}`;
const CAPA_BODY_PACKET = buildIsPacket(0xa000, ET4950_INIT1.capa);

/**
 * Drive a fresh scanner session from CONNECTING through to just after
 * POST_MODE_STAT is acked — the scanner has sent PARA header + body and
 * is waiting for the PARA reply. Callers continue by either capturing the
 * PARA body write (source detection tests) or feeding PARA / TRDT / IMG
 * replies to exercise later states (IMG-loop, post-scan tests).
 *
 * `preParaStatReplyHex` is the mode switch's STAT reply (POST_MODE_STAT),
 * the status before PARA, which decides the source. If it declares a
 * non-zero length (flatbed path), the helper automatically feeds the
 * matching pure-read-drain response. The init poll's statuses are all
 * length 0.
 *
 * Caller owns teardown — either feed a 0x9000 fatal async and await
 * `sessionPromise`, or drive through to a natural UNLOCK.
 */
async function driveScannerToPara(args: {
  outputDir: string;
  /** The status before PARA; defaults to a length-0 reply (the ADF). */
  preParaStatReplyHex?: string;
  duplex?: boolean;
  action?: "jpg" | "pdf";
  /** Answer FS Y with a NAK on this init-poll cycle (2 or 3), ending the poll early. */
  nakFsYOnPollCycle?: number;
  /** Answer FS X with these bytes instead of an ACK, and stop there. */
  modeSwitchReply?: Buffer;
  timeoutMs?: number;
}): Promise<{
  fake: FakeTlsSocket;
  sessionPromise: Promise<void>;
  feedEsci2Reply: (bodyHex: string) => Promise<void>;
  feedLegacyAck: () => Promise<void>;
}> {
  const {
    outputDir,
    preParaStatReplyHex = "STATx0000000",
    duplex = false,
    action = "jpg",
    timeoutMs,
  } = args;
  const { nakFsYOnPollCycle, modeSwitchReply } = args;
  if (nakFsYOnPollCycle !== undefined && nakFsYOnPollCycle !== 2 && nakFsYOnPollCycle !== 3) {
    throw new Error(`nakFsYOnPollCycle must be 2 or 3, got ${nakFsYOnPollCycle}`);
  }
  const fake = new FakeTlsSocket();
  const sessionPromise = runEsci2Scan(
    {
      printerIp: "1.2.3.4",
      port: 1865,
      destId: 0x02,
      outputDir,
      tempDir: "",
      duplex,
      action,
      timeoutMs,
    },
    fake.asFactory(),
  );
  fake.simulateConnect();

  const feedEsci2Reply = async (bodyHex: string) => {
    fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
    await waitImmediate();
    fake.feed(buildIsPacket(0xa000, Buffer.from(bodyHex, "ascii")));
    await waitImmediate();
  };
  const feedLegacyAck = async () => {
    fake.feed(buildIsPacket(0xa000, Buffer.from([0x06])));
    await waitImmediate();
  };

  // Welcome + LOCK
  fake.feed(buildIsPacket(0x8000));
  await waitImmediate();
  fake.feed(buildIsPacket(0xa100, Buffer.from([0x06])));
  await waitImmediate();

  // Cycle 1: FS Y ACK, @INFO hdr+body, @CAPA hdr+body, FIN
  await feedLegacyAck();
  await feedEsci2Reply(INFO_HEADER);
  fake.feed(INFO_BODY_PACKET);
  await waitImmediate();
  await feedEsci2Reply("CAPAx0000150");
  fake.feed(CAPA_BODY_PACKET);
  await waitImmediate();
  await feedEsci2Reply("FIN x0000000");

  // Cycle 2: FS Z ACK, @INFO, @CAPA, @RESA, FIN
  await feedLegacyAck();
  await feedEsci2Reply(INFO_HEADER);
  fake.feed(INFO_BODY_PACKET);
  await waitImmediate();
  await feedEsci2Reply("CAPAx0000150");
  fake.feed(CAPA_BODY_PACKET);
  await waitImmediate();
  await feedEsci2Reply("RESAx00000A4");
  fake.feed(RESA_BODY_PACKET);
  await waitImmediate();
  await feedEsci2Reply("FIN x0000000");

  // INIT_POLL cycles 1-3 (length-0 STATs, no drain)
  for (let cycle = 1; cycle <= 3; cycle++) {
    if (cycle === nakFsYOnPollCycle) {
      fake.feed(buildIsPacket(0xa000, Buffer.from([0x15])));
      await waitImmediate();
      break;
    }
    await feedLegacyAck();
    await feedEsci2Reply("STATx0000000");
    await feedEsci2Reply("FIN x0000000");
  }

  // MODE_SWITCH + POST_MODE_STAT with the test-provided STAT reply; drain if length > 0
  if (modeSwitchReply !== undefined) {
    // No wait: a non-ACK fails the session, and the caller must attach its
    // rejection handler before the next tick.
    fake.feed(buildIsPacket(0xa000, modeSwitchReply));
    return { fake, sessionPromise, feedEsci2Reply, feedLegacyAck };
  }
  await feedLegacyAck();
  await feedEsci2Reply(preParaStatReplyHex);
  const preParaStatLength =
    parseEsci2ReplyHeader(Buffer.from(preParaStatReplyHex, "ascii"))?.length ?? 0;
  if (preParaStatLength > 0) {
    fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
    await waitImmediate();
    // Length 12 is the flatbed fixtures' "#ERRADF PE  " status; any other
    // length gets token-free filler, which carries no error: the content
    // rule reads it as ADF.
    const body =
      preParaStatLength === 12
        ? Buffer.from("#ERRADF PE  ", "ascii")
        : Buffer.alloc(preParaStatLength, 0x2d);
    fake.feed(buildIsPacket(0xa000, body));
    await waitImmediate();
  }

  return { fake, sessionPromise, feedEsci2Reply, feedLegacyAck };
}

/**
 * Drive further past PARA through a minimal 1-page IMG loop ending in a
 * terminal #pen without #lft — the ADF-vs-flatbed distinction under test.
 * Returned `sessionPromise` is still live; caller owns teardown.
 */
async function drivePastImgTerminator(
  outputDir: string,
  preParaStatReplyHex: string,
): Promise<{
  fake: FakeTlsSocket;
  sessionPromise: Promise<void>;
  feedEsci2Reply: (bodyHex: string) => Promise<void>;
}> {
  const { fake, sessionPromise, feedEsci2Reply } = await driveScannerToPara({
    outputDir,
    preParaStatReplyHex,
  });
  // PARA reply
  fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
  await waitImmediate();
  fake.feed(buildIsPacket(0xa000, Buffer.from("PARAx0000000#parOK", "ascii")));
  await waitImmediate();
  await feedEsci2Reply("TRDTx0000000");
  // One IMG packet with a 4-byte JPEG body, then a terminal #pen-without-#lft
  await feedEsci2Reply("IMG x0000004#pst");
  fake.feed(buildIsPacket(0xa000, Buffer.from("ffd8ffd9", "hex")));
  await waitImmediate();
  // Snapshot writes before the page-end feed; wait for the engine's response
  // (FIN for flatbed-terminal, IMG for ADF-more) before returning.
  const writesBeforePageEnd = fake.writes.length;
  await feedEsci2Reply("IMG x0000000#peni0002481i0003506#typIMGA#---#---#---#---#---");
  await fake.waitForWriteCount(writesBeforePageEnd + 1);
  return { fake, sessionPromise, feedEsci2Reply };
}

describe("scanner replay — full Windows-driver session", () => {
  // True if a JPEG buffer contains an EXIF APP1 (FF E1) marker within the
  // first ~1 KB. Good enough for these assertions — if we're injecting
  // EXIF, it lives immediately after the SOI.
  function hasExifApp1(buf: Buffer): boolean {
    for (let i = 0; i < Math.min(1024, buf.length - 1); i++) {
      if (buf[i] === 0xff && buf[i + 1] === 0xe1) return true;
    }
    return false;
  }

  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-test-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  const fixtures = [
    {
      label: "1p simplex",
      path: "tools/frida-capture/captures/2026-04-24T08-56-07-adf-1p-simplex.jsonl",
      expectedFilenamePattern: /^scan_\d{4}-\d{2}-\d{2}_\d{6}\.jpg$/,
      expectedFileCount: 1,
      duplex: false,
      action: "jpg" as const,
    },
    {
      label: "3p simplex",
      path: "tools/frida-capture/captures/2026-04-24T08-59-52-adf-3p-simplex.jsonl",
      expectedFilenamePattern: /^scan_\d{4}-\d{2}-\d{2}_\d{6}_0[123]\.jpg$/,
      expectedFileCount: 3,
      duplex: false,
      action: "jpg" as const,
    },
    {
      label: "1p duplex",
      path: "tools/frida-capture/captures/2026-04-24T08-58-29-adf-1p-duplex.jsonl",
      expectedFilenamePattern: /^scan_\d{4}-\d{2}-\d{2}_\d{6}_0[12]\.jpg$/,
      expectedFileCount: 2,
      duplex: true,
      action: "jpg" as const,
    },
    {
      label: "1p flatbed",
      path: "tools/frida-capture/captures/2026-04-24T09-05-08-flatbed-1p-jpg.jsonl",
      expectedFilenamePattern: /^scan_\d{4}-\d{2}-\d{2}_\d{6}\.jpg$/,
      expectedFileCount: 1,
      duplex: false,
      action: "jpg" as const,
    },
  ];

  it.each(fixtures)(
    "replays $label byte-for-byte and writes the expected JPG files",
    async ({ path: fixturePath, expectedFilenamePattern, expectedFileCount, duplex, action }) => {
      const raw = readJsonl(fixturePath);
      const trimmed = trimStatCycles(raw, 3);
      const onSessionEnd = vi.fn();
      const result = await replayCapture(trimmed, outputDir, duplex, action, { onSessionEnd });
      // Byte-for-byte shield: every scanner write must equal the captured
      // driver `send` bytes, in order. Lifted out of replayCapture (which is
      // expect-free for reuse) and re-asserted here.
      const sends = trimmed.filter((r) => r.hook === "send");
      expect(result.scannerWrites.length).toBe(sends.length);
      for (let i = 0; i < sends.length; i++) {
        expect(
          result.scannerWrites[i].toString("hex"),
          `send #${i} (type=${sends[i].type_hex})`,
        ).toBe(sends[i].payload_hex ?? "");
      }
      await expect(result.sessionPromise).resolves.toBeUndefined();
      // The shell hands the engine's session-end hook on (issue #155).
      expect(onSessionEnd).toHaveBeenCalledTimes(1);

      const files = readdirSync(outputDir).sort();
      expect(files.length).toBe(expectedFileCount);
      for (const name of files) {
        expect(name).toMatch(expectedFilenamePattern);
        const contents = readFileSync(path.join(outputDir, name));
        // JPEG SOI marker
        expect(contents.subarray(0, 3).toString("hex")).toBe("ffd8ff");

        // EXIF-presence expectation per fixture:
        //   Simplex fixtures → no EXIF on any file.
        //   Duplex fixtures  → front pages (_01, _03, …) have no EXIF;
        //                      back pages  (_02, _04, …) have EXIF.
        const pageSuffixMatch = /_(\d{2})\.jpg$/.exec(name);
        const pageNum = pageSuffixMatch ? parseInt(pageSuffixMatch[1], 10) : 0;
        const isBackPage = duplex && pageNum > 0 && pageNum % 2 === 0;
        expect(hasExifApp1(contents)).toBe(isBackPage);
      }

      // Multi-page files must share the same timestamp prefix.
      if (expectedFileCount > 1) {
        const prefixes = new Set(files.map((n) => n.slice(0, "scan_YYYY-MM-DD_HHMMSS".length)));
        expect(prefixes.size).toBe(1);
      }
    },
  );

  // PDF replays — reuse the JPG fixtures (wire protocol is byte-identical
  // for PDF mode). We drive the scanner with action="pdf" and assert the
  // composed output structure rather than per-page JPG files.
  const pdfFixtures = [
    {
      label: "1p simplex PDF",
      path: "tools/frida-capture/captures/2026-04-24T08-56-07-adf-1p-simplex.jsonl",
      expectedPageCount: 1,
      duplex: false,
      expectedBackPages: [] as number[],
    },
    {
      label: "3p simplex PDF",
      path: "tools/frida-capture/captures/2026-04-24T08-59-52-adf-3p-simplex.jsonl",
      expectedPageCount: 3,
      duplex: false,
      expectedBackPages: [] as number[],
    },
    {
      label: "1p duplex PDF",
      path: "tools/frida-capture/captures/2026-04-24T08-58-29-adf-1p-duplex.jsonl",
      expectedPageCount: 2,
      duplex: true,
      expectedBackPages: [2],
    },
    {
      label: "1p flatbed PDF",
      path: "tools/frida-capture/captures/2026-04-24T09-06-37-flatbed-1p-pdf.jsonl",
      expectedPageCount: 1,
      duplex: false,
      expectedBackPages: [] as number[],
    },
  ];

  it.each(pdfFixtures)(
    "replays $label and writes a single composed PDF",
    async ({ path: fixturePath, expectedPageCount, duplex, expectedBackPages }) => {
      const raw = readJsonl(fixturePath);
      const trimmed = trimStatCycles(raw, 3);
      const result = await replayCapture(trimmed, outputDir, duplex, "pdf");
      // Byte-for-byte shield: every scanner write must equal the captured
      // driver `send` bytes, in order. Lifted out of replayCapture (which is
      // expect-free for reuse) and re-asserted here.
      const sends = trimmed.filter((r) => r.hook === "send");
      expect(result.scannerWrites.length).toBe(sends.length);
      for (let i = 0; i < sends.length; i++) {
        expect(
          result.scannerWrites[i].toString("hex"),
          `send #${i} (type=${sends[i].type_hex})`,
        ).toBe(sends[i].payload_hex ?? "");
      }
      await expect(result.sessionPromise).resolves.toBeUndefined();

      await waitForPdf(outputDir);

      const files = readdirSync(outputDir);
      const pdfs = files.filter((f) => f.endsWith(".pdf"));
      const jpgs = files.filter((f) => f.endsWith(".jpg"));

      expect(jpgs).toEqual([]); // temp dir got cleaned; no stragglers
      expect(pdfs.length).toBe(1);
      expect(pdfs[0]).toMatch(/^scan_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/);

      const pdfPath = path.join(outputDir, pdfs[0]);
      const pdfBuf = readFileSync(pdfPath);
      expect(pdfBuf.subarray(0, 5).toString()).toBe("%PDF-");

      const doc = await PDFDocument.load(pdfBuf);
      expect(doc.getPageCount()).toBe(expectedPageCount);

      // Assert /Rotate on back pages and its absence on front pages.
      for (let i = 0; i < doc.getPageCount(); i++) {
        const pageIndex1Based = i + 1;
        const expected = expectedBackPages.includes(pageIndex1Based) ? 180 : 0;
        expect(doc.getPage(i).getRotation().angle, `page ${pageIndex1Based}`).toBe(expected);
      }
    },
  );
});

describe("scanner targeted tests — error paths", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-test-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  it("aborts and attempts unlock when a 0x9000 ServerError arrives", async () => {
    const fake = new FakeTlsSocket();
    const sessionPromise = runEsci2Scan(
      {
        printerIp: "192.0.2.58",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir: "",
        duplex: false,
        action: "jpg",
      },
      fake.asFactory(),
    );
    // Attach the rejection handler before feeding the fatal packet so the
    // rejection isn't momentarily unhandled (FakeTlsSocket.destroy() is sync).
    const rejectsAssertion = expect(sessionPromise).rejects.toThrow(/fatal/i);
    fake.simulateConnect();
    fake.feed(buildIsPacket(0x8000));
    await waitImmediate();
    fake.feed(buildIsPacket(0x9000, Buffer.from([0xa0])));
    await waitImmediate();

    const lastWrite = fake.writes[fake.writes.length - 1];
    expect(lastWrite.readUInt16BE(2)).toBe(0x2101); // UNLOCK packet type

    await rejectsAssertion;
  });

  it("aborts on unexpected IS type received mid-session", async () => {
    const fake = new FakeTlsSocket();
    const sessionPromise = runEsci2Scan(
      {
        printerIp: "192.0.2.58",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir: "",
        duplex: false,
        action: "jpg",
      },
      fake.asFactory(),
    );
    // Attach the rejection handler before feeding the error-causing packet.
    const rejectsAssertion = expect(sessionPromise).rejects.toThrow(
      /unexpected packet type|protocol error/i,
    );
    fake.simulateConnect();
    fake.feed(buildIsPacket(0x8000));
    await waitImmediate();
    const lockWriteIdx = fake.writes.length;
    fake.feed(buildIsPacket(0xffff));
    await waitImmediate();

    const postErrorWrites = fake.writes.slice(lockWriteIdx);
    const sawUnlock = postErrorWrites.some((w) => w.length >= 4 && w.readUInt16BE(2) === 0x2101);
    expect(sawUnlock).toBe(true);

    await rejectsAssertion;
  });

  it("socket 'error' event triggers transitionToError and rejects the promise", async () => {
    const fake = new FakeTlsSocket();
    const sessionPromise = runEsci2Scan(
      {
        printerIp: "192.0.2.58",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir: "",
        duplex: false,
        action: "jpg",
      },
      fake.asFactory(),
    );
    // Attach the rejection handler before emitting the error so the
    // rejection isn't momentarily unhandled (FakeTlsSocket.destroy() is sync).
    const rejectsAssertion = expect(sessionPromise).rejects.toThrow(/TLS connection error/i);
    fake.simulateConnect();
    fake.feed(buildIsPacket(0x8000));
    await waitImmediate();
    // Simulate a mid-scan socket error (e.g., printer reboots).
    fake.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    await waitImmediate();
    // The promise should reject with a classified error message.
    await rejectsAssertion;
    // Last write should be the UNLOCK packet, proving transitionToError ran.
    const lastWrite = fake.writes[fake.writes.length - 1];
    expect(lastWrite.readUInt16BE(2)).toBe(0x2101);
  });
});

describe("scanner init-poll early stop", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-early-stop-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  const fsYWrite = buildPassthruPacket(buildFsY(), 1);
  const countFsYWrites = (fake: FakeTlsSocket) =>
    fake.writes.filter((w) => w.equals(fsYWrite)).length;

  it("names an early-stopped poll when the printer then rejects PARA", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fake, sessionPromise } = await driveScannerToPara({
        outputDir,
        nakFsYOnPollCycle: 2,
      });
      // INIT1's FS Y plus init-poll cycles 1 and 2: the NAK'd cycle 2 sent no third FS Y.
      expect(countFsYWrites(fake)).toBe(3);
      expect(warnSpy.mock.calls.map((c) => c.map(String).join(" ")).join(" | ")).toMatch(
        /cycle 2 of 3 with a non-ACK \(payload len=1, head=0x15\)/,
      );
      const rejection = expect(sessionPromise).rejects.toThrow(
        /PARA rejected by printer \(#parNG\)\. — likely cause: the init poll stopped early .* cycle 2 with a non-ACK \(payload len=1, head=0x15\)/,
      );
      fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
      await waitImmediate();
      fake.feed(buildIsPacket(0xa000, Buffer.from("PARAx0000000#parNG", "ascii")));
      await rejection;
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Asserts a rejection without leaving it momentarily unhandled.
  const rejectionOf = (p: Promise<void>) =>
    p.then(
      () => new Error("session resolved"),
      (err: Error) => err,
    );
  const NAMED = /likely cause: the init poll stopped early .* cycle 2 with a non-ACK/;

  it("names an early-stopped poll when the printer then refuses FS X", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { sessionPromise } = await driveScannerToPara({
        outputDir,
        nakFsYOnPollCycle: 2,
        modeSwitchReply: Buffer.from([0x15]),
      });
      const err = await rejectionOf(sessionPromise);
      expect(err.message).toMatch(/^Validation failed in state MODE_SWITCH /);
      expect(err.message).toMatch(NAMED);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("names an early-stopped poll when the printer then goes quiet", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { sessionPromise } = await driveScannerToPara({
        outputDir,
        nakFsYOnPollCycle: 2,
        timeoutMs: 50,
      });
      // PARA is on the wire; no reply comes.
      const err = await rejectionOf(sessionPromise);
      expect(err.message).toMatch(/^Timeout in state PARA /);
      expect(err.message).toMatch(NAMED);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("doesn't blame the early stop for a panel cancel before PARA is accepted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fake, sessionPromise } = await driveScannerToPara({
        outputDir,
        nakFsYOnPollCycle: 2,
      });
      const settled = rejectionOf(sessionPromise);
      fake.feed(buildIsPacket(0x9000, Buffer.from([0x03])));
      const err = await settled;
      expect(err.message).toBe("Async ScanCancel (0x3)");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stops blaming the early stop once PARA is accepted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { fake, sessionPromise } = await driveScannerToPara({
        outputDir,
        nakFsYOnPollCycle: 2,
      });
      fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
      await waitImmediate();
      fake.feed(buildIsPacket(0xa000, Buffer.from("PARAx0000000#parOK", "ascii")));
      await waitImmediate();
      const settled = sessionPromise.then(
        () => new Error("session resolved"),
        (err: Error) => err,
      );
      fake.feed(buildIsPacket(0x9000, Buffer.from([0xa0])));
      const err = await settled;
      expect(err.message).toMatch(/fatal/i);
      expect(err.message).not.toMatch(/likely cause/);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("scanner source detection from the status before PARA", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-src-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  async function drivePastParaWith(preParaStatReplyHex: string): Promise<Buffer> {
    const { fake, sessionPromise } = await driveScannerToPara({
      outputDir,
      preParaStatReplyHex,
    });
    // PARA body is the only send > 500 bytes so far (PARA header is ~32B;
    // everything before it is shorter). Capture it before teardown.
    const paraBodyWrite = [...fake.writes].reverse().find((w) => w.length > 500);
    if (!paraBodyWrite) {
      throw new Error("scanner hasn't written a PARA body yet");
    }
    // Attach the rejection handler before feeding the fatal packet so the
    // rejection isn't momentarily unhandled (FakeTlsSocket.destroy() is sync).
    const settle = sessionPromise.catch(() => {
      /* expected: async fatal triggers rejection */
    });
    fake.feed(buildIsPacket(0x9000, Buffer.from([0xa0])));
    await settle;
    return paraBodyWrite;
  }

  it("detects source='adf' when the status before PARA returns length 0", async () => {
    const paraBody = await drivePastParaWith("STATx0000000");
    // ADF simplex PARA body: IS-framing 12B + inner 8B + 936-byte data body = 956 total bytes.
    expect(paraBody.length).toBe(12 + 8 + 936);
    // Confirm the source token is #ADF (byte offset 20 after the IS framing + inner header).
    expect(paraBody.subarray(20, 24).toString("ascii")).toBe("#ADF");
  });

  it("detects source='flatbed' when the status before PARA reports ADF paper empty", async () => {
    const paraBody = await drivePastParaWith("STATx000000C");
    // Flatbed PARA body: IS-framing 12B + inner 8B + 928-byte data body = 948 total.
    expect(paraBody.length).toBe(12 + 8 + 928);
    // Source token is #FB (trailing space).
    expect(paraBody.subarray(20, 24).toString("ascii")).toBe("#FB ");
  });

  it("defaults to ADF when the status before PARA has an unexpected length", async () => {
    const paraBody = await drivePastParaWith("STATx000002A"); // 42 — unexpected
    expect(paraBody.length).toBe(12 + 8 + 936);
    expect(paraBody.subarray(20, 24).toString("ascii")).toBe("#ADF");
  });
});

describe("scanner IMG-loop termination", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-img-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  it("treats any #pen as terminal when source=flatbed (no #lftd000 on that path)", async () => {
    const { fake, sessionPromise } = await drivePastImgTerminator(outputDir, "STATx000000C");
    // Outgoing packet structure: IS header (12B) + 8B inner header + ESC/I-2
    // name at bytes 20-23. @FIN = "FIN "; @IMG = "IMG ".
    const lastName = fake.writes[fake.writes.length - 1].subarray(20, 24).toString("ascii");
    expect(lastName).toBe("FIN ");
    // Attach handler before feeding the fatal packet to avoid unhandled rejection.
    const settle = sessionPromise.catch(() => {
      /* expected: async fatal triggers rejection */
    });
    fake.feed(buildIsPacket(0x9000, Buffer.from([0xa0])));
    await settle;
  });

  it("still treats #pen without #lft as a page boundary for ADF", async () => {
    // Regression: multi-page simplex ADF depends on #pen-without-#lft meaning
    // "page boundary, fetch next page". The flatbed branch must not leak.
    const { fake, sessionPromise } = await drivePastImgTerminator(outputDir, "STATx0000000");
    const lastName = fake.writes[fake.writes.length - 1].subarray(20, 24).toString("ascii");
    expect(lastName).toBe("IMG ");
    // Attach handler before feeding the fatal packet to avoid unhandled rejection.
    const settle = sessionPromise.catch(() => {
      /* expected: async fatal triggers rejection */
    });
    fake.feed(buildIsPacket(0x9000, Buffer.from([0xa0])));
    await settle;
  });
});

describe("scanner post-scan sequencing", () => {
  let outputDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "scanner-post-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  it("sends UNLOCK directly after FIN_AFTER_IMG when source=flatbed (no POSTSCAN drain)", async () => {
    const { fake, sessionPromise, feedEsci2Reply } = await drivePastImgTerminator(
      outputDir,
      "STATx000000C",
    );
    await feedEsci2Reply("FIN x0000000"); // FIN_AFTER_IMG ack
    // Scanner's next write should be UNLOCK (IS type 0x2101), not an FS Y
    // leading into POSTSCAN #1 (which would be type 0x2000).
    const typeBytes = fake.writes[fake.writes.length - 1].subarray(2, 4).toString("hex");
    expect(typeBytes).toBe("2101");
    fake.feed(buildIsPacket(0xa101, Buffer.alloc(0)));
    await sessionPromise;
  });
});

describe("runEsci2Scan — printer cert pinning", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "epson-pin-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("connects when fingerprint matches", async () => {
    const fake = new FakeTlsSocket();
    const FP =
      "AB:CD:EF:01:23:45:67:89:0A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78";
    fake.setPeerCertificate(FP);

    // Capture the promise so we can drive the session to a clean settle
    // before the test exits — otherwise the 30s scanner timeout stays
    // armed and may reject later as an unhandled rejection in an
    // unrelated test. Pre-attached catch swallows the expected
    // close-mid-session rejection.
    const scanPromise = runEsci2Scan(
      {
        printerIp: "192.0.2.58",
        port: 1865,
        destId: 0x02,
        outputDir: tempDir,
        tempDir: tempDir,
        duplex: false,
        action: "jpg",
        printerCertFingerprint: FP,
      },
      fake.asFactory(),
    );
    const settled = scanPromise.catch(() => {
      /* expected: we tear the session down once we've verified LOCK landed */
    });

    fake.simulateConnect();
    // Feed the Welcome packet so the scanner can send the first protocol record (LOCK).
    fake.feed(buildIsPacket(0x8000));
    await fake.waitForWriteCount(1);
    expect(fake.writes.length).toBeGreaterThan(0);

    fake.destroy(); // close socket → engine settles { ok: false }, caught above
    await settled;
  });

  it("aborts before any send when fingerprint mismatches", async () => {
    const fake = new FakeTlsSocket();
    fake.setPeerCertificate(
      "11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11",
    );

    const done = runEsci2Scan(
      {
        printerIp: "192.0.2.58",
        port: 1865,
        destId: 0x02,
        outputDir: tempDir,
        tempDir: tempDir,
        duplex: false,
        action: "jpg",
        printerCertFingerprint:
          "AB:CD:EF:01:23:45:67:89:0A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78",
      },
      fake.asFactory(),
    );

    fake.simulateConnect();
    await expect(done).rejects.toThrow(/fingerprint mismatch/i);
    expect(fake.writes.length).toBe(0);
  });
});

describe("runEsci2Scan failure-mode matrix", () => {
  it("rejects when the printer cert fingerprint does not match the pin", async () => {
    const fake = new FakeTlsSocket();
    fake.setPeerCertificate("AA:BB:CC"); // FakeTlsSocket.setPeerCertificate takes a string
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp/out-doesnotmatter",
        tempDir: "/tmp",
        duplex: false,
        action: "jpg",
        paperless: undefined,
        printerCertFingerprint: "DE:AD:BE:EF",
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    await expect(scanPromise).rejects.toThrow(/fingerprint mismatch/i);
  });

  it("rejects when the session temp dir cannot be created", async () => {
    const fake = new FakeTlsSocket();
    // tempDir points at a path that mkdtempSync cannot resolve.
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp/out-doesnotmatter",
        tempDir: "/this/path/definitely/does/not/exist",
        duplex: false,
        action: "jpg",
        paperless: undefined,
      },
      fake.asFactory(),
    );
    await expect(scanPromise).rejects.toThrow(/temp dir/i);
  });

  it("rejects on timeout (no response in TIMEOUT_MS)", async () => {
    // CRITICAL: install fake timers BEFORE runEsci2Scan runs. The scanner
    // schedules a setTimeout(TIMEOUT_MS) inside the connect callback fired by
    // simulateConnect(); if useFakeTimers is called after, the real timer is
    // already armed and advancing fake timers won't fire it.
    vi.useFakeTimers();
    try {
      const fake = new FakeTlsSocket();
      const scanPromise = runEsci2Scan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          destId: 0x02,
          outputDir: "/tmp",
          tempDir: "/tmp",
          duplex: false,
          action: "jpg",
          paperless: undefined,
        },
        fake.asFactory(),
      );
      fake.simulateConnect();
      // Attach the rejection handler before advancing fake timers so the
      // rejection isn't momentarily unhandled (FakeTlsSocket.destroy() is sync,
      // so the close event fires inside advanceTimersByTimeAsync).
      const rejectsAssertion = expect(scanPromise).rejects.toThrow(/timeout/i);
      // The graph timeout is 30_000 ms; 60_000 overshoots safely.
      await vi.advanceTimersByTimeAsync(60_000);
      await rejectsAssertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects on socket error mid-session", async () => {
    const fake = new FakeTlsSocket();
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp",
        tempDir: "/tmp",
        duplex: false,
        action: "jpg",
        paperless: undefined,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    // Attach handler before emitting the error — FakeTlsSocket.destroy() fires
    // "close" synchronously, which rejects the promise inside the emit call.
    const rejectsAssertion = expect(scanPromise).rejects.toThrow(/ECONNREFUSED/);
    fake.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
    await rejectsAssertion;
  });

  it("rejects on async ScanCancel event mid-session", async () => {
    const fake = new FakeTlsSocket();
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp",
        tempDir: "/tmp",
        duplex: false,
        action: "jpg",
        paperless: undefined,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    // Attach handler before feeding — FakeTlsSocket.destroy() fires "close"
    // synchronously, rejecting the promise inside fake.feed().
    const cancelPacket = buildIsPacket(0x9000, Buffer.from([0x03]));
    const rejectsAssertion = expect(scanPromise).rejects.toThrow(/ScanCancel/);
    fake.feed(cancelPacket);
    await rejectsAssertion;
  });

  it("rejects on async fatal event mid-session", async () => {
    const fake = new FakeTlsSocket();
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp",
        tempDir: "/tmp",
        duplex: false,
        action: "jpg",
        paperless: undefined,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    // The ESC/I-2 graph treats 0x02 (Disconnect), 0x80 (Timeout), and
    // 0xa0 (ServerError) as fatal. Use 0x02. (0x05 is info-only and does not reject.)
    const fatalPacket = buildIsPacket(0x9000, Buffer.from([0x02]));
    // Attach handler before feeding — FakeTlsSocket.destroy() fires "close"
    // synchronously, rejecting the promise inside fake.feed().
    const rejectsAssertion = expect(scanPromise).rejects.toThrow(/fatal/i);
    fake.feed(fatalPacket);
    await rejectsAssertion;
  });

  it("rejects on per-state assertion failure (unexpected packet type)", async () => {
    const fake = new FakeTlsSocket();
    const scanPromise = runEsci2Scan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        destId: 0x02,
        outputDir: "/tmp",
        tempDir: "/tmp",
        duplex: false,
        action: "jpg",
        paperless: undefined,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    // Feed a packet whose type doesn't match the WELCOME state's expectation.
    // WELCOME expects type 0x8000. Feed type 0xa999 to force ensure(...) to fail.
    const wrongTypePacket = buildIsPacket(0xa999, Buffer.alloc(0));
    // Attach handler before feeding — FakeTlsSocket.destroy() fires "close"
    // synchronously, rejecting the promise inside fake.feed().
    const rejectsAssertion = expect(scanPromise).rejects.toThrow(
      /unexpected packet type|protocol error/i,
    );
    fake.feed(wrongTypePacket);
    await rejectsAssertion;
  });
});

// ─── ET-2750 (esci2-plain) replay ────────────────────────────────────────

describe("runEsci2ScanOverPlain — ET-2750 fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "et2750-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "et2750-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("flatbed-single-page-pdf: drives the captured wire and produces one PDF", async () => {
    // Source: tools/pcap-extract/captures/et-2750/flatbed-single-page-pdf.jsonl
    // Capture notes are in that fixture directory's README.md.
    // ET-2750 is flatbed-only hardware; no ADF or duplex variants exist.
    // The fixture is large (~3.9 MB) because each ESC/I-2 IMG cycle wraps
    // pixel data in 0xa000 IS frames — there's no 0xa200 image-stream
    // summary path here. Replay is byte-exact regardless.
    const fixturePath = path.join(
      "tools",
      "pcap-extract",
      "captures",
      "et-2750",
      "flatbed-single-page-pdf.jsonl",
    );
    const fixture = loadFixture(fixturePath);
    const fake = new FakePlainSocket();
    const onSessionEnd = vi.fn();

    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "10.31.50.16",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: false,
        action: "pdf",
        onSessionEnd,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);
    // The shell hands the engine's session-end hook on (issue #155).
    expect(onSessionEnd).toHaveBeenCalledTimes(1);

    // Byte-equivalence shield: assert the scanner's PARA wire bytes match
    // what the captured Wireshark session sent. Without this, driveFixture
    // replays the printer's responses regardless of what PARA the scanner
    // emitted, so a composer regression on ET-2750 would not fail this test.
    // Mirrors the XP-7100 replay pattern at line ~1173 of this file.
    const capturedPara = extractCapturedParaBody(fixture);
    const scannerPara = extractScannerParaWrite(fake);
    expect(scannerPara.equals(capturedPara)).toBe(true);

    await waitForPdf(outputDir);

    const files = readdirSync(outputDir);
    const pdfs = files.filter((f) => f.endsWith(".pdf"));
    const jpgs = files.filter((f) => f.endsWith(".jpg"));
    expect(jpgs).toEqual([]); // session temp dir is cleaned by finalizeSession
    expect(pdfs.length).toBe(1);
    expect(pdfs[0]).toMatch(/^scan_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/);

    const pdfBytes = readFileSync(path.join(outputDir, pdfs[0]));
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const doc = await PDFDocument.load(pdfBytes);
    expect(doc.getPageCount()).toBe(1);
    // Flatbed page — no 180° rotation.
    expect(doc.getPage(0).getRotation().angle).toBe(0);
  }, 60_000);
});

// ─── SCAN_RESOLUTION host-side downsample — fixture-driven integration ────
//
// The unit-level coverage in resolution.test.ts and para-composer.test.ts
// proves selectWireDpi and composePara in isolation, but not that the real
// makeOutputResolvers(session).resolveDownsample in scanner.ts (src/esci2/
// scanner.ts) actually threads ctx.wireDpi/ctx.downsampleToDpi through to
// finalizeSession with the fields the right way round — a fromDpi/toDpi swap
// there would silently *upsample* instead of downsampling and nothing above
// would catch it.
//
// This drives the real ET-2750 replay fixture end-to-end (same fixture as
// "runEsci2ScanOverPlain — ET-2750 fixture replay" above) with
// resolution=240, chosen against the fixture's own captured CAPA reply
// (`#FB RSMSLISTd075d150d300d600i0001200`, `#RSMLIST`/`#RSSLIST` intersecting
// to the same set): 240 isn't advertised, so selectWireDpi's smallest-above
// branch fires — wire requests 300 DPI, host-side downsample target stays
// 240. driveFixture (src/esci2/test-support/replay.ts) replays the captured
// printer→host bytes unconditionally, regardless of what the host writes, so
// the session completes normally even though the composed PARA's #RSM/#RSS
// fields (300 DPI) differ from what the printer that produced this fixture
// was actually asked for (also 300, coincidentally — the fixture's own
// capture ran at the default). This test deliberately skips the
// byte-equivalence PARA check the sibling ET-2750 replay test performs,
// since driving a non-default resolution is the whole point here.
describe("runEsci2ScanOverPlain — SCAN_RESOLUTION host-side downsample (ET-2750 fixture)", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "et2750-ds-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "et2750-ds-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("resolution=240 (between advertised 150/300): wire requests 300 DPI, downsample maps {fromDpi:300, toDpi:240}", async () => {
    const fixturePath = path.join(
      "tools",
      "pcap-extract",
      "captures",
      "et-2750",
      "flatbed-single-page-pdf.jsonl",
    );
    const fixture = loadFixture(fixturePath);
    const fake = new FakePlainSocket();

    const outputTail = await import("../output-tail.js");
    let capturedDownsample: unknown = "unset";
    const finalizeSpy = vi.spyOn(outputTail, "finalizeSession").mockImplementation((args) => {
      capturedDownsample = args.downsample;
      return Promise.resolve();
    });

    try {
      const sessionPromise = runEsci2ScanOverPlain(
        {
          printerIp: "10.31.50.16",
          port: 1865,
          destId: 0x02,
          outputDir,
          tempDir,
          duplex: false,
          action: "pdf",
          resolution: 240,
        },
        fake.asFactory(),
      );
      await driveFixture(fixture, fake, sessionPromise);
    } finally {
      finalizeSpy.mockRestore();
    }

    // The load-bearing assertion: a fromDpi/toDpi swap in
    // makeOutputResolvers' resolveDownsample would produce
    // {fromDpi:240, toDpi:300} instead — an upsample — which this catches.
    expect(capturedDownsample).toEqual({ fromDpi: 300, toDpi: 240 });
  }, 60_000);
});

describe("runEsci2ScanOverPlain — XP-7100 fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "xp7100-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "xp7100-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  const XP_7100_FIXTURES = path.join("tools", "pcap-extract", "captures", "xp-7100");

  async function runOne(opts: {
    fixtureFile: string;
    source: "flatbed" | "adf";
    duplex: boolean;
    colorMode?: "color" | "grayscale";
  }) {
    const fixturePath = path.join(XP_7100_FIXTURES, opts.fixtureFile);
    const fixture = loadFixture(fixturePath);
    const fake = new FakePlainSocket();
    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "10.0.0.143",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: opts.duplex,
        action: "jpg",
        colorMode: opts.colorMode,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // Wire-fidelity check: scanner emitted same PARA bytes the driver did.
    const capturedPara = extractCapturedParaBody(fixture);
    const scannerPara = extractScannerParaWrite(fake);
    expect(scannerPara.equals(capturedPara)).toBe(true);

    // Cross-check the recipe: captured PARA equals what the composer would build
    // for these axes. (Recipe-level tests cover this against .bin fixtures; this
    // adds one more anchor from the JSONL side, catching any drift between
    // .bin and JSONL extractions.)
    const paraSource: ParaSpec["source"] =
      opts.source === "flatbed" ? "flatbed" : opts.duplex ? "adf-duplex" : "adf-simplex";
    const recipePara = composePara(makeParaSpec(recordedDialect(XP7100_FP), paraSource, "jpg"));
    expect(capturedPara.equals(recipePara)).toBe(true);

    return readdirSync(outputDir).filter((f) => f.endsWith(".jpg"));
  }

  it("flatbed JPG single page", async () => {
    const jpgs = await runOne({
      fixtureFile: "jpg-flatbed.jsonl",
      source: "flatbed",
      duplex: false,
    });
    expect(jpgs).toHaveLength(1);
  }, 60_000);

  it("ADF simplex JPG single page", async () => {
    const jpgs = await runOne({
      fixtureFile: "jpg-adf-simplex.jsonl",
      source: "adf",
      duplex: false,
    });
    expect(jpgs).toHaveLength(1);
  }, 60_000);

  it("ADF duplex JPG", async () => {
    const jpgs = await runOne({
      fixtureFile: "jpg-adf-duplex.jsonl",
      source: "adf",
      duplex: true,
    });
    expect(jpgs).toHaveLength(2); // duplex → front + back
  }, 60_000);

  it("flatbed JPG under SCAN_COLOR_MODE=grayscale: PARA unchanged, converted host-side", async () => {
    // The XP-7100 has no greyscale wire support (no monoGammaClass), so
    // greyscale must not touch the wire — runOne's PARA shield pins the
    // scanner's bytes against the captured COLOUR session — and the page
    // converts to single-channel greyscale at finalize instead.
    const jpgs = await runOne({
      fixtureFile: "jpg-flatbed.jsonl",
      source: "flatbed",
      duplex: false,
      colorMode: "grayscale",
    });
    expect(jpgs).toHaveLength(1);
    const meta = await sharp(path.join(outputDir, jpgs[0])).metadata();
    expect(meta.channels).toBe(1);
  }, 60_000);
});

const ET4800_FP = "7870a725ab969136d5eb04387bf01d3cc3168aabb3d11cfaca7d59a4169971c2";

describe("runEsci2ScanOverPlain — ET-4800 fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "et4800-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "et4800-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  const FIX_DIR = path.join("tools", "pcap-extract", "captures", "et-4800");

  async function runOne(opts: {
    fixtureFile: string;
    source: "flatbed" | "adf";
    action: "jpg" | "pdf";
  }) {
    const fixture = loadFixture(path.join(FIX_DIR, opts.fixtureFile));
    const fake = new FakePlainSocket();
    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "192.168.27.230",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: false,
        action: opts.action,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // Byte-equivalence shield: the scanner's PARA wire bytes must match the
    // captured Wireshark session. Without this, driveFixture replays the
    // printer's responses regardless of what PARA the scanner emitted, so a
    // composer/override/class-data regression would not fail this test.
    // Mirrors the ET-2750 and XP-7100 replays.
    const capturedPara = extractCapturedParaBody(fixture);
    const scannerPara = extractScannerParaWrite(fake);
    expect(scannerPara.equals(capturedPara)).toBe(true);

    // Cross-check that the scanner auto-detected the correct source from the
    // status before PARA: the captured PARA equals what the composer builds
    // for that source axis (ET-4800 PARA is action-invariant, so action only
    // selects identical gamma/cmx classes here).
    const paraSource: ParaSpec["source"] = opts.source === "flatbed" ? "flatbed" : "adf-simplex";
    const recipePara = composePara(
      makeParaSpec(recordedDialect(ET4800_FP), paraSource, opts.action),
    );
    expect(capturedPara.equals(recipePara)).toBe(true);

    return readdirSync(outputDir);
  }

  it("flatbed JPG", async () => {
    const files = await runOne({
      fixtureFile: "flatbed-jpg.jsonl",
      source: "flatbed",
      action: "jpg",
    });
    expect(files.filter((f) => f.endsWith(".jpg")).length).toBe(1);
  }, 60_000);

  it("flatbed PDF", async () => {
    await runOne({ fixtureFile: "flatbed-pdf.jsonl", source: "flatbed", action: "pdf" });
    await waitForPdf(outputDir);
    const files = readdirSync(outputDir);
    expect(files.filter((f) => f.endsWith(".jpg"))).toEqual([]); // temp dir cleaned, no stragglers
    expect(files.filter((f) => f.endsWith(".pdf")).length).toBe(1);
  }, 60_000);

  it("ADF JPG", async () => {
    const files = await runOne({ fixtureFile: "adf-jpg.jsonl", source: "adf", action: "jpg" });
    expect(files.filter((f) => f.endsWith(".jpg")).length).toBe(1);
  }, 60_000);

  it("ADF PDF", async () => {
    await runOne({ fixtureFile: "adf-pdf.jsonl", source: "adf", action: "pdf" });
    await waitForPdf(outputDir);
    const files = readdirSync(outputDir);
    expect(files.filter((f) => f.endsWith(".jpg"))).toEqual([]); // temp dir cleaned, no stragglers
    expect(files.filter((f) => f.endsWith(".pdf")).length).toBe(1);
  }, 60_000);
});

const ET7700_FP = "72319314b621fea0aab6cc16f4fd891534cec08f33ce80116a849f6f6e1e58d4";

describe("runEsci2ScanOverPlain — ET-7700 fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "et7700-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "et7700-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  const FIX_DIR = path.join("tools", "pcap-extract", "captures", "et-7700");

  // Fixtures capture epson2paperless itself (the PR #153 speculative dialect)
  // scanning the reporter's ET-7700 — see the fixture dir README. They are a
  // structural oracle, not a colour one: the recorded PARA carries the earlier
  // mixed colour pair, and the model now sends a neutral one. So the shield
  // pins the scanner's PARA to the model override's composed bytes, and holds
  // it to the recording everywhere except the tone curve and colour matrix.
  async function runOne(opts: { fixtureFile: string; action: "jpg" | "pdf" }) {
    const fixture = loadFixture(path.join(FIX_DIR, opts.fixtureFile));
    const fake = new FakePlainSocket();
    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "10.0.30.162",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: false,
        action: opts.action,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // ET-7700 PARA is action-invariant (asserted in et-7700.test.ts), so both
    // sessions send the composer's flatbed recipe byte-for-byte.
    const recipePara = composePara(
      makeParaSpec(recordedDialect(ET7700_FP), "flatbed", opts.action),
    );
    const scannerPara = extractScannerParaWrite(fake);
    expect(scannerPara.equals(recipePara)).toBe(true);

    // Against the recording: #GMT and #CMX changed, every other segment
    // byte-identical and in place.
    const capturedPara = extractCapturedParaBody(fixture);
    expect(changedParaSegments(capturedPara, scannerPara)).toEqual(["GMT", "CMX"]);

    return readdirSync(outputDir);
  }

  it("flatbed JPG", async () => {
    const files = await runOne({ fixtureFile: "flatbed-jpg.jsonl", action: "jpg" });
    expect(files.filter((f) => f.endsWith(".jpg")).length).toBe(1);
  }, 60_000);

  it("flatbed PDF", async () => {
    await runOne({ fixtureFile: "flatbed-pdf.jsonl", action: "pdf" });
    await waitForPdf(outputDir);
    const files = readdirSync(outputDir);
    expect(files.filter((f) => f.endsWith(".jpg"))).toEqual([]); // temp dir cleaned, no stragglers
    expect(files.filter((f) => f.endsWith(".pdf")).length).toBe(1);
  }, 60_000);
});

const FF680W_FP = "5d4dea564bf876ff0714a167b700007bd381de839615ad8dbded0c59c53eaabd";

describe("runEsci2ScanOverPlain — FF-680W fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "ff680w-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ff680w-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  const FIX_DIR = path.join("tools", "pcap-extract", "captures", "ff-680w");

  async function runOne(opts: {
    fixtureFile: string;
    duplex: boolean;
    resolution: number;
  }): Promise<PDFDocument> {
    const fixture = loadFixture(path.join(FIX_DIR, opts.fixtureFile));
    const fake = new FakePlainSocket();
    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "192.168.10.8",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: opts.duplex,
        action: "pdf",
        resolution: opts.resolution,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // Byte-equivalence shield: the scanner's PARA wire bytes must match the
    // captured Wireshark session's *scan* PARA. The FF-680W sends a 12-byte
    // "#D&T" date/time PARA before the real scan PARA, so extractCapturedParaBody
    // selects the #RSM-bearing scan PARA; the scanner never emits the #D&T one,
    // so its single PARA write lines up with it.
    const capturedPara = extractCapturedParaBody(fixture);
    const scannerPara = extractScannerParaWrite(fake);
    expect(scannerPara.equals(capturedPara)).toBe(true);

    // Cross-check the recipe: the captured scan PARA equals what the composer
    // builds for these axes. Source is fixed to ADF (no flatbed on this
    // hardware); duplex selects the DPLX segment; resolution is threaded into
    // the #RSM/#RSS/#ACQ segments (the only dialect that consumes it).
    const paraSource: ParaSpec["source"] = opts.duplex ? "adf-duplex" : "adf-simplex";
    const recipePara = composePara(
      makeParaSpec(recordedDialect(FF680W_FP), paraSource, "pdf", opts.resolution),
    );
    expect(capturedPara.equals(recipePara)).toBe(true);

    await waitForPdf(outputDir);
    const files = readdirSync(outputDir);
    expect(files.filter((f) => f.endsWith(".jpg"))).toEqual([]); // temp dir cleaned, no stragglers
    const pdfs = files.filter((f) => f.endsWith(".pdf"));
    expect(pdfs.length).toBe(1);
    expect(pdfs[0]).toMatch(/^scan_\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/);
    return PDFDocument.load(readFileSync(path.join(outputDir, pdfs[0])));
  }

  it("ADF duplex 200 DPI → two PDF pages (front + back), the back left as delivered", async () => {
    const doc = await runOne({
      fixtureFile: "adf-duplex-200.jsonl",
      duplex: true,
      resolution: 200,
    });
    expect(doc.getPageCount()).toBe(2);
    // Single-pass ADF (INFO #ADFDPLX1SCN): the back arrives the same way up
    // as the front, so neither page is turned. Rendered raw, this fixture's
    // two sides both read upside down (the sheet went in top edge first), so
    // turning the back alone would leave the two pages facing opposite ways.
    expect(doc.getPage(0).getRotation().angle, "front").toBe(0);
    expect(doc.getPage(1).getRotation().angle, "back").toBe(0);
  }, 60_000);

  it("ADF simplex 200 DPI → one PDF page", async () => {
    const doc = await runOne({
      fixtureFile: "adf-simplex-200.jsonl",
      duplex: false,
      resolution: 200,
    });
    expect(doc.getPageCount()).toBe(1);
  }, 60_000);

  it("ADF simplex 300 DPI → one PDF page", async () => {
    const doc = await runOne({
      fixtureFile: "adf-simplex-300.jsonl",
      duplex: false,
      resolution: 300,
    });
    expect(doc.getPageCount()).toBe(1);
  }, 60_000);
});

const DS575W_FP = "90f98ad1ef34fc40fcd9b49f880b0599569c80b343ab9b05c92d15cfac30b074";

// The DS-575W's #ADFCRP flags field mixes SKEW/DFL1 (GUI-driven scan options
// this service doesn't model, whose bytes/order vary per capture) with DPLX (the
// duplex axis this service DOES model, from ctx.duplex). To compare a greyscale
// fixture's captured PARA against the composed one we canonicalise the flags
// field: keep DPLX so a simplex/duplex framing regression is still caught, and
// strip exactly the known-unmodeled SKEW/DFL1 tokens whose ordering the capture
// happened to use. Any OTHER residue in the flags field is a real divergence
// (e.g. a colour-mode-conditional corruption of the prefix assembly) and fails
// the comparison rather than being silently normalised away. Everything
// downstream (#RSM/#RSS, #COL, gamma, CMX, scan window, trailer) is pinned as-is.
function normalizeAdfCrpFlags(para: Buffer): Buffer {
  const HEAD = Buffer.from("#ADFCRP ", "ascii");
  const RSM = Buffer.from("#RSM", "ascii");
  if (!para.subarray(0, HEAD.length).equals(HEAD)) {
    throw new Error("normalizeAdfCrpFlags: PARA does not start with #ADFCRP");
  }
  const rsm = para.indexOf(RSM);
  if (rsm < 0) throw new Error("normalizeAdfCrpFlags: no #RSM segment");
  let flags = para.subarray(HEAD.length, rsm).toString("ascii");
  for (const token of ["SKEW", "DFL1"]) flags = flags.replace(token, "");
  // After stripping the unmodeled tokens, the only legitimate remainder is the
  // modeled DPLX (or nothing) — anything else is a real divergence.
  if (flags !== "" && flags !== "DPLX") {
    throw new Error(
      `normalizeAdfCrpFlags: unexpected residue in #ADFCRP flags field: ${JSON.stringify(flags)}`,
    );
  }
  return Buffer.concat([
    para.subarray(0, HEAD.length),
    Buffer.from(flags, "ascii"),
    para.subarray(rsm),
  ]);
}

describe("runEsci2ScanOverPlain — DS-575W fixture replay", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "ds575w-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ds575w-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  const FIX_DIR = path.join("tools", "pcap-extract", "captures", "ds-575w");

  // Drive a full-session greyscale fixture to completion and return the JPG
  // page count. Also pins the composed greyscale PARA against the captured one
  // (flags-stripped): this is where the novel ds575w-mono gamma, #COLM008, the
  // et2750-um08 CMX, and the DPI-scaled scan window are byte-checked.
  async function runMono(opts: {
    fixtureFile: string;
    duplex: boolean;
    resolution: number;
  }): Promise<number> {
    const fixture = loadFixture(path.join(FIX_DIR, opts.fixtureFile));
    const fake = new FakePlainSocket();
    const sessionPromise = runEsci2ScanOverPlain(
      {
        printerIp: "192.168.11.202",
        port: 1865,
        destId: 0x02,
        outputDir,
        tempDir,
        duplex: opts.duplex,
        action: "jpg",
        resolution: opts.resolution,
        colorMode: "grayscale",
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // PARA pin (flags-normalised — see normalizeAdfCrpFlags). The scanner emits
    // our canonical-flags greyscale PARA; the capture used a different GUI flag
    // ordering, so we keep the modeled DPLX token and drop the unmodeled
    // SKEW/DFL1 before comparing.
    const capturedPara = extractCapturedParaBody(fixture);
    const scannerPara = extractScannerParaWrite(fake);
    expect(normalizeAdfCrpFlags(scannerPara).equals(normalizeAdfCrpFlags(capturedPara))).toBe(true);

    const source: ParaSpec["source"] = opts.duplex ? "adf-duplex" : "adf-simplex";
    const recipePara = composePara(
      makeParaSpec(recordedDialect(DS575W_FP), source, "jpg", opts.resolution, "grayscale"),
    );
    expect(normalizeAdfCrpFlags(recipePara).equals(normalizeAdfCrpFlags(capturedPara))).toBe(true);

    const jpgs = readdirSync(outputDir).filter((f) => f.endsWith(".jpg"));
    for (const f of jpgs) {
      expect(f).toMatch(/^scan_\d{4}-\d{2}-\d{2}_\d{6}(_\d{2})?\.jpg$/);
      // DS-575W is single-pass dual-sensor hardware: back pages arrive
      // upright, so NO page — front or back — may carry the EXIF
      // Orientation=3 compensation (duplexBackRotated: false). EliSauder's
      // hardware run showed the compensation inverting back pages (#128).
      const orientation = readJpegOrientation(readFileSync(path.join(outputDir, f)));
      expect(orientation, `${f} must not carry a rotation tag`).toBeUndefined();
    }
    return jpgs.length;
  }

  it("ADF simplex 400 DPI greyscale → one JPG page", async () => {
    expect(
      await runMono({
        fixtureFile: "adf-simplex-400-mono-jpg.jsonl",
        duplex: false,
        resolution: 400,
      }),
    ).toBe(1);
  }, 60_000);

  it("ADF duplex 600 DPI greyscale → two JPG pages (front + back)", async () => {
    expect(
      await runMono({
        fixtureFile: "adf-duplex-600-mono-jpg.jsonl",
        duplex: true,
        resolution: 600,
      }),
    ).toBe(2);
  }, 60_000);

  // Colour PARA byte-equivalence shield (strict). The colour capture's #ADFCRP
  // flags (SKEWDFL1) match our canonical exactly, so the whole 996-byte body is
  // compared with no carve-out. This pins the colour path: #COLC024, the RGB
  // gamma (reused ff680w-adf class), the et2750-um08 CMX, and the 600-DPI
  // scan window. The capture has no init handshake (persistent connection), so it is
  // an oracle only — extracted and compared, not driven.
  it("colour simplex 600 DPI PARA matches composePara byte-for-byte", () => {
    const oracle = loadFixture(path.join(FIX_DIR, "adf-simplex-600-color-jpg.oracle.jsonl"));
    const capturedPara = extractCapturedParaBody(oracle);
    const recipePara = composePara(
      makeParaSpec(recordedDialect(DS575W_FP), "adf-simplex", "jpg", 600, "color"),
    );
    expect(recipePara.length).toBe(996);
    expect(recipePara.equals(capturedPara)).toBe(true);
  });
});

const DS780N_FP = "d13f4af88840a142fff1a7dd9e2ec53becd4aba090daa90fc869ebd446267e44";

// The DS-780N excerpt stops before any image data, so it is compared, not driven.
describe("composePara — DS-780N Epson capture", () => {
  // Two differences are known. Epson's software asked for no skew correction or
  // double-feed detection ("DFL0", two GUI options this service always asks
  // for), and it sends the three tone curves in RED/GRN/BLU order. Everything
  // else, each curve's bytes included, must match.
  const GMT_LENGTH = 268;
  function normalize(para: Buffer): string[] {
    const rsm = para.indexOf("#RSM");
    const gmt = para.indexOf("#GMT");
    const cmx = gmt + 3 * GMT_LENGTH;
    expect(para.toString("latin1", cmx, cmx + 4)).toBe("#CMX");
    const curves = [0, 1, 2].map((i) =>
      para.toString("hex", gmt + i * GMT_LENGTH, gmt + (i + 1) * GMT_LENGTH),
    );
    return [para.toString("hex", rsm, gmt), ...curves.sort(), para.toString("hex", cmx)];
  }
  const flags = (para: Buffer) => para.toString("latin1", 0, para.indexOf("#RSM"));

  it("colour simplex 300 DPI PARA matches composePara but for the GUI flags and curve order", () => {
    const capturedPara = extractCapturedParaBody(
      loadFixture(
        path.join("tools/pcap-extract/captures/ds-780n", "adf-simplex-300-jpg.oracle.jsonl"),
      ),
    );
    const recipePara = composePara(
      makeParaSpec(recordedDialect(DS780N_FP), "adf-simplex", "jpg", 300, "color"),
    );
    expect(recipePara.length).toBe(996);
    expect(normalize(recipePara)).toEqual(normalize(capturedPara));
    expect(flags(capturedPara)).toBe("#ADFCRP DFL0");
    expect(flags(recipePara)).toBe("#ADFCRP SKEWDFL1");
  });
});
