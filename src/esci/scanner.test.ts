import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { runEsciScan, appendImageChunk } from "./scanner.js";
import { parseIsPacket, buildIsPacket, IS_HEADER_SIZE } from "../protocol.js";
import { FakeTcpSocket } from "./test-support/fake-tcp-socket.js";
import {
  loadFixture,
  driveFixture,
  concatHostBytes,
  type FixtureEvent,
} from "./test-support/replay.js";
import { readJpegOrientation } from "../exif.js";
import { WF3620_ENTRY } from "./dialects/wf3620.js";
import { ET2550_ENTRY } from "./dialects/et2550.js";
import { XP620_ENTRY } from "./dialects/xp620.js";
import type { LegacyDialectEntry } from "./dialects/entry.js";
import { fsFAdfInstalled } from "./commands.js";
import { captureLogs } from "./test-support/log-capture.js";
import { decodeToRaster } from "../test-oracle/decode.js";
import { buildTestPageRaster } from "../test-oracle/test-support/raster-draw.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, "..", "..", "tools", "pcap-extract", "captures");
/**
 * A fixture event's FS F status reply (a 16-byte IS-0xa000 payload), or null.
 * Each p>h event in the legacy fixtures is exactly one IS frame.
 */
function fsFReply(event: FixtureEvent): Buffer | null {
  if (event.dir !== "p>h" || !("hex" in event)) return null;
  const pkt = parseIsPacket(Buffer.from(event.hex, "hex"));
  return pkt?.type === 0xa000 && pkt.payloadSize === 16 ? pkt.payload : null;
}

// ---------------------------------------------------------------------------
// Per-fixture metadata driving the it.each replay matrix
// ---------------------------------------------------------------------------

interface FixtureSpec {
  path: string; // relative to tools/pcap-extract/captures/
  format: "jpg" | "pdf";
  duplex: boolean; // panel-side Sides selection — drives ADF source
  entry: LegacyDialectEntry;
  expectedDetectedSource: "adf-simplex" | "adf-duplex" | "flatbed";
  expectedFileCount: number;
  expectedBackPages: number[]; // 1-based page numbers; [] for non-duplex
  expectedPdfPageCount?: number; // set for multi-page or rotation-checked PDFs
  /**
   * Physical anchors, deliberately literals rather than reads of the dialect
   * table (issue #221): the DPI every output JPG must carry, and the page
   * width in points (pixels × 72 / DPI) every composed PDF page must have.
   */
  expectedDpi: number;
  expectedWidthPt: number;
  /** Finalize post-processing mode — `document` re-encodes every page host-side. */
  postProcess: "none" | "document";
}

const FIXTURE_SPECS: FixtureSpec[] = [
  // Pure-detection: no forcedSource — STATUS_2 reads FS F.
  {
    path: "wf-3620/adf-single-page-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-simplex",
    expectedFileCount: 1,
    expectedBackPages: [],
  },
  {
    path: "wf-3620/adf-single-page-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-simplex",
    expectedFileCount: 1,
    expectedBackPages: [],
  },
  {
    path: "wf-3620/adf-3-page-simplex-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-simplex",
    expectedFileCount: 3,
    expectedBackPages: [],
  },
  {
    path: "wf-3620/adf-3-page-simplex-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-simplex",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: 3,
  },
  {
    path: "wf-3620/adf-2-page-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: true,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-duplex",
    expectedFileCount: 2,
    expectedBackPages: [2],
  },
  {
    path: "wf-3620/adf-2-page-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: true,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-duplex",
    expectedFileCount: 1,
    expectedBackPages: [2],
    expectedPdfPageCount: 2,
  },
  {
    path: "wf-3620/adf-4-page-duplex-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: true,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-duplex",
    expectedFileCount: 4,
    expectedBackPages: [2, 4],
  },
  {
    path: "wf-3620/adf-4-page-duplex-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: true,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-duplex",
    expectedFileCount: 1,
    expectedBackPages: [2, 4],
    expectedPdfPageCount: 4,
  },
  {
    path: "wf-3620/flatbed-single-page-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
  },
  {
    path: "wf-3620/flatbed-single-page-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "none",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
  },
  {
    path: "xp-620/flatbed.jsonl",
    format: "jpg",
    expectedDpi: 300,
    expectedWidthPt: 595.44,
    postProcess: "none",
    duplex: false,
    entry: XP620_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: undefined,
  },
  {
    path: "xp-620/flatbed.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 595.44,
    postProcess: "none",
    duplex: false,
    entry: XP620_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: 1,
  },
  {
    path: "et-2550/flatbed.jsonl",
    format: "jpg",
    expectedDpi: 300,
    expectedWidthPt: 612,
    postProcess: "none",
    duplex: false,
    entry: ET2550_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: undefined,
  },
  {
    path: "et-2550/flatbed.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 612,
    postProcess: "none",
    duplex: false,
    entry: ET2550_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: 1,
  },
  // POST_PROCESS=document re-encodes every page host-side and writes its own
  // EXIF resolution; the wire resolution must survive that on both formats.
  {
    path: "wf-3620/flatbed-single-page-pdf.jsonl",
    format: "pdf",
    expectedDpi: 300,
    expectedWidthPt: 594.72,
    postProcess: "document",
    duplex: false,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "flatbed",
    expectedFileCount: 1,
    expectedBackPages: [],
    expectedPdfPageCount: 1,
  },
  {
    path: "wf-3620/adf-2-page-jpeg.jsonl",
    format: "jpg",
    expectedDpi: 600,
    expectedWidthPt: 594.72,
    postProcess: "document",
    duplex: true,
    entry: WF3620_ENTRY,
    expectedDetectedSource: "adf-duplex",
    expectedFileCount: 2,
    expectedBackPages: [2],
  },
];

// What each model's FS I identity reply names, keyed by fixture directory.
// Literals from the captures, not reads of the dialect table.
const EXPECTED_IDENTITY: Record<string, { productName: string; firmware: string }> = {
  "wf-3620": { productName: "PID 08B8", firmware: "1.20" },
  "xp-620": { productName: "PID 08C8", firmware: "1.10" },
  "et-2550": { productName: "PID 1106", firmware: "1.40" },
};

/**
 * What a session logged about its identity: the dialect line's data, plus
 * every warning. All warnings, not just identity-worded ones, so rewording
 * the identity warning can't let it slip past a `warnings: []` assertion.
 */
function identityLogs(lines: ReturnType<typeof captureLogs>["lines"]): {
  resolved: unknown[];
  warnings: string[];
} {
  return {
    resolved: lines.filter((l) => l.text.endsWith("Dialect resolved")).map((l) => l.data),
    warnings: lines.filter((l) => l.stream === "warn").map((l) => l.text),
  };
}

// ---------------------------------------------------------------------------
// Replay matrix
// ---------------------------------------------------------------------------

describe("scanner-esci", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "leg-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "leg-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(FIXTURE_SPECS)(
    "$path ($format, post-process $postProcess): detects $expectedDetectedSource and produces $expectedFileCount file(s)",
    async ({
      path: fixturePath,
      format,
      duplex,
      entry,
      expectedDetectedSource,
      expectedFileCount,
      expectedBackPages,
      expectedPdfPageCount,
      expectedDpi,
      expectedWidthPt,
      postProcess,
    }) => {
      const fixture = loadFixture(path.join(FIXTURES, fixturePath));
      const fake = new FakeTcpSocket();
      let detectedSource: string | null = null;

      const logs = captureLogs();
      try {
        const sessionPromise = runEsciScan(
          {
            printerIp: "1.2.3.4",
            port: 1865,
            outputDir,
            tempDir,
            entry,
            duplex,
            forcedSource: null, // pure detection — no override
            format,
            jpegQuality: 90,
            postProcess,
            onSourceDetected: (s) => {
              detectedSource = s;
            },
          },
          fake.asFactory(),
        );
        await driveFixture(fixture, fake, sessionPromise);
      } finally {
        logs.restore();
      }

      // Identity: the first FS I reply is decoded and matches the dialect,
      // logged once even when ADF pages re-read FS I.
      const expectedIdentity = EXPECTED_IDENTITY[fixturePath.split("/")[0]];
      expect(identityLogs(logs.lines)).toEqual({
        resolved: [{ dialect: entry.name, ...expectedIdentity }],
        warnings: [],
      });

      // Shield: the scanner reproduced the captured host transcript exactly.
      expect(Buffer.concat(fake.writes).toString("hex")).toBe(
        concatHostBytes(fixture).toString("hex"),
      );

      // Detection assertion — captured via the onSourceDetected hook.
      expect(detectedSource).toBe(expectedDetectedSource);

      const files = readdirSync(outputDir).sort();
      expect(files).toHaveLength(expectedFileCount);

      // Format-specific suffix assertion.
      if (format === "jpg") {
        for (const f of files) expect(f).toMatch(/\.jpg$/);
      } else {
        for (const f of files) expect(f).toMatch(/\.pdf$/);
      }

      // Physical-size and back-page rotation assertions. Legacy pages are
      // host-encoded from raw RGB, so the dialect's wire resolution has to be
      // stamped into the JFIF header — without it the page reads as 72 DPI
      // and an A4 scan at 300 DPI becomes a 34 × 49 inch page box in the
      // composed PDF (issue #221 follow-up). Anchored to the literal
      // expectations on the spec, never to the dialect table.
      if (format === "jpg") {
        // files is sorted; pages are 1-based. files[0] = page 1, files[1] = page 2, …
        for (let i = 0; i < files.length; i++) {
          const bytes = readFileSync(path.join(outputDir, files[i]));
          expect((await sharp(bytes).metadata()).density).toBe(expectedDpi);
          // Back pages carry EXIF Orientation=3 (the ADF U-turn delivers them
          // upside down); front pages carry no EXIF orientation at all. The
          // document correction bakes the rotation into the pixels and writes an
          // upright tag instead, so there no page may still claim 3.
          const orientation = readJpegOrientation(bytes);
          if (postProcess === "document") {
            expect(orientation).not.toBe(3);
          } else {
            expect(orientation).toBe(expectedBackPages.includes(i + 1) ? 3 : undefined);
          }
        }
      }

      if (format === "pdf") {
        // pdf-lib uses object streams (compressed by default), so plain-text search is unreliable;
        // load the document and query page geometry and rotation programmatically.
        const pdfBytes = readFileSync(path.join(outputDir, files[0]));
        const doc = await PDFDocument.load(pdfBytes);
        // Page box is in points: pixels × 72 / wire resolution.
        for (let i = 0; i < doc.getPageCount(); i++) {
          expect(doc.getPage(i).getSize().width).toBeCloseTo(expectedWidthPt, 1);
        }
        if (expectedPdfPageCount !== undefined) {
          expect(doc.getPageCount()).toBe(expectedPdfPageCount);
          for (let i = 0; i < expectedPdfPageCount; i++) {
            const pageNum = i + 1;
            if (expectedBackPages.includes(pageNum)) {
              expect(doc.getPage(i).getRotation().angle).toBe(180);
            } else {
              expect(doc.getPage(i).getRotation().angle).toBe(0);
            }
          }
        }
      }
    },
    240_000,
  );

  // -------------------------------------------------------------------------
  // Pixel round-trip (issue #27). The matrix above streams a flat grey fill,
  // which looks the same however the pixels are scrambled. These stream a drawn
  // compatibility page instead and check every output pixel against a direct
  // encode of that page, so wrong channel order, stride, block boundaries or
  // page order all fail.
  // -------------------------------------------------------------------------

  it.each([
    {
      path: "wf-3620/adf-2-page-jpeg.jsonl",
      entry: WF3620_ENTRY,
      duplex: true,
      size: { width: 4956, height: 7002 },
      pageCount: 2,
    },
    {
      path: "xp-620/flatbed.jsonl",
      entry: XP620_ENTRY,
      duplex: false,
      size: { width: 2481, height: 3507 },
      pageCount: 1,
    },
    {
      path: "et-2550/flatbed.jsonl",
      entry: ET2550_ENTRY,
      duplex: false,
      size: { width: 2550, height: 3509 },
      pageCount: 1,
    },
  ])(
    "$path: every pixel of a drawn page survives the block stream",
    async ({ path: fixturePath, entry, duplex, size, pageCount }) => {
      // Each page gets its own marker colour, so swapped pages can't pass.
      const markers = [
        { r: 255, g: 0, b: 0 },
        { r: 0, g: 0, b: 255 },
      ];
      const pages = markers
        .slice(0, pageCount)
        .map((marker) => buildTestPageRaster({ sizePx: size, marker }).raster.data);
      const fake = new FakeTcpSocket();
      const sessionPromise = runEsciScan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          outputDir,
          tempDir,
          entry,
          duplex,
          forcedSource: null,
          format: "jpg",
          jpegQuality: 90,
          postProcess: "none",
        },
        fake.asFactory(),
      );
      await driveFixture(
        loadFixture(path.join(FIXTURES, fixturePath)),
        fake,
        sessionPromise,
        pages,
      );

      const files = readdirSync(outputDir).sort();
      expect(files).toHaveLength(pageCount);
      for (let i = 0; i < pageCount; i++) {
        const actual = await decodeToRaster(readFileSync(path.join(outputDir, files[i])));
        const expected = await decodeToRaster(
          await sharp(pages[i], { raw: { ...size, channels: 3 } })
            .jpeg({ quality: 90 })
            .toBuffer(),
        );
        expect({ width: actual.width, height: actual.height }).toEqual(size);
        // Buffer.equals, not toEqual: a failing 100 MB diff would never print.
        expect(actual.data.equals(expected.data), `page ${i + 1} pixels`).toBe(true);
      }
    },
    60_000,
  );

  // -------------------------------------------------------------------------
  // Small targeted test: 0x0c 0x00 page-eject byte search
  // -------------------------------------------------------------------------

  it("adf-single-page-jpeg: emits the 0x0c 0x00 page-eject after the image stream", async () => {
    const fixture = loadFixture(path.join(FIXTURES, "wf-3620/adf-single-page-jpeg.jsonl"));
    const fake = new FakeTcpSocket();

    const sessionPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: "adf-simplex",
        format: "jpg",
        jpegQuality: 90,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // Flatten all writes and look for `0c 00` inside an IS-0x2000 passthru
    const allWrites = Buffer.concat(fake.writes);
    let pos = 0;
    let foundEject = false;
    while (pos < allWrites.length) {
      const pkt = parseIsPacket(allWrites.subarray(pos));
      if (!pkt) break;
      // IS-0x2000 passthru envelope: payload starts with 8-byte preamble (cmd_size + reply_size BE u32),
      // followed by the actual command bytes. The page-eject command body is `0c 00`.
      if (pkt.type === 0x2000 && pkt.payload.length >= 10) {
        const cmdSize = pkt.payload.readUInt32BE(0);
        if (cmdSize === 2) {
          const cmd = pkt.payload.subarray(8, 8 + 2);
          if (cmd[0] === 0x0c && cmd[1] === 0x00) {
            foundEject = true;
            break;
          }
        }
      }
      pos += pkt.totalSize;
    }
    expect(foundEject).toBe(true);
  }, 60_000);

  // The daemon frees the scan slot on this hook (issue #155), so the shell
  // must hand it to the engine.
  it("flatbed-single-page-jpeg: fires onSessionEnd once", async () => {
    const fixture = loadFixture(path.join(FIXTURES, "wf-3620/flatbed-single-page-jpeg.jsonl"));
    const fake = new FakeTcpSocket();
    const onSessionEnd = vi.fn();

    const sessionPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: null,
        format: "jpg",
        jpegQuality: 90,
        onSessionEnd,
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);
    expect(onSessionEnd).toHaveBeenCalledTimes(1);
  }, 60_000);

  // -------------------------------------------------------------------------
  // SCAN_COLOR_MODE=grayscale — the legacy wire has no greyscale request, so
  // the shared finalize converts every page host-side (grayscaleConversion
  // "force" threaded in by the dispatcher).
  // -------------------------------------------------------------------------

  it("flatbed-single-page-jpeg with grayscaleConversion=force: output is single-channel", async () => {
    const fixture = loadFixture(path.join(FIXTURES, "wf-3620/flatbed-single-page-jpeg.jsonl"));
    const fake = new FakeTcpSocket();

    const sessionPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: null,
        format: "jpg",
        jpegQuality: 90,
        grayscaleConversion: "force",
      },
      fake.asFactory(),
    );
    await driveFixture(fixture, fake, sessionPromise);

    // Wire shield: the greyscale setting must not change a single host byte.
    expect(Buffer.concat(fake.writes).toString("hex")).toBe(
      concatHostBytes(fixture).toString("hex"),
    );

    const files = readdirSync(outputDir);
    expect(files).toHaveLength(1);
    expect((await sharp(path.join(outputDir, files[0])).metadata()).channels).toBe(1);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Unrecognised legacy PID: the WF-3620 settings still run, byte for byte,
  // and the session says so. Same fixture with the FS I product field
  // rewritten — nothing else in the session reads it.
  // -------------------------------------------------------------------------

  // scan:now and the webhook carry no PID, so the session starts on the WF-3620
  // fallback. The ET-2550 names itself in the first FS I reply, and its setup
  // up to there is the WF-3620's, so the session must finish as the ET-2550.
  it.each(["jpg", "pdf"] as const)(
    "a PID-less %s scan on an ET-2550 switches to its dialect and reproduces its transcript",
    async (format) => {
      const fixture = loadFixture(path.join(FIXTURES, "et-2550/flatbed.jsonl"));
      const fake = new FakeTcpSocket();
      let detectedSource: string | null = null;

      const logs = captureLogs();
      try {
        const sessionPromise = runEsciScan(
          {
            printerIp: "1.2.3.4",
            port: 1865,
            outputDir,
            tempDir,
            entry: WF3620_ENTRY, // resolveLegacyEntry(null)
            duplex: false,
            forcedSource: null,
            format,
            jpegQuality: 90,
            onSourceDetected: (s) => {
              detectedSource = s;
            },
          },
          fake.asFactory(),
        );
        await driveFixture(fixture, fake, sessionPromise);
      } finally {
        logs.restore();
      }

      expect(Buffer.concat(fake.writes).toString("hex")).toBe(
        concatHostBytes(fixture).toString("hex"),
      );
      expect(detectedSource).toBe("flatbed");
      expect(identityLogs(logs.lines)).toEqual({ resolved: [], warnings: [] });
      expect(logs.lines.filter((l) => l.text.includes("switching")).map((l) => l.text)).toEqual([
        expect.stringContaining(
          "Printer identifies as PID 1106, which has its own et2550 dialect — switching from the wf3620 settings",
        ),
      ]);

      // The ET-2550's wire resolution (300), not the WF-3620's 600 for JPG.
      const files = readdirSync(outputDir);
      expect(files).toHaveLength(1);
      const bytes = readFileSync(path.join(outputDir, files[0]));
      if (format === "jpg") {
        expect((await sharp(bytes).metadata()).density).toBe(300);
      } else {
        const doc = await PDFDocument.load(bytes);
        expect(doc.getPage(0).getSize().width).toBeCloseTo(612, 1);
      }
    },
    60_000,
  );

  // The ET-2550's first FS F reply says no ADF is fitted, whether the session
  // started on its own dialect (trigger PID) or switched to it at FS I.
  it.each([
    ["a PID-less", WF3620_ENTRY],
    ["an ET-2550 PID", ET2550_ENTRY],
  ] as const)(
    "%s scan on an ET-2550 with an ADF ESCI_FORCE_SOURCE stops at the first FS F reply",
    async (_trigger, entry) => {
      const fixture = loadFixture(path.join(FIXTURES, "et-2550/flatbed.jsonl"));
      const firstStatusIdx = fixture.findIndex((e) => fsFReply(e) !== null);
      expect(firstStatusIdx).toBeGreaterThan(0);
      const fake = new FakeTcpSocket();

      const sessionPromise = runEsciScan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          outputDir,
          tempDir,
          entry,
          duplex: false,
          forcedSource: "adf-simplex",
          format: "jpg",
          jpegQuality: 90,
        },
        fake.asFactory(),
      );
      await expect(
        driveFixture(fixture.slice(0, firstStatusIdx + 1), fake, sessionPromise),
      ).rejects.toThrow(
        "ESCI_FORCE_SOURCE=adf-simplex, but the printer reports no ADF fitted. " +
          "Unset ESCI_FORCE_SOURCE or set it to flatbed.",
      );

      // Nothing is sent after that reply: the session stops there.
      expect(Buffer.concat(fake.writes).toString("hex")).toBe(
        concatHostBytes(fixture.slice(0, firstStatusIdx)).toString("hex"),
      );
      expect(readdirSync(outputDir)).toEqual([]);
    },
  );

  // Every FS F reply in the committed captures: byte 1 bit 7 (ADF installed)
  // is set on every WF-3620 reply, flatbed scans included, and clear on the
  // flatbed-only ET-2550 and XP-620.
  it.each([
    ["wf-3620", true],
    ["et-2550", false],
    ["xp-620", false],
  ] as const)("every %s FS F reply reports ADF installed: %s", (dir, expected) => {
    const files = readdirSync(path.join(FIXTURES, dir)).filter((f) => f.endsWith(".jsonl"));
    const flags = files.flatMap((f) =>
      loadFixture(path.join(FIXTURES, dir, f)).flatMap((e) => {
        const reply = fsFReply(e);
        return reply ? [fsFAdfInstalled(reply)] : [];
      }),
    );
    expect(flags.length).toBeGreaterThan(0);
    expect(new Set(flags)).toEqual(new Set([expected]));
  });

  it("an unrecognised PID in the FS I reply logs the untested line and runs the WF-3620 settings unchanged", async () => {
    const fixture = loadFixture(path.join(FIXTURES, "wf-3620/flatbed-single-page-jpeg.jsonl"));
    const original = Buffer.from("PID 08B8", "latin1").toString("hex");
    const renamed = Buffer.from("PID 0999", "latin1").toString("hex");
    const patched = fixture.map((e) =>
      e.dir === "p>h" && "hex" in e ? { ...e, hex: e.hex.replace(original, renamed) } : e,
    );
    expect(JSON.stringify(patched)).not.toBe(JSON.stringify(fixture));
    const fake = new FakeTcpSocket();

    const logs = captureLogs();
    try {
      const sessionPromise = runEsciScan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          outputDir,
          tempDir,
          entry: WF3620_ENTRY, // what the fallback resolves for an unknown or absent PID
          duplex: false,
          forcedSource: null,
          format: "jpg",
          jpegQuality: 90,
        },
        fake.asFactory(),
      );
      await driveFixture(patched, fake, sessionPromise);
    } finally {
      logs.restore();
    }

    expect(Buffer.concat(fake.writes).toString("hex")).toBe(
      concatHostBytes(fixture).toString("hex"),
    );
    expect(readdirSync(outputDir)).toHaveLength(1);
    const { resolved, warnings } = identityLogs(logs.lines);
    expect(resolved).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "Older ESC/I model PID 0999 not recognised — untested, trying the WF-3620 settings, please report",
    );
  }, 60_000);
});

// ---------------------------------------------------------------------------
// SCAN_RESOLUTION host-side downsample fallback — the legacy wire has no
// per-scan resolution choice (fixed raster per format/dialect), so every axis
// is resolved host-side from LegacyDialectEntry.deliveredDpi. Spies on
// finalizeSession (same technique as scan-session.test.ts's plumbing test)
// to observe the `downsample` opt the scanner's resolveDownsample resolver
// computes, without needing pixel-level assertions on the fixture image.
// ---------------------------------------------------------------------------

describe("SCAN_RESOLUTION host-side downsample fallback (legacy path)", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "leg-ds-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "leg-ds-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function runWithDownsampleSpy(opts: {
    fixturePath: string;
    format: "jpg" | "pdf";
    resolution: number | undefined;
  }): Promise<{ downsample: unknown; infoLogs: string[] }> {
    const fixture = loadFixture(path.join(FIXTURES, opts.fixturePath));
    const fake = new FakeTcpSocket();

    const outputTail = await import("../output-tail.js");
    let capturedDownsample: unknown = "unset";
    const finalizeSpy = vi.spyOn(outputTail, "finalizeSession").mockImplementation((args) => {
      capturedDownsample = args.downsample;
      return Promise.resolve();
    });
    const infoLogs: string[] = [];
    const consoleSpy = vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      infoLogs.push(String(msg));
    });

    try {
      const sessionPromise = runEsciScan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          outputDir,
          tempDir,
          entry: WF3620_ENTRY,
          duplex: false,
          forcedSource: "flatbed",
          format: opts.format,
          jpegQuality: 90,
          resolution: opts.resolution,
        },
        fake.asFactory(),
      );
      await driveFixture(fixture, fake, sessionPromise);
    } finally {
      finalizeSpy.mockRestore();
      consoleSpy.mockRestore();
    }

    return { downsample: capturedDownsample, infoLogs };
  }

  // The wire resolution itself is stamped at encode and asserted by the replay
  // matrix above; these cover only the downsample decision and its log.

  it("target below the wire resolution (600, JPG): resolveDownsample yields {fromDpi:600, toDpi:150}", async () => {
    const { downsample, infoLogs } = await runWithDownsampleSpy({
      fixturePath: "wf-3620/flatbed-single-page-jpeg.jsonl",
      format: "jpg",
      resolution: 150,
    });
    expect(downsample).toEqual({ fromDpi: 600, toDpi: 150 });
    expect(infoLogs.some((l) => /exceeds|maximum|delivers/.test(l))).toBe(false);
  }, 60_000);

  it("target above the wire resolution (target 800, wire 300, PDF): resolveDownsample undefined, plus an info log", async () => {
    const { downsample, infoLogs } = await runWithDownsampleSpy({
      fixturePath: "wf-3620/flatbed-single-page-pdf.jsonl",
      format: "pdf",
      resolution: 800,
    });
    expect(downsample).toBeUndefined();
    expect(infoLogs.some((l) => /exceeds|maximum|delivers/.test(l))).toBe(true);
  }, 60_000);

  it("target exactly equal to the wire resolution (600, JPG): resolveDownsample undefined, no info log", async () => {
    const { downsample, infoLogs } = await runWithDownsampleSpy({
      fixturePath: "wf-3620/flatbed-single-page-jpeg.jsonl",
      format: "jpg",
      resolution: 600,
    });
    expect(downsample).toBeUndefined();
    expect(infoLogs.some((l) => /exceeds|maximum|delivers/.test(l))).toBe(false);
  }, 60_000);

  it("resolution unset: resolveDownsample undefined, no info log", async () => {
    const { downsample, infoLogs } = await runWithDownsampleSpy({
      fixturePath: "wf-3620/flatbed-single-page-jpeg.jsonl",
      format: "jpg",
      resolution: undefined,
    });
    expect(downsample).toBeUndefined();
    expect(infoLogs.some((l) => /exceeds|maximum|delivers/.test(l))).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// appendImageChunk unit tests
// ---------------------------------------------------------------------------

describe("appendImageChunk", () => {
  it("drops the trailing status byte and copies the pixels", () => {
    const dest = Buffer.alloc(8, 0x00);
    const offset = appendImageChunk(Buffer.from([0xaa, 0xbb, 0xcc, 0x00]), dest, 2);
    expect(offset).toBe(5);
    expect(Array.from(dest)).toEqual([0x00, 0x00, 0xaa, 0xbb, 0xcc, 0x00, 0x00, 0x00]);
  });

  it("concatenates pixels from multiple chunks contiguously", () => {
    const dest = Buffer.alloc(6, 0x00);
    let offset = 0;
    offset = appendImageChunk(Buffer.from([0x11, 0x22, 0x00]), dest, offset);
    offset = appendImageChunk(Buffer.from([0x33, 0x44, 0x55, 0x66, 0x00]), dest, offset);
    expect(offset).toBe(6);
    expect(Array.from(dest)).toEqual([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
  });

  it("treats a 1-byte status-only chunk as zero pixels", () => {
    const dest = Buffer.alloc(4, 0xee);
    const offset = appendImageChunk(Buffer.from([0x00]), dest, 1);
    expect(offset).toBe(1);
    expect(Array.from(dest)).toEqual([0xee, 0xee, 0xee, 0xee]);
  });
});

// ---------------------------------------------------------------------------
// Failure-mode matrix (from D.4)
// ---------------------------------------------------------------------------

describe("runEsciScan failure-mode matrix", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "leg-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "leg-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects on socket error mid-session", async () => {
    const fake = new FakeTcpSocket();
    const scanPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: "adf-simplex",
        format: "jpg",
        jpegQuality: 90,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    fake.emit("error", new Error("ECONNREFUSED"));
    await expect(scanPromise).rejects.toThrow(/socket error|ECONNREFUSED/i);
  });

  it("rejects on protocol violation (welcome with wrong packet type)", async () => {
    const fake = new FakeTcpSocket();
    const scanPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: "adf-simplex",
        format: "jpg",
        jpegQuality: 90,
      },
      fake.asFactory(),
    );
    fake.simulateConnect();
    // WELCOME state expects IS type 0x8000. Feed type 0xa000 — engine routes
    // through its "Unexpected packet type ... in state WELCOME" failure path.
    // (Raw garbage that doesn't form a valid IS header would just buffer until timeout.)
    fake.feed(buildIsPacket(0xa000, Buffer.alloc(0)));
    await expect(scanPromise).rejects.toThrow(/Unexpected packet type 0xa000 in state WELCOME/);
  });

  it("rejects a non-flatbed ESCI_FORCE_SOURCE against a fixed-flatbed entry", async () => {
    await expect(
      runEsciScan(
        {
          printerIp: "1.2.3.4",
          port: 1865,
          outputDir,
          tempDir,
          duplex: false,
          forcedSource: "adf-simplex",
          format: "jpg",
          jpegQuality: 90,
          entry: XP620_ENTRY,
        },
        new FakeTcpSocket().asFactory(),
      ),
    ).rejects.toThrow(/ESCI_FORCE_SOURCE.*flatbed|does not support/i);
  });
});

// ---------------------------------------------------------------------------
// FS F unknown-byte handling (E.5)
// ---------------------------------------------------------------------------

describe("FS F unknown-byte handling", () => {
  let outputDir: string;
  let tempDir: string;

  beforeEach(() => {
    outputDir = mkdtempSync(path.join(os.tmpdir(), "leg-out-"));
    tempDir = mkdtempSync(path.join(os.tmpdir(), "leg-tmp-"));
  });

  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects when the STATUS_2 FS F byte is not 0x01 or 0x81", async () => {
    const fixture = loadFixture(path.join(FIXTURES, "wf-3620/adf-single-page-jpeg.jsonl"));
    // Each p>h IS frame is a single complete event (12-byte header + payload).
    // STATUS_n replies are IS-0xa000 with a 16-byte payload. The sequence is:
    // STATUS_1A (1st a000/16 frame), STATUS_1B (2nd a000/16 frame), then
    // STATUS_2 (3rd a000/16 frame). We mutate the payload's first byte (at
    // offset IS_HEADER_SIZE within the combined frame) of the 3rd.
    let fsFHeaderCount = 0;
    const mutated = fixture.map((event) => {
      if (event.dir !== "p>h" || !("hex" in event)) return event;
      const buf = Buffer.from(event.hex, "hex");
      if (buf.length !== IS_HEADER_SIZE + 16) return event;
      const type = buf.readUInt16BE(2);
      const length = buf.readUInt32BE(6);
      if (type !== 0xa000 || length !== 16) return event;
      fsFHeaderCount++;
      if (fsFHeaderCount !== 3) return event;
      // The 3rd a000/16 frame is STATUS_2; mutate its payload byte 0 to 0x00.
      buf[IS_HEADER_SIZE] = 0x00;
      return { ...event, hex: buf.toString("hex") };
    });

    const fake = new FakeTcpSocket();
    const sessionPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: WF3620_ENTRY,
        duplex: false,
        forcedSource: null,
        format: "jpg",
        jpegQuality: 90,
      },
      fake.asFactory(),
    );
    // Attach a no-op catch to prevent Node from flagging sessionPromise as
    // unhandled before driveFixture awaits it internally.
    sessionPromise.catch(() => {});
    await expect(driveFixture(mutated, fake, sessionPromise)).rejects.toThrow(
      /Unrecognised FS F status 0x00/,
    );
  });
  it("ET-2550: a connection close during teardown still saves the already-flushed page", async () => {
    // The teardown reply arrives ~10 s after the `ESC )` on real hardware, and
    // the capture ends mid-connection so we have never observed the socket
    // closing gracefully. A drop in that window is realistic -- and by then the
    // page has already flushed, so it must not cost the user their scan.
    const fixture = loadFixture(path.join(FIXTURES, "et-2550/flatbed.jsonl"));
    const withoutTeardownReply = fixture.slice(0, -1);
    const fake = new FakeTcpSocket();

    const sessionPromise = runEsciScan(
      {
        printerIp: "1.2.3.4",
        port: 1865,
        outputDir,
        tempDir,
        entry: ET2550_ENTRY,
        duplex: false,
        forcedSource: null,
        format: "jpg",
        jpegQuality: 90,
      },
      fake.asFactory(),
    );
    sessionPromise.catch(() => {});

    // Feed everything but the teardown reply, then wait until the scanner has
    // actually emitted the full transcript (page encode is async, so feeding
    // the last packet does not mean teardown has been reached) and drop the
    // connection at that point.
    await driveFixture(withoutTeardownReply, fake, Promise.resolve());
    const expected = concatHostBytes(fixture);
    const deadline = Date.now() + 15_000;
    while (Buffer.concat(fake.writes).length < expected.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(Buffer.concat(fake.writes).toString("hex")).toBe(expected.toString("hex"));
    fake.end();
    await sessionPromise;

    expect(readdirSync(outputDir)).toHaveLength(1);
  });
});
