import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isValidJobName, MAX_JOBS, MAX_JOB_NAME_CODE_UNITS } from "./job-names.js";
import { z } from "zod";

export const DEFAULT_JPEG_QUALITY = 90;

/**
 * Largest channel spread accepted for PRINTER_WHITE_POINT. Scanner casts
 * measured so far span 6-28; cream stock reads about 74. A coarse sanity check
 * only — subtly tinted stock passes it. See the refinement in the schema.
 */
export const MAX_DEVICE_CAST = 48;

// SCAN_COLOR_MODE selects colour vs greyscale. "grayscale" guarantees
// greyscale output on every model: greyscale-capable dialects (currently the
// DS-575W) request it on the wire (1/3 the wire data); everything else scans
// in colour and converts every page host-side at finalize. "auto" always
// scans in colour and decides per page in post-processing (any model): pages
// with no colour content are saved as greyscale, the rest stay colour.
export const DEFAULT_SCAN_COLOR_MODE = "color" as const;

// Accepted values for POST_PROCESS and SCAN_COLOR_MODE, shared with the
// POST /scan query parser (scan-trigger.ts) so the env var and the webhook
// parameter can never disagree about what is valid.
export const POST_PROCESS_VALUES = ["none", "document"] as const;
export const SCAN_COLOR_MODE_VALUES = ["color", "grayscale", "auto"] as const;

/** How the finalize-time greyscale pass runs: not at all, per-page chroma verdict, or every page. */
export type GrayscaleConversion = "off" | "auto" | "force";

/**
 * The wire half of SCAN_COLOR_MODE: what colour mode the scan session
 * requests from the printer. "auto" is a host-side concept and must never
 * reach a PARA composer — it always scans colour. An explicit "grayscale"
 * request is still subject to the dialect's capability (composePara only
 * honours it when the dialect carries a monoGammaClass).
 */
export function resolveWireColorMode(
  mode: "color" | "grayscale" | "auto" | undefined,
): "color" | "grayscale" {
  return mode === "grayscale" ? "grayscale" : "color";
}

/**
 * The host half of SCAN_COLOR_MODE: how the finalize-time greyscale pass
 * runs. `wireGrayscaleSupported` says whether the dialect honoured a
 * greyscale wire request (ESC/I-2: entry has a monoGammaClass; legacy ESC/I:
 * never) — when it did, pages arrive greyscale already and converting again
 * would be waste; when it didn't, an explicit "grayscale" setting falls back
 * to converting every page host-side.
 */
export function resolveGrayscaleConversion(
  mode: "color" | "grayscale" | "auto" | undefined,
  wireGrayscaleSupported: boolean,
): GrayscaleConversion {
  if (mode === "auto") return "auto";
  if (mode === "grayscale" && !wireGrayscaleSupported) return "force";
  return "off";
}

// IPv4 dotted-quad — each octet bounded to 0-255 with no leading zeros on
// multi-digit values. Leading zeros are rejected at this layer because
// Node's `dgram.connect()` does NOT treat strings like `001.002.003.004`
// as IPv4 literals — it silently picks `0.0.0.0` as the local interface,
// and `getLocalIpForTarget()` returns `0.0.0.0` rather than failing
// loudly. Catching them here surfaces a clear "must be a valid IPv4
// address" error at startup instead of a confusing late binding failure.
const ipv4Regex =
  /^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;

// RFC 1123 hostname: dot-joined labels of 1-63 chars from [A-Za-z0-9-], each
// neither starting nor ending with a hyphen. The label regex encodes the
// length and hyphen-edge rules in one pass (first/last char alphanumeric,
// {0,61} caps the middle so the whole label stays <=63).
const hostnameLabelRegex = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

// A hostname whose every dotted segment is numeric is an IPv4 literal, not a
// name: dns.lookup numeric-parses it, and leading-zero octets (192.168.01.1)
// silently rebind to a different address. Reject here and point at PRINTER_IP.
function isAllNumericDotted(host: string): boolean {
  return host.split(".").every((label) => /^\d+$/.test(label));
}

// Validate label-by-label rather than with one regex: the 253-char total cap
// and per-label rules don't fit a single portable pattern. One optional
// trailing dot (the FQDN form, printer.home.lan.) is stripped before checking.
function isValidHostname(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (name.length === 0 || name.length > 253) return false;
  return name.split(".").every((label) => hostnameLabelRegex.test(label));
}

// One rule per scan setting, shared by the global variable and its
// per-format variants (SCAN_RESOLUTION / SCAN_RESOLUTION_PDF / _JPG), so the
// three can never disagree about what is valid.
// Each takes the env-var name so a bad value is reported against the variable
// the user set, not the config field it lands in.
const jpegQualityRule = (envName: string) =>
  z.coerce
    .number(`${envName} must be a whole number 1-100`)
    .int(`${envName} must be a whole number 1-100`)
    .min(1, `${envName} must be 1-100`)
    .max(100, `${envName} must be 1-100`);
const postProcessRule = (envName: string) =>
  z.enum(POST_PROCESS_VALUES, `${envName} must be one of ${POST_PROCESS_VALUES.join(", ")}`);
const scanColorModeRule = (envName: string) =>
  z.enum(SCAN_COLOR_MODE_VALUES, `${envName} must be one of ${SCAN_COLOR_MODE_VALUES.join(", ")}`);
// Universal target DPI. Sanity-bounded only — the real validity check is
// per-printer at session time (CAPA-advertised lists on ESC/I-2; fixed
// rasters on legacy).
const scanResolutionRule = (envName: string, coerce = true) =>
  (coerce
    ? z.coerce.number(`${envName} must be a whole number 50-1200`)
    : z.number(`${envName} must be a whole number 50-1200`)
  )
    .int(`${envName} must be a whole number 50-1200`)
    .min(50, `${envName} must be 50-1200`)
    .max(1200, `${envName} must be 50-1200`);

/** The output formats a scan can produce; also the per-format settings' keys. */
export const SCAN_FORMATS = ["pdf", "jpg"] as const;
export type ScanFormat = (typeof SCAN_FORMATS)[number];

const namedJobSchema = z.strictObject({
  name: z
    .string()
    .refine(
      isValidJobName,
      `name must be non-blank and at most ${MAX_JOB_NAME_CODE_UNITS} UTF-16 code units, without control or invalid characters`,
    ),
  format: z.enum(SCAN_FORMATS).optional(),
  sides: z.enum(["simplex", "duplex"]).optional(),
  // TOML is typed: a string or boolean is not a resolution, even if an
  // equivalent environment variable could be coerced to a number.
  resolution: scanResolutionRule("resolution", false).optional(),
  colorMode: scanColorModeRule("colorMode").optional(),
  postProcess: postProcessRule("postProcess").optional(),
  outputDir: z
    .string()
    .refine(
      (dir) => dir.trim().length > 0 && !dir.includes("\0"),
      "outputDir must be a non-blank path without NUL characters",
    )
    .optional(),
});

export type NamedJob = z.infer<typeof namedJobSchema>;

/** Strict hexadecimal, zero-based job selection; never parse a partial value. */
export function findNamedJob(
  jobs: readonly NamedJob[],
  jobNumber: string | null,
): NamedJob | undefined {
  if (jobNumber === null || jobNumber.length === 0 || /[^0-9a-f]/i.test(jobNumber))
    return undefined;
  const index = Number.parseInt(jobNumber, 16);
  return index < jobs.length ? jobs[index] : undefined;
}

const namedJobsSchema = z
  .array(namedJobSchema)
  .min(1)
  .max(MAX_JOBS)
  .superRefine((jobs, ctx) => {
    const names = new Set<string>();
    for (const [index, job] of jobs.entries()) {
      if (names.has(job.name)) {
        ctx.addIssue({ code: "custom", path: [index, "name"], message: "duplicate job name" });
      }
      names.add(job.name);
    }
  });
const jobsFileSchema = z.strictObject({ jobs: namedJobsSchema });

/** Resolve a job's folder under OUTPUT_DIR, unless it is explicitly absolute. */
export function resolveJobOutputDir(outputDir: string, jobDir?: string): string {
  if (jobDir === undefined) return outputDir;
  if (path.isAbsolute(jobDir)) return path.normalize(jobDir);
  const base = path.resolve(outputDir);
  const resolved = path.resolve(base, jobDir);
  const relative = path.relative(base, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("relative outputDir must stay inside OUTPUT_DIR");
  }
  return resolved;
}

/** Load the optional job definitions once; a configured but invalid file is fatal. */
function loadJobsFile(filename: string | undefined): NamedJob[] | undefined {
  if (filename === undefined) return undefined;
  if (filename.trim().length === 0) throw new Error("JOBS_FILE must be a non-blank file path");
  try {
    const parsed = parseToml(
      new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(filename)),
      { unsafeKeyBehaviour: "throw" },
    );
    return jobsFileSchema.parse(parsed).jobs;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`JOBS_FILE (${filename}): ${message}`, { cause: err });
  }
}

// Per-format settings: optional variants of the four scan settings, keyed by
// the scan's output format (issue #261). Every field is optional — an unset
// one inherits the global variable (see effectiveScanSettings).
const perFormatSettingsSchema = (suffix: "PDF" | "JPG") =>
  z
    .object({
      scanResolution: scanResolutionRule(`SCAN_RESOLUTION_${suffix}`).optional(),
      scanColorMode: scanColorModeRule(`SCAN_COLOR_MODE_${suffix}`).optional(),
      jpegQuality: jpegQualityRule(`JPEG_QUALITY_${suffix}`).optional(),
      postProcess: postProcessRule(`POST_PROCESS_${suffix}`).optional(),
    })
    // prefault, not default: the empty input is parsed, so every config gets
    // its own object instead of sharing one default instance.
    .prefault({});

export const configSchema = z
  .object({
    printerIp: z.string().regex(ipv4Regex, "PRINTER_IP must be a valid IPv4 address").optional(),
    printerHostname: z
      .string()
      .trim()
      .min(1, "PRINTER_HOSTNAME must not be empty")
      .refine(
        (host) => !isAllNumericDotted(host.replace(/\.$/, "")),
        "PRINTER_HOSTNAME looks like an IP address — use PRINTER_IP for numeric addresses",
      )
      .refine(isValidHostname, "PRINTER_HOSTNAME must be a valid hostname")
      .optional(),
    scanDestName: z.string().default("Paperless"),
    // scanDestId is a hex byte (e.g. "02"); parsed in loadConfig.
    scanDestId: z.number().int().min(1).max(255).default(0x02),
    outputDir: z.string().default("/output"),
    jobs: namedJobsSchema.optional(),
    healthPort: z.coerce.number().int().min(1).max(65535).default(3000),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    logFormat: z.enum(["text", "json"]).default("text"),
    language: z.string().length(2).default("en"),
    jpegQuality: jpegQualityRule("JPEG_QUALITY").default(DEFAULT_JPEG_QUALITY),
    previewAction: z.enum(["reject", "jpg", "pdf"]).default("reject"),
    postProcess: postProcessRule("POST_PROCESS").default("none"),
    // Panel-less fallbacks — consulted whenever no panel choice reaches us:
    // the FF-680W job-number flow, and every host-triggered scan (scan-now).
    scanFormat: z.enum(["jpg", "pdf"]).default("pdf"),
    scanSides: z.enum(["simplex", "duplex"]).default("duplex"),
    // Shared secret for the POST /scan webhook on the health port. Unset =
    // endpoint off (404). Whitespace-only is a misconfiguration, not "off".
    scanTriggerToken: z.string().trim().min(1, "SCAN_TRIGGER_TOKEN must not be blank").optional(),
    // Unset = each dialect's pinned default.
    scanResolution: scanResolutionRule("SCAN_RESOLUTION").optional(),
    scanColorMode: scanColorModeRule("SCAN_COLOR_MODE").default(DEFAULT_SCAN_COLOR_MODE),
    perFormat: z
      .object({
        pdf: perFormatSettingsSchema("PDF"),
        jpg: perFormatSettingsSchema("JPG"),
      })
      .prefault({}),
    esciForceSource: z.enum(["flatbed", "adf-simplex", "adf-duplex"]).optional(),
    printerProtocol: z.enum(["auto", "esci2", "esci2-plain", "esci"]).default("auto"),
    // Diagnostic-only. When true and the legacy `ESC @` init returns a non-ACK,
    // the legacy scanner sends one extra `FS Y` probe (the ET-4950 ESC/I-2 path's
    // first command) before failing, and logs both replies in detail. Used to
    // help classify unsupported printers that get past welcome+lock but reject
    // `ESC @`. Should remain false in normal operation.
    diagnoseProtocol: z.boolean().default(false),
    // Compatibility-triage aid. `auto` picks the NetScanMonitor keepalive wire
    // format from the announced PID (3.0 for the FF-680W and DS-575W, 2.0 for
    // everything else — see V3_KEEPALIVE_PRODUCTS in keepalive.ts). Forcing
    // `3.0` lets reporters with other unrecognised button-only scanners (DS-series
    // family) test v3 keepalives without a code change; v3 also switches the
    // burst to an ephemeral source port (see keepalive.ts).
    netscanVersion: z.enum(["auto", "2.0", "3.0"]).default("auto"),
    tempDir: z.string().default(""),
    shutdownTimeoutMs: z.coerce.number().int().min(100).default(120000),
    // Rolling per-state no-response timeout for the ESC/I-2 scan session.
    // Wi-Fi printers can spend a long time warming up before the first image
    // bytes arrive (issue #213), so this is a knob rather than a constant.
    // The 60 s default matches the legacy ESC/I graph.
    esci2TimeoutMs: z.coerce.number().int().min(1000).default(60000),
    paperlessUrl: z.string().url("PAPERLESS_URL must be a valid URL").optional(),
    // Checked here because fetch rejects a header holding a line break with an
    // error that quotes the whole value, which the upload path would then log.
    paperlessToken: z
      .string()
      .trim()
      .regex(
        /^[\x20-\x7e]*$/,
        "PAPERLESS_TOKEN (or the contents of PAPERLESS_TOKEN_FILE) must be a single line of printable ASCII characters",
      )
      .optional(),
    paperlessDeleteAfterUpload: z.boolean().default(true),
    printerCertFingerprint: z
      .string()
      .regex(
        /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i,
        "PRINTER_CERT_FINGERPRINT must be 32 colon-separated hex bytes (sha256, e.g. AB:CD:EF:…)",
      )
      .transform((s) => s.toUpperCase())
      .optional(),
    // How this scanner renders plain white paper, measured once per device with
    // `npm run scan:calibrate`. Used only by SCAN_COLOR_MODE=auto, to undo the
    // device's colour cast before judging whether a page carries colour.
    //
    // It has to be told to us rather than measured per page: in one image a
    // scanner's cast and a sheet's own tint are the same signal, so estimating
    // the device white point from the page being classified would divide out genuine
    // paper colour and convert coloured stock to greyscale. Unset means no
    // correction, which is safe but leaves auto colour mode ineffective on a
    // scanner with a pronounced cast (see #159).
    printerWhitePoint: z
      .string()
      .regex(
        /^\d{1,3}:\d{1,3}:\d{1,3}$/,
        "PRINTER_WHITE_POINT must be three colon-separated 0-255 values (R:G:B, e.g. 227:232:255)",
      )
      .transform((s) => s.split(":").map(Number) as [number, number, number])
      .refine(
        (rgb) => rgb.every((v) => v >= 0 && v <= 255),
        "PRINTER_WHITE_POINT channels must each be 0-255",
      )
      .refine(
        (rgb) => Math.max(...rgb) >= 128,
        "PRINTER_WHITE_POINT looks too dark to be paper — measure a blank white sheet with `npm run scan:calibrate`",
      )
      // Catches the blatant end of the likeliest misuse: measuring tinted stock
      // instead of white paper. Cream reads around 247:224:173 — a spread of 74
      // — and would otherwise be accepted, over-correcting every later scan.
      // Real scanner casts are far smaller (6-28 across the models measured so
      // far), so the ceiling separates those without rejecting a plausible
      // device.
      //
      // It is a coarse sanity check and NOT a guarantee the reference sheet was
      // neutral: pastel stock at 220:200:190 has a spread of 30 and passes.
      // That limitation is the same ambiguity the whole design rests on — a
      // single image cannot certify its own device white point — so the check can only
      // reject the obviously wrong, never confirm the right.
      .refine(
        (rgb) => Math.max(...rgb) - Math.min(...rgb) <= MAX_DEVICE_CAST,
        `PRINTER_WHITE_POINT is too strongly tinted to be a scanner's white point (channel spread over ${MAX_DEVICE_CAST}) — measure a plain WHITE sheet, not coloured or cream stock`,
      )
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    for (const [index, job] of (cfg.jobs ?? []).entries()) {
      try {
        resolveJobOutputDir(cfg.outputDir, job.outputDir);
      } catch (err) {
        ctx.addIssue({
          code: "custom",
          path: ["jobs", index, "outputDir"],
          message: `JOBS_FILE: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    if (Boolean(cfg.printerIp) === Boolean(cfg.printerHostname)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Exactly one of PRINTER_IP or PRINTER_HOSTNAME must be set",
        path: ["printerIp"],
      });
    }
    // PRINTER_CERT_FINGERPRINT only makes sense on the TLS path. Reject
    // the combo for both legacy plain-TCP variants (esci, esci2-plain),
    // and for `auto` (where a probe failure could downgrade silently to
    // a non-TLS path and bypass the pin).
    const noTlsProtocol = cfg.printerProtocol === "esci" || cfg.printerProtocol === "esci2-plain";
    if (noTlsProtocol && cfg.printerCertFingerprint) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `PRINTER_CERT_FINGERPRINT is incompatible with PRINTER_PROTOCOL=${cfg.printerProtocol} (no TLS layer to verify).`,
        path: ["printerCertFingerprint"],
      });
    }
    if (cfg.printerProtocol === "auto" && cfg.printerCertFingerprint) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "PRINTER_CERT_FINGERPRINT requires PRINTER_PROTOCOL=esci2 explicitly. Under PRINTER_PROTOCOL=auto, a probe failure can downgrade silently to a non-TLS path (esci2-plain or esci), which would bypass the pin.",
        path: ["printerCertFingerprint"],
      });
    }
    // ESCI_FORCE_SOURCE only applies to the legacy ESC/I scanner —
    // ESC/I-2 (TLS or plain) detects source via the status before PARA
    // (POST_MODE_STAT).
    if (
      (cfg.printerProtocol === "esci2" || cfg.printerProtocol === "esci2-plain") &&
      cfg.esciForceSource
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `ESCI_FORCE_SOURCE has no effect with PRINTER_PROTOCOL=${cfg.printerProtocol}; remove one or the other.`,
        path: ["esciForceSource"],
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

/** The four scan settings that have per-format variants, resolved for one scan. */
export interface ScanSettings {
  /** Target DPI; undefined = the dialect's pinned default. */
  scanResolution: number | undefined;
  scanColorMode: Config["scanColorMode"];
  jpegQuality: number;
  postProcess: Config["postProcess"];
}

/**
 * The settings one scan runs with, given its output format. Each setting is
 * taken from the first place that sets it: a per-scan override (the POST /scan
 * query), then the per-format variable for `format`, then the global variable.
 * This is the only place that order is written down — every trigger path
 * reaches it through dispatchScanSession.
 */
export function effectiveScanSettings(
  config: Pick<
    Config,
    "perFormat" | "scanResolution" | "scanColorMode" | "jpegQuality" | "postProcess"
  >,
  format: ScanFormat,
  overrides: Partial<ScanSettings> = {},
): ScanSettings {
  const variant = config.perFormat[format];
  return {
    scanResolution: overrides.scanResolution ?? variant.scanResolution ?? config.scanResolution,
    scanColorMode: overrides.scanColorMode ?? variant.scanColorMode ?? config.scanColorMode,
    jpegQuality: overrides.jpegQuality ?? variant.jpegQuality ?? config.jpegQuality,
    postProcess: overrides.postProcess ?? variant.postProcess ?? config.postProcess,
  };
}

/** The env-var names of the per-format variables that are set, for the startup banner. */
export function describePerFormatSettings(config: Pick<Config, "perFormat">): string[] {
  const names = {
    scanResolution: "SCAN_RESOLUTION",
    scanColorMode: "SCAN_COLOR_MODE",
    jpegQuality: "JPEG_QUALITY",
    postProcess: "POST_PROCESS",
  } as const;
  const out: string[] = [];
  for (const format of SCAN_FORMATS) {
    const variant = config.perFormat[format];
    for (const key of Object.keys(names) as (keyof typeof names)[]) {
      const value = variant[key];
      if (value !== undefined) out.push(`${names[key]}_${format.toUpperCase()}=${value}`);
    }
  }
  return out;
}

function readPerFormatEnv(suffix: "PDF" | "JPG") {
  return {
    scanResolution: process.env[`SCAN_RESOLUTION_${suffix}`] || undefined,
    scanColorMode: process.env[`SCAN_COLOR_MODE_${suffix}`] || undefined,
    jpegQuality: process.env[`JPEG_QUALITY_${suffix}`] || undefined,
    postProcess: process.env[`POST_PROCESS_${suffix}`] || undefined,
  };
}

export function loadConfig(): Config {
  if (process.env.LEGACY_FORCE_SOURCE !== undefined) {
    throw new Error(
      "LEGACY_FORCE_SOURCE has been renamed to ESCI_FORCE_SOURCE in v0.4.0. " +
        "Please update your env / compose file. The values are unchanged " +
        "(adf-simplex / adf-duplex / flatbed).",
    );
  }

  // Resolve PAPERLESS_TOKEN — PAPERLESS_TOKEN_FILE takes precedence when both
  // are set. A missing / unreadable _TOKEN_FILE is a startup error.
  let paperlessToken: string | undefined;
  if (process.env.PAPERLESS_TOKEN_FILE) {
    try {
      paperlessToken = readFileSync(process.env.PAPERLESS_TOKEN_FILE, "utf8").trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`PAPERLESS_TOKEN_FILE is set but cannot be read: ${msg}`, { cause: err });
    }
  } else if (process.env.PAPERLESS_TOKEN) {
    paperlessToken = process.env.PAPERLESS_TOKEN;
  }

  const raw = {
    printerIp: process.env.PRINTER_IP || undefined,
    printerHostname: process.env.PRINTER_HOSTNAME || undefined,
    scanDestName: process.env.SCAN_DEST_NAME || undefined,
    scanDestId: process.env.SCAN_DEST_ID ? parseInt(process.env.SCAN_DEST_ID, 16) : undefined,
    outputDir: process.env.OUTPUT_DIR || undefined,
    jobs: loadJobsFile(process.env.JOBS_FILE),
    healthPort: process.env.HEALTH_PORT || undefined,
    logLevel: process.env.LOG_LEVEL || undefined,
    logFormat: process.env.LOG_FORMAT || undefined,
    language: process.env.LANGUAGE || undefined,
    jpegQuality: process.env.JPEG_QUALITY || undefined,
    previewAction: process.env.PREVIEW_ACTION || undefined,
    postProcess: process.env.POST_PROCESS || undefined,
    scanFormat: process.env.SCAN_FORMAT || undefined,
    scanSides: process.env.SCAN_SIDES || undefined,
    scanTriggerToken: process.env.SCAN_TRIGGER_TOKEN || undefined,
    scanResolution: process.env.SCAN_RESOLUTION || undefined,
    scanColorMode: process.env.SCAN_COLOR_MODE || undefined,
    perFormat: {
      pdf: readPerFormatEnv("PDF"),
      jpg: readPerFormatEnv("JPG"),
    },
    tempDir: process.env.TEMP_DIR || undefined,
    shutdownTimeoutMs: process.env.SHUTDOWN_TIMEOUT_MS || undefined,
    esci2TimeoutMs: process.env.ESCI2_TIMEOUT_MS || undefined,
    paperlessUrl: process.env.PAPERLESS_URL || undefined,
    paperlessToken,
    // undefined → Zod default (true) applies. Explicit "true" / "false" override it.
    paperlessDeleteAfterUpload:
      process.env.PAPERLESS_DELETE_AFTER_UPLOAD === undefined
        ? undefined
        : process.env.PAPERLESS_DELETE_AFTER_UPLOAD === "true",
    esciForceSource: process.env.ESCI_FORCE_SOURCE || undefined,
    printerCertFingerprint: process.env.PRINTER_CERT_FINGERPRINT || undefined,
    printerWhitePoint: process.env.PRINTER_WHITE_POINT || undefined,
    printerProtocol: process.env.PRINTER_PROTOCOL || undefined,
    diagnoseProtocol:
      process.env.DIAGNOSE_PROTOCOL === undefined
        ? undefined
        : process.env.DIAGNOSE_PROTOCOL === "true",
    netscanVersion: process.env.NETSCAN_VERSION || undefined,
  };

  return configSchema.parse(raw);
}

export function isPaperlessEnabled(
  config: Config,
): config is Config & { paperlessUrl: string; paperlessToken: string } {
  return Boolean(config.paperlessUrl && config.paperlessToken);
}
