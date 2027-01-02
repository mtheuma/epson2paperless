import {
  describePerFormatSettings,
  effectiveScanSettings,
  findNamedJob,
  resolveJobOutputDir,
  isPaperlessEnabled,
  resolveGrayscaleConversion,
  type Config,
  type ScanSettings,
} from "./config.js";
import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "./logger.js";
import { createPrinterTarget, getLocalIpForTarget, type PrinterTarget } from "./network.js";
import { createKeepaliveResponder, type KeepaliveResponder } from "./keepalive.js";
import type { PaperlessUploadOptions } from "./paperless-upload.js";
import { detectTls, detectVariant, type Variant } from "./protocol-probe.js";
import { runEsci2Scan, runEsci2ScanOverPlain } from "./esci2/scanner.js";
import { runEsciScan } from "./esci/scanner.js";
import { resolveLegacyEntry } from "./esci/dialects/registry.js";
import { runJobListCommit, runJobNumberCommit, type JobControlOptions } from "./job-control.js";
import { PID_FF680W, PID_DS575W, PID_ESC320W } from "./printer-ids.js";
import {
  isV3Request,
  PushScanRefusedError,
  resolveEffectiveAction,
  type PushScanCallback,
  type PushScanInfo,
  type PushScanRequestKind,
  type PushScanServerOptions,
} from "./pushscan.js";
import { setLastScanTime, type ScanTriggerOptions } from "./health.js";
import type { ScanAdmission, SingleScanAdmission } from "./scan-admission.js";
import type { InflightTracker } from "./lifecycle.js";

const log = createLogger("startup");

export function logStartupBanner(config: Config, modeMessage: string): void {
  log.info(modeMessage);
  log.info(`Printer target: ${config.printerIp ?? config.printerHostname}`);
  log.info(`Destination name: ${config.scanDestName}`);
  log.info(`Output directory: ${config.outputDir}`);
  if (config.jobs) log.info(`Named jobs configured: ${config.jobs.length}`);

  if (isPaperlessEnabled(config)) {
    const retention = config.paperlessDeleteAfterUpload
      ? "local files deleted after successful upload"
      : "local files retained";
    log.info(`Paperless upload: enabled (${config.paperlessUrl}) — ${retention}`);
  } else if (config.paperlessUrl || config.paperlessToken) {
    log.warn(
      "Paperless upload disabled: both PAPERLESS_URL and PAPERLESS_TOKEN (or PAPERLESS_TOKEN_FILE) must be set",
    );
  } else {
    log.info("Paperless upload: disabled (no PAPERLESS_URL/PAPERLESS_TOKEN)");
  }

  if (config.printerCertFingerprint) {
    log.info(
      `Printer cert pinning: enabled (sha256 ${config.printerCertFingerprint.slice(0, 8)}…)`,
    );
  } else {
    log.info(
      "Printer cert pinning: disabled (set PRINTER_PROTOCOL=esci2 + PRINTER_CERT_FINGERPRINT to enable)",
    );
  }

  log.info(
    `Protocol: ${config.printerProtocol}${config.printerProtocol === "auto" ? " (TLS-probe at first scan)" : ""}`,
  );
  if (config.diagnoseProtocol) {
    log.info(
      "Protocol diagnostic mode: ENABLED (DIAGNOSE_PROTOCOL=true) — legacy ESC @ failures will trigger an FS Y probe and abort. Disable for normal scanning.",
    );
  }
  if (config.netscanVersion !== "auto") {
    log.info(
      `NetScanMonitor keepalive version: FORCED v${config.netscanVersion} (NETSCAN_VERSION) — auto normally answers the tags the printer's announcement requests (v3 when it asks for Ver), else selects by announced PID. Unset for normal operation.`,
    );
  }
  log.info(`JPEG quality: ${config.jpegQuality}`);
  const perFormat = describePerFormatSettings(config);
  if (perFormat.length > 0) log.info(`Per-format settings: ${perFormat.join(", ")}`);
}

export async function startPrinterDiscovery(
  config: Config,
  existingTarget?: PrinterTarget,
): Promise<KeepaliveResponder> {
  const target = existingTarget ?? (await createPrinterTarget(config));
  const printerIp = await target.target();
  // Fail-fast reachability check: if the host has no route to the printer at
  // all, say so now rather than at the first announcement. The address it returns is
  // NOT what gets advertised — the keepalive handler computes the local
  // address per announcement, against that announcement's source. On a
  // multi-homed host the two can differ, so the log must not read as "this is
  // the address we advertise".
  const localIp = await getLocalIpForTarget(printerIp);
  log.info(`Route to printer ${printerIp}: via local address ${localIp}`);

  const responder = createKeepaliveResponder({
    keepalive: {
      clientName: config.scanDestName,
      eventPort: 2968,
      destId: config.scanDestId,
      language: config.language,
      // "auto" leaves version undefined so the responder picks per-announcement:
      // it answers the announcement's requested tags (3.0 exactly when `Ver` is
      // requested), and an announcement with no tag list, or a V3_KEEPALIVE_PRODUCTS one
      // whose list lacks `Ver`, falls back to the PID (3.0 for the FF-680W and
      // DS-575W, 2.0 otherwise).
      // An explicit NETSCAN_VERSION pins every burst to that wire format —
      // compatibility-triage aid.
      version: config.netscanVersion === "auto" ? undefined : config.netscanVersion,
    },
    printerIp,
    target,
    printerPort: 2968,
    multicastAddress: "239.255.255.253",
    multicastPort: 2968,
    burstCount: 3,
    burstIntervalMs: 500,
  });
  await responder.start();
  return responder;
}

export function installCrashHandlers(): void {
  process.on("uncaughtException", (err) => {
    log.error("Uncaught exception — exiting", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("Unhandled rejection (not exiting)", reason);
  });
}

export function buildPaperlessOptions(config: Config): PaperlessUploadOptions | undefined {
  if (!isPaperlessEnabled(config)) return undefined;
  return {
    url: config.paperlessUrl,
    token: config.paperlessToken,
    deleteAfterUpload: config.paperlessDeleteAfterUpload,
  };
}

// Job control follows the request: a NetScanMonitor v3 JobList is answered
// after a JOBW dummy-job write on port 1865, and a v3 PushScan with no panel
// selection (no PushScanIDIn) after a JOBR read. v1 and v2 requests use no job
// control, except from the printers whose job control is confirmed, which
// keep it whatever version header they send.
type JobControlStep = "JOBW" | "JOBR";

/** A v3 request, or one from a printer whose job control is confirmed. */
function usesV3Flow(info: PushScanInfo): boolean {
  return isV3Request(info.protocolVersion) || hasConfirmedJobControl(info.productName);
}

function jobControlFor(kind: PushScanRequestKind, info: PushScanInfo): JobControlStep | null {
  if (!usesV3Flow(info)) return null;
  if (kind === "jobList") return "JOBW";
  if (kind === "pushScan" && info.pushScanId === null) return "JOBR";
  return null;
}

// Printers whose job-control exchange is confirmed on the wire: the FF-680W,
// its DS-575W sibling (issue #128), and the ES-C320W (issue #212). For them a
// job-control failure is answered with the protocol ERROR. For a v3 request
// from any other printer, job control is inferred from the request, so a
// failure there warns and the scan carries on. V3_KEEPALIVE_PRODUCTS in
// keepalive.ts is a separate axis (see printer-ids.ts): the ES-C320W isn't in
// it, its announcement asks for Ver and so gets v3 anyway.
const CONFIRMED_JOB_CONTROL_PRODUCTS = new Set([PID_FF680W, PID_DS575W, PID_ESC320W]);

function hasConfirmedJobControl(productName: string | null): boolean {
  return productName !== null && CONFIRMED_JOB_CONTROL_PRODUCTS.has(productName);
}

/**
 * How long the daemon's shutdown drain waits, after answering a JobList, for
 * the PushScan that follows it on a fresh connection (issue #207). The FF-680W
 * captures put that follow-up ~0.7 s after our JobList response; if the user
 * cancels on the panel it never comes, so the wait is bounded rather than open.
 */
export const JOB_LIST_HANDOFF_MS = 5000;

/**
 * TLS probe timeout ahead of a job-control step. The printer is waiting on
 * the answer, and a TLS port completes its handshake in tens of milliseconds,
 * so this is far shorter than the scan dispatch's probe. A printer that is
 * slower than this is caught by the re-probe after a missed welcome.
 */
const JOB_CONTROL_TLS_PROBE_MS = 1000;
const JOB_CONTROL_TLS_REPROBE_MS = 3000;
/**
 * Pause before the one retry of a TLS job-control step that could not start.
 * A guess: no capture shows how quickly a printer frees a dropped session.
 */
const JOB_CONTROL_TLS_RETRY_DELAY_MS = 300;

/**
 * Options for the push-scan server on TCP 2968.
 *
 * `admission` is required, and `target` therefore takes an explicit
 * `undefined` rather than being optional: an omitted admission used to admit
 * every panel trigger silently, which is how one-shot shipped without one
 * (issue #198) past both the compiler and the suite. Callers with genuinely
 * nothing to refuse pass an explicit never-busy stub so the intent is visible
 * at the call site.
 */
export function buildPushScanServerOptions(
  config: Config,
  target: PrinterTarget | undefined,
  admission: Pick<ScanAdmission, "isBusy" | "reserve"> &
    Partial<Pick<ScanAdmission, "expectFollowUp">>,
): PushScanServerOptions {
  // Unrecognised products whose job control has already been announced.
  const inferredJobControl = new Set<string | null>();
  // ...and those whose job control has been announced as skipped (TLS port).
  const skippedJobControl = new Set<string | null>();
  const namedJobs = config.jobs;
  // Job lists can be requested while another JobList is in progress. Each
  // attempt owns its own state; an older attempt cannot mark a more recent
  // unsuccessful list as committed. A fresh server starts with no entries.
  const jobLists = new Map<string, { committed: boolean }>();
  return {
    validatePeer: target ? (peer) => target.accepts(peer) : undefined,
    beforeResponse: async ({ kind, info, peerAddress, onAbandon }) => {
      // Shared admission with the POST /scan webhook (issue #137): the printer
      // serves one scan at a time. A panel trigger while a scan runs is refused
      // here, before any job-control round-trip and before the OK response —
      // refusing in the onPushScan callback would be too late, the printer
      // would already be waiting for a session that never opens.
      //
      // Admitting also *reserves* the slot from this moment. The trigger only
      // becomes a tracked scan once the OK has been flushed and the callback
      // runs; for a v3 request that gap holds the JOBR step below (a TLS
      // probe, the exchange with its 3 s read timeouts, and at most one
      // retry), and on every model it holds the response write. Without the reservation a webhook arriving in
      // that gap would be admitted and two scans would start. The release
      // hook goes to pushscan.ts at once via onAbandon, so the server drops
      // the reservation if this trigger ends without the callback firing —
      // including a job-control failure below, where it waits for the ERROR
      // response to flush first (releasing here would let one-shot exit
      // mid-response, issue #202). The callback itself converts the hold into
      // a tracked scan via admission.commit(). JobList is destination
      // selection, not a scan, so it is never gated and never reserves.
      if (kind === "pushScan") {
        if (admission.isBusy()) throw new PushScanRefusedError("another scan is in flight");
        onAbandon(admission.reserve());
      }

      const targetIp = peerAddress || config.printerIp;
      if (!targetIp) throw new Error("Push-scan peer address is required");
      const step = jobControlFor(kind, info);
      if (step === null) return;

      let listState: { committed: boolean } | undefined;
      if (namedJobs) {
        if (step === "JOBW") {
          listState = { committed: false };
          jobLists.set(targetIp, listState);
        } else {
          if (!findNamedJob(namedJobs, info.jobNumber)) {
            throw new PushScanRefusedError("missing or unknown JobNumberIn for named jobs");
          }
          if (!jobLists.get(targetIp)?.committed) {
            throw new PushScanRefusedError("named job list has not been successfully committed");
          }
        }
      }

      const printer = info.productName ?? "Printer with no ProductNameIn";
      const confirmed = hasConfirmedJobControl(info.productName);
      if (!namedJobs && !confirmed && !inferredJobControl.has(info.productName)) {
        inferredJobControl.add(info.productName);
        log.info(
          `${printer} sent a v3 ${kind} — job control ` +
            `(JOBW at JobList, JOBR at PushScan) inferred from the request; this printer's ` +
            `job control is unconfirmed, so the scan carries on without it if the step ` +
            `fails (a warning) or the port is TLS (the step is skipped)`,
        );
      }

      try {
        // Job control runs on the transport the scan session will use: a
        // printer that is TLS on 1865 sends its welcome only inside TLS.
        const probe = {
          printerIp: targetIp,
          port: 1865,
          override: config.printerProtocol,
          timeoutMs: JOB_CONTROL_TLS_PROBE_MS,
        };
        const runStep = async (overTls: boolean): Promise<void> => {
          const jobControl: JobControlOptions = { printerIp: targetIp };
          if (overTls) {
            jobControl.tls = {
              servername: String.fromCharCode(config.scanDestId),
              certFingerprint: config.printerCertFingerprint,
            };
          }
          const transport = overTls ? "TLS" : "TCP";
          if (step === "JOBW") {
            if (namedJobs) {
              log.debug(
                `${printer} JobList received — committing ${namedJobs.length} named jobs over ${transport}/1865`,
              );
              await runJobListCommit(
                jobControl,
                namedJobs.map((job) => job.name),
              );
            } else {
              log.debug(
                `${printer} JobList received — committing dummy job over ${transport}/1865`,
              );
              await runJobListCommit(jobControl);
            }
          } else {
            log.debug(
              `${printer} PushScan (JobNumberIn=${info.jobNumber}) received — ` +
                `reading selected job over ${transport}/1865`,
            );
            await runJobNumberCommit(jobControl);
          }
        };

        // A TLS step that fails before anything is written is safe to try
        // again. Under auto it may have landed straight behind a probe's
        // dropped connection, before the printer had let go of it.
        const runTlsStep = async (): Promise<void> => {
          try {
            await runStep(true);
          } catch (err) {
            if ((err as { beforeExchange?: unknown } | null)?.beforeExchange !== true) throw err;
            log.info(`${printer} ${step} could not start over TLS — retrying once`, err);
            await delay(JOB_CONTROL_TLS_RETRY_DELAY_MS);
            await runStep(true);
          }
        };

        const overTls = await detectTls(probe);
        if (overTls && !confirmed) {
          if (namedJobs) {
            throw new PushScanRefusedError(
              "named jobs require job control confirmed on this TLS model",
            );
          }
          // Job control over TLS is seen on the wire for the FF-680W (issue
          // #260) and the ES-C320W (issue #212); the DS-575W, the FF-680W's
          // sibling, is taken to match. For a printer whose job control is
          // merely inferred, the plain attempt never got a welcome from a TLS
          // port, so the scan has always carried on without it; keep that,
          // without sending an untested write to it.
          const skipped = `${printer} ${step} skipped — port 1865 is TLS and job control is inferred`;
          if (skippedJobControl.has(info.productName)) {
            log.debug(skipped);
          } else {
            skippedJobControl.add(info.productName);
            log.info(skipped);
          }
        } else if (overTls) {
          await runTlsStep();
        } else {
          try {
            await runStep(false);
          } catch (err) {
            // A plain connection that got no welcome is what a TLS port
            // looks like. If the probe missed it (a dropped handshake, or
            // the short timeout), ask again with the full timeout.
            const worthRetrying =
              confirmed &&
              (err as { noWelcome?: unknown } | null)?.noWelcome === true &&
              config.printerProtocol === "auto";
            if (
              !worthRetrying ||
              !(await detectTls({ ...probe, timeoutMs: JOB_CONTROL_TLS_REPROBE_MS, fresh: true }))
            ) {
              throw err;
            }
            log.info(`${printer} sent no welcome over plain TCP — retrying ${step} over TLS`);
            await runTlsStep();
          }
        }
      } catch (err) {
        if (confirmed || namedJobs) throw err;
        log.warn(
          `${printer} ${step} job-control step failed — carrying on with the scan ` +
            `(job control is inferred for this printer)`,
          err,
        );
      }

      if (step === "JOBW") {
        if (listState) listState.committed = true;
        // The PushScan that follows is the real trigger. The daemon's drain
        // must stay up for it (one-shot's coordinator already does), and
        // admission must not refuse it — hence a hand-off, not a reserved slot.
        admission.expectFollowUp?.(JOB_LIST_HANDOFF_MS);
      }
    },
  };
}

/**
 * Counts `beforeResponse` hooks in flight, for one-shot's shutdown coordinator
 * (issue #202). A trigger holds the admission slot only from the moment its
 * `pushScan` hook reserves it, but with v3 requests the printer first
 * sends a JobList whose JOBW step on port 1865 reserves nothing —
 * a signal there would otherwise look like "nothing pending" and exit inside a
 * job-control transaction that holds the printer's lock. The count is the
 * hook's own lifetime; the response write that follows it is local and brief.
 *
 * The daemon has no coordinator: its shutdown drains the inflight tracker.
 * Given `inflight`, each hook's lifetime is registered there too, so that
 * drain waits out the same JobList window (issue #207); the admission check
 * does not read the tracker, so this never refuses the trigger it belongs to.
 * A hook's rejection — a refused trigger, a job-control failure — still reaches
 * the server; only the tracker's copy is settled quietly, or every refusal
 * would log as a failed scan.
 */
export function trackPendingHooks(
  options: PushScanServerOptions,
  inflight?: Pick<InflightTracker, "track">,
): {
  options: PushScanServerOptions;
  pending: () => number;
} {
  const inner = options.beforeResponse;
  if (!inner) return { options, pending: () => 0 };
  let pending = 0;
  return {
    pending: () => pending,
    options: {
      ...options,
      beforeResponse: async (ctx) => {
        pending++;
        const run = (async () => inner(ctx))();
        if (inflight) {
          void inflight.track(
            run.then(
              () => undefined,
              () => undefined,
            ),
          );
        }
        try {
          return await run;
        } finally {
          pending--;
        }
      },
    },
  };
}

/**
 * A promise that settles when `end` is called. The daemon passes `end` to a
 * scan's dispatch as onSessionEnd and the promise to admission, which frees
 * the scan slot on it (issue #155).
 */
function sessionEndSignal(): { ended: Promise<void>; end: () => void } {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { ended, end };
}

export interface DaemonPushScanDeps {
  config: Config;
  /** Holds the reservation taken for this trigger at `beforeResponse`. */
  admission: Pick<ScanAdmission, "commit" | "release">;
  /** Injectable for tests; defaults to {@link dispatchScanSession}. */
  dispatch?: (args: DispatchArgs) => Promise<void>;
}

/**
 * The daemon's onPushScan callback (index.ts). Every admitted panel trigger
 * arrives holding a reservation, so both arms have to dispose of it: the scan
 * converts it into a tracked promise via commit(), and a trigger that resolves
 * to no scan drops it via release(). Leaking it would wedge the shared gate
 * (issue #137) for the life of the process.
 */
export function buildDaemonPushScanCallback(deps: DaemonPushScanDeps): PushScanCallback {
  const { config, admission } = deps;
  const dispatch = deps.dispatch ?? dispatchScanSession;

  return (info, peerAddress) => {
    const scan = resolveScanDispatch(info, config);
    if (scan === null) {
      log.warn(`Ignoring push-scan: action=${info.action}, previewAction=${config.previewAction}`);
      admission.release(); // admitted at beforeResponse, but nothing will scan
      return;
    }
    log.info(
      `PushScan received (duplex=${scan.duplex}, action=${scan.action}) — starting scan session`,
    );
    setLastScanTime(new Date().toISOString());

    const session = sessionEndSignal();
    const scanPromise = dispatch({
      config,
      ...scan,
      paperless: buildPaperlessOptions(config),
      productName: info.productName,
      printerIp: peerAddress,
      onSessionEnd: session.end,
    });
    // Converts the reservation taken at beforeResponse into a tracked scan,
    // which keeps the slot until its scan session ends.
    admission.commit(scanPromise, session.ended);
  };
}

export interface OneShotPushScanDeps {
  config: Config;
  /** Holds the reservation taken for this trigger at `beforeResponse`. */
  admission: Pick<SingleScanAdmission, "commit" | "release">;
  /** Resolved exactly once, with the first accepted trigger's scan promise. */
  onScanStarted: (started: { scan: Promise<void> }) => void;
  /** Injectable for tests; defaults to {@link dispatchScanSession}. */
  dispatch?: (args: DispatchArgs) => Promise<void>;
}

/**
 * One-shot's onPushScan callback (one-shot.ts). Same reject arm as the daemon,
 * but the accepted arm fires once for the life of the process: commit() here
 * is permanent (the slot never reopens) and `onScanStarted` is a promise
 * resolver, so a second trigger that reached the callback anyway — the panel
 * trigger that raced `beforeResponse` — has to be dropped before either.
 */
export function buildOneShotPushScanCallback(deps: OneShotPushScanDeps): PushScanCallback {
  const { config, admission, onScanStarted } = deps;
  const dispatch = deps.dispatch ?? dispatchScanSession;
  let started = false;

  return (info, peerAddress) => {
    const scan = resolveScanDispatch(info, config);
    if (scan === null) {
      log.warn(`Ignoring push-scan: action=${info.action}, previewAction=${config.previewAction}`);
      admission.release(); // admitted at beforeResponse, but nothing will scan
      return;
    }
    if (started) {
      log.warn("Additional push-scan received — ignoring (one-shot already in progress)");
      return;
    }
    started = true;
    admission.commit();
    log.info(
      `PushScan received (duplex=${scan.duplex}, action=${scan.action}) — starting scan session`,
    );

    onScanStarted({
      scan: dispatch({
        config,
        ...scan,
        paperless: buildPaperlessOptions(config),
        productName: info.productName,
        printerIp: peerAddress,
      }),
    });
  };
}

export interface ScanWebhookDeps {
  config: Config;
  target: Pick<PrinterTarget, "target">;
  /** Shared with the panel path so admission is mutual (see scan-admission.ts). */
  admission: Pick<ScanAdmission, "isBusy" | "track">;
  /** Injectable for tests; defaults to {@link dispatchScanSession}. */
  dispatch?: (args: DispatchArgs) => Promise<void>;
}

/**
 * Wires the POST /scan webhook (issue #137) to the scan pipeline. Returns
 * undefined when SCAN_TRIGGER_TOKEN is unset, which leaves the health server
 * as a pure read-only probe. The scan runs exactly as `scan:now` does: no
 * panel, so format/sides come from the request (defaulting to SCAN_FORMAT /
 * SCAN_SIDES), postProcess/colorMode may override the configured settings for
 * this scan only, no PID hint, printer address from the resolved target.
 */
export function buildScanTriggerOptions(deps: ScanWebhookDeps): ScanTriggerOptions | undefined {
  const { config, target, admission } = deps;
  if (!config.scanTriggerToken) return undefined;
  const dispatch = deps.dispatch ?? dispatchScanSession;

  return {
    token: config.scanTriggerToken,
    defaults: {
      scanFormat: config.scanFormat,
      scanSides: config.scanSides,
      // What a request that names no postProcess / colorMode gets: the
      // per-format setting for its format, else the global one — the same
      // answer a panel scan of that format would get.
      settingsFor: (format) => effectiveScanSettings(config, format),
    },
    isBusy: () => admission.isBusy(),
    onScan: (request, peerAddress) => {
      log.info(
        `Webhook scan accepted from ${peerAddress} (format=${request.format}, ` +
          `sides=${request.sides}, postProcess=${request.postProcess}, colorMode=${request.colorMode})`,
      );
      setLastScanTime(new Date().toISOString());
      // The busy check in health.ts and this track() share one synchronous
      // turn, so two simultaneous POSTs cannot both be admitted. target() is
      // awaited *inside* the tracked promise for exactly that reason: the
      // slot is taken before anything yields. No reservation is needed on
      // this side — unlike a panel trigger, the webhook has no response
      // round-trip between admission and tracking.
      const session = sessionEndSignal();
      const scan = (async () => {
        const printerIp = await target.target();
        await dispatch({
          config,
          // For this scan only; they outrank the per-format and global settings.
          overrides: { postProcess: request.postProcess, scanColorMode: request.colorMode },
          duplex: request.sides === "duplex",
          action: request.format,
          paperless: buildPaperlessOptions(config),
          productName: null,
          printerIp,
          onSessionEnd: session.end,
        });
      })();
      admission.track(scan, session.ended);
    },
  };
}

export function resolveScanDispatch(
  info: PushScanInfo,
  config: Config,
): {
  duplex: boolean;
  action: "jpg" | "pdf";
  overrides?: Partial<ScanSettings>;
  outputDir?: string;
} | null {
  const effective = resolveEffectiveAction(info.action, config.previewAction);
  if (effective !== null) {
    return { duplex: info.duplex, action: effective };
  }

  // A v3 trigger may carry no panel selection (button-only scanners send a
  // bare JobNumberIn), and then its sides and format come from config. A v2
  // trigger without one stays refused, unless its printer's job control is
  // confirmed (usesV3Flow).
  if (usesV3Flow(info) && info.pushScanId === null) {
    if (config.jobs) {
      const job = findNamedJob(config.jobs, info.jobNumber);
      if (!job) return null;
      log.info(`Selected named job: ${job.name}`);
      return {
        duplex: (job.sides ?? config.scanSides) === "duplex",
        action: job.format ?? config.scanFormat,
        overrides: {
          scanResolution: job.resolution,
          scanColorMode: job.colorMode,
          postProcess: job.postProcess,
        },
        outputDir: resolveJobOutputDir(config.outputDir, job.outputDir),
      };
    }
    const duplex = config.scanSides === "duplex";
    const job = info.jobNumber === null ? "" : ` (JobNumberIn=${info.jobNumber})`;
    log.info(
      `${info.productName ?? "Printer with no ProductNameIn"} v3 trigger${job} with no PushScanIDIn — ` +
        `using SCAN_SIDES=${config.scanSides}, SCAN_FORMAT=${config.scanFormat}`,
    );
    return { duplex, action: config.scanFormat };
  }

  return null;
}

export interface DispatchArgs {
  config: Config;
  duplex: boolean;
  action: "jpg" | "pdf";
  /**
   * Settings for this scan only (a named job or the POST /scan query). They outrank the
   * per-format and global settings; see effectiveScanSettings.
   */
  overrides?: Partial<ScanSettings>;
  /** Optional output folder for a named job. */
  outputDir?: string;
  paperless: PaperlessUploadOptions | undefined;
  productName: string | null;
  printerIp?: string;
  /**
   * Fired once the printer is done with the scan session, before the output
   * and upload; see RunScanSessionOpts. A refused connection fires it too, but
   * a scan that fails before the engine runs (the variant probe, an unwritable
   * temp dir) does not, so a caller freeing the scan slot on it must also free
   * it when the promise settles.
   */
  onSessionEnd?: () => void;
}

export async function dispatchScanSession(args: DispatchArgs): Promise<void> {
  // The validated push-scan peer (daemon / one-shot) or the resolved target
  // (scan:now); fixed-IP mode falls back to config. Resolve once so the routing
  // IP can't diverge between detectVariant and the scanner it dispatches to.
  const printerIp = args.printerIp ?? args.config.printerIp;
  if (!printerIp) throw new Error("No printer address: pass a peer or set PRINTER_IP");
  // Resolved once, by output format, for every trigger path: panel, Preview
  // override, webhook and the SCAN_FORMAT fallback all arrive here.
  const settings = effectiveScanSettings(args.config, args.action, args.overrides);
  const outputDir = args.outputDir ?? args.config.outputDir;
  log.info(
    `Scan settings (${args.action}): resolution=${settings.scanResolution ?? "model default"}, ` +
      `colorMode=${settings.scanColorMode}, jpegQuality=${settings.jpegQuality}, ` +
      `postProcess=${settings.postProcess}`,
  );
  const variant: Variant = await detectVariant({
    printerIp,
    port: 1865,
    override: args.config.printerProtocol,
    timeoutMs: 3000,
    // PID hint: lets the probe correct the welcome-discriminator verdict for
    // ESC/I-2 models whose welcome is byte-identical to the legacy one
    // (currently the ET-7700). Null for scan:now, which has no panel to ask.
    productName: args.productName,
  });
  // Zod rejects ESCI_FORCE_SOURCE only alongside an explicit esci2/esci2-plain
  // override; under auto it validates and then does nothing on a non-legacy
  // route. Say so, instead of failing loudly in one mode and silently in the
  // other.
  if (variant !== "esci" && args.config.esciForceSource) {
    log.warn(
      `ESCI_FORCE_SOURCE is set but this session resolved to ${variant} — ` +
        `the flag only affects the legacy ESC/I path and is ignored.`,
    );
  }
  if (variant === "esci2") {
    return runEsci2Scan({
      printerIp,
      port: 1865,
      destId: args.config.scanDestId,
      outputDir,
      tempDir: args.config.tempDir,
      duplex: args.duplex,
      action: args.action,
      postProcess: settings.postProcess,
      jpegQuality: settings.jpegQuality,
      whitePoint: args.config.printerWhitePoint,
      resolution: settings.scanResolution,
      colorMode: settings.scanColorMode,
      timeoutMs: args.config.esci2TimeoutMs,
      paperless: args.paperless,
      printerCertFingerprint: args.config.printerCertFingerprint,
      onSessionEnd: args.onSessionEnd,
    });
  }
  if (variant === "esci2-plain") {
    // Same ScanSession shape as the TLS path; the shell sets
    // `transport = "plain"` on `initialCtx` itself, so the dispatcher
    // only chooses which entry point to call. Cert fingerprint is
    // ignored on this path (no TLS layer); config-time Zod validation
    // rejects the combo at startup.
    return runEsci2ScanOverPlain({
      printerIp,
      port: 1865,
      destId: args.config.scanDestId,
      outputDir,
      tempDir: args.config.tempDir,
      duplex: args.duplex,
      action: args.action,
      postProcess: settings.postProcess,
      jpegQuality: settings.jpegQuality,
      whitePoint: args.config.printerWhitePoint,
      resolution: settings.scanResolution,
      colorMode: settings.scanColorMode,
      timeoutMs: args.config.esci2TimeoutMs,
      paperless: args.paperless,
      onSessionEnd: args.onSessionEnd,
    });
  }
  // Legacy. Source is autodetected from the FS F status byte (see esci/scanner.ts
  // STATUS_2). ESCI_FORCE_SOURCE overrides the autodetection for users hitting
  // edge cases the autodetect doesn't cover (yet).
  const entry = resolveLegacyEntry(args.productName);
  // The legacy ESC/I wire has no colour-mode axis at all, so greyscale is
  // entirely a post-processing concern (wireGrayscaleSupported: false).
  // Gate the announcement on the resolved value itself — not a re-derived
  // condition — so the log can never drift from the behaviour it describes.
  const grayscaleConversion = resolveGrayscaleConversion(settings.scanColorMode, false);
  if (grayscaleConversion === "force") {
    log.info(
      "Greyscale requested: the legacy ESC/I wire has no greyscale request — " +
        "scanning in colour and converting to greyscale host-side.",
    );
  }
  return runEsciScan({
    printerIp,
    port: 1865,
    outputDir,
    tempDir: args.config.tempDir,
    entry,
    duplex: args.duplex,
    forcedSource: args.config.esciForceSource ?? null,
    format: args.action,
    jpegQuality: settings.jpegQuality,
    resolution: settings.scanResolution,
    whitePoint: args.config.printerWhitePoint,
    postProcess: settings.postProcess,
    grayscaleConversion,
    paperless: args.paperless,
    diagnoseProtocol: args.config.diagnoseProtocol,
    onSessionEnd: args.onSessionEnd,
  });
}
