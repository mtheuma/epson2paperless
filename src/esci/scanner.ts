import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import {
  runScanSession,
  socketAsTransport,
  type SessionTransport,
  type SessionTransportFactory,
} from "../scan-session.js";
import { resolveSessionTimestamp } from "../output.js";
import type { WhitePoint } from "../postprocess/auto-color.js";
import { esciGraph, initialSource, unsupportedForcedSource, type EsciCtx } from "./graph.js";
import type { Source, Format } from "./commands.js";
import type { PaperlessUploadOptions } from "../paperless-upload.js";
import { withRawSocketCleanClose } from "./transport.js";
import type { PostProcessProfile } from "../postprocess/index.js";
import type { GrayscaleConversion } from "../config.js";
import type { LegacyDialectEntry } from "./dialects/entry.js";
import { createLogger } from "../logger.js";
import { selectWireDpi } from "../esci2/resolution.js";

const log = createLogger("scanner-esci");

export { appendImageChunk } from "./graph.js";

export interface LegacyScanSession {
  printerIp: string;
  port: number;
  outputDir: string;
  /** Base directory for per-session temp spill; "" means `os.tmpdir()` at runtime. */
  tempDir: string;
  /**
   * Dialect the session starts on; see src/esci/dialects/. The printer's FS I
   * reply can switch it (EsciCtx.entry), e.g. a PID-less trigger on an ET-2550.
   */
  entry: LegacyDialectEntry;
  /** Panel-side Sides selection (true → 2-Sided). Source detected from FS F. */
  duplex: boolean;
  /** Override for FS F autodetection — set via ESCI_FORCE_SOURCE env var. */
  forcedSource: Source | null;
  format: Format;
  jpegQuality: number;
  /**
   * SCAN_RESOLUTION. The legacy wire has no per-scan resolution choice — the
   * fixed raster per format/dialect (LegacyDialectEntry.deliveredDpi) is always
   * what's requested on the wire. When set below that wire resolution, pages
   * are downsampled host-side at finalize; at or above, pages keep the wire
   * resolution (with an info log when it's strictly above).
   */
  resolution?: number;
  /** PRINTER_WHITE_POINT — device cast reference for the auto-colour verdict. */
  whitePoint?: WhitePoint;
  postProcess?: PostProcessProfile;
  /**
   * Finalize-time greyscale pass (default "off"). The legacy wire has no
   * greyscale request, so the dispatcher resolves SCAN_COLOR_MODE=grayscale
   * to "force" (convert every page) and =auto to "auto" (per-page verdict).
   */
  grayscaleConversion?: GrayscaleConversion;
  paperless?: PaperlessUploadOptions;
  /**
   * When true, a non-ACK reply to ESC @ triggers an additional FS Y probe
   * (the ET-4950 ESC/I-2 path's first command) before the session fails.
   * Used to classify printers stuck between ESC/I and ESC/I-2.
   */
  diagnoseProtocol?: boolean;
  /**
   * Test-only hook fired once the session has settled the source (from the
   * FS F replies, from forcedSource, or a fixed-flatbed dialect's pin). Lets
   * the replay-test matrix assert per-fixture detection without needing a
   * mutable return value. Production code does not pass this.
   */
  onSourceDetected?: (source: Source) => void;
  /** Fired once the printer is done with the session; see RunScanSessionOpts. */
  onSessionEnd?: () => void;
}

export type TcpSocketFactory = (host: string, port: number, onConnect?: () => void) => net.Socket;

function makeTcpTransportFactory(
  session: LegacyScanSession,
  socketFactory: TcpSocketFactory,
): SessionTransportFactory {
  return () =>
    new Promise<SessionTransport>((resolve, reject) => {
      // socketAsTransport bridges net.Socket → SessionTransport (its
      // end() overload set isn't a structural subtype). withRawSocketCleanClose
      // adds the polite-close gate so the engine's mandatory post-DONE
      // destroy() doesn't RST the printer mid-FIN handshake (issue #72,
      // symmetric to the TLS path's withEsci2UnlockOnDestroy gate).
      const socket = socketFactory(session.printerIp, session.port, () => {
        resolve(withRawSocketCleanClose(socketAsTransport(socket)));
      });
      socket.once("error", reject);
    });
}

export async function runEsciScan(
  session: LegacyScanSession,
  socketFactory: TcpSocketFactory = (host, port, cb) => net.connect(port, host, cb),
): Promise<void> {
  // Validate the temp-dir base before opening the TCP connection so a bad
  // path fails fast (rather than at first flushPage).
  const tempBase = session.tempDir || os.tmpdir();
  try {
    fs.accessSync(tempBase, fs.constants.W_OK);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to create session temp dir under ${tempBase}: ${msg}`, { cause: err });
  }

  // Reject an ESCI_FORCE_SOURCE a fixed-flatbed dialect can't service before
  // connecting. Every other dialect checks it against the first FS F reply,
  // which says whether the printer has an ADF (STATUS_1A).
  const forcedError = unsupportedForcedSource(session.entry, session.forcedSource);
  if (forcedError) throw forcedError;

  const result = await runScanSession<EsciCtx>({
    graph: esciGraph,
    initialCtx: {
      entry: session.entry,
      duplex: session.duplex,
      forcedSource: session.forcedSource,
      ...initialSource(session.entry, session.forcedSource),
      format: session.format,
      jpegQuality: session.jpegQuality,
      diagnoseProtocol: session.diagnoseProtocol ?? false,
      inInterPageLoop: false,
      pageCount: 0,
      gammaChannelIdx: 0,
      geom: null,
      imageBuffer: Buffer.alloc(0),
      imageBufferOffset: 0,
      deferredImageChunks: [],
    },
    transportFactory: makeTcpTransportFactory(session, socketFactory),
    outputDir: session.outputDir,
    tempDir: session.tempDir,
    sessionTs: resolveSessionTimestamp(new Date(), session.outputDir),
    action: session.format === "pdf" ? "pdf" : "jpg",
    paperless: session.paperless,
    onSessionEnd: session.onSessionEnd,
    postProcess: session.postProcess ?? "none",
    jpegQuality: session.jpegQuality,
    whitePoint: session.whitePoint,
    // Known up front on this path (no dialect-dependent wire capability),
    // but the engine resolves it from the ctx like the tone curve.
    resolveGrayscaleConversion: () => session.grayscaleConversion ?? "off",
    // The legacy wire has no per-scan resolution choice — deliveredDpi is a pure
    // function of format (and, for some future dialect, source), so this
    // could read session.format directly, but it reads ctx like the ESC/I-2
    // resolvers to stay resilient if a future dialect ever varies the wire
    // resolution by the detected source too. Delegates the actual selection to the
    // shared `selectWireDpi` (src/esci2/resolution.ts) with a single-element
    // advertised set — the fixed wire resolution is the only DPI this wire can
    // ever produce, so "exact"/"smallest-above"/"capped" collapse to
    // "at delivered"/"below delivered"/"above delivered" respectively.
    resolveDownsample: (ctx: EsciCtx) => {
      if (session.resolution === undefined) return undefined;
      const delivered = ctx.entry.deliveredDpi({ source: ctx.source, format: ctx.format });
      const sel = selectWireDpi(session.resolution, [delivered]);
      if (sel.downsampleToDpi !== undefined) {
        return { fromDpi: sel.wireDpi, toDpi: sel.downsampleToDpi };
      }
      if (sel.cappedFrom !== undefined) {
        log.info(
          `Target resolution ${session.resolution} DPI exceeds what this model delivers ` +
            `(${delivered} DPI ${ctx.format}) — delivering ${delivered} DPI`,
        );
      }
      return undefined;
    },
    // No density resolver is needed here: the wire resolution is stamped into
    // each page at encode (makeFlushTransition → encodeRawRgbToJpeg), so the
    // exact-match and capped-above cases already carry it, and a downsample
    // re-stamps its own target.
  });

  // Fire the public onSourceDetected hook only on success paths AND only
  // when the session actually settled the source. Production callers don't pass this hook;
  // the replay-test matrix uses it to assert per-fixture detection.
  if (result.ok && result.finalCtx.sourceDetected) {
    session.onSourceDetected?.(result.finalCtx.source);
  }

  if (!result.ok) throw result.reason;
}
