import { parseCapaTokens, parseInfoTokens } from "./capabilities.js";
import { listItems } from "./derivation.js";
import { redactSerial } from "./segments.js";

/**
 * Thrown when a session lands on a printer no model override matches and
 * whose replies leave the generic dialect without something it needs (no
 * usable scan area, an unparseable CAPA reply). Carries enough context for
 * the user to file an issue that the maintainer can act on.
 *
 * Lives next to the diagnostic-block renderer it's thrown with.
 */
export class UnsupportedDialectError extends Error {
  constructor(
    public readonly capaFingerprint: string,
    public readonly diagnostic: string,
    /** Why the generic dialect can't run, e.g. "its INFO reply advertises no scan area". */
    public readonly reason: string,
  ) {
    super(
      `Unsupported printer (CAPA fingerprint ${capaFingerprint}): ${reason}. ` +
        `Please file an issue with the diagnostic block below:\n\n${diagnostic}`,
    );
    this.name = "UnsupportedDialectError";
  }
}

/** A key as one log-safe string: unprintable bytes show as "?". */
const printable = (key: string) => key.replace(/[^\x20-\x7e]/g, "?").trimEnd();

/**
 * A segment's name without its value: "#COLLISTC024M008" → "COLLIST",
 * "#ADFOVSNd000d000" → "ADFOVSN". A name ends at LIST or RANG, or before the
 * first number (`d`, `h` or `i`, then digits).
 */
function segmentName(segment: string): string {
  const name = segment.slice(1).match(/^.*?(?:LIST|RANG|(?=[dhi]-?\d)|$)/s)?.[0] ?? "";
  return printable(name);
}

/** An ADF flag in CAPA ("#ADFSKEW"), as opposed to a list ("#ADFRSMSLISTd300d600"). */
const isAdfFlag = (name: string) => name.startsWith("ADF") && !/(?:LIST|RANG)$/.test(name);

/**
 * What the replies advertise, by name only, so a report shows which optional
 * PARA parts the printer lists. The raw bodies are in the debug log.
 */
function advertisedKeys(infoSegments: string[], capaSegments: string[]) {
  const names = capaSegments.map(segmentName);
  return {
    // Only the three-character code: INFO holds the serial number (#S/N),
    // and the block is made for pasting into a public issue.
    info: [...new Set(infoSegments.map((s) => printable(s.slice(1, 4))))].join(", "),
    // One segment can hold several flags ("#ADFDFL1DFL3").
    adfFlags: names
      .filter(isAdfFlag)
      .flatMap((name) => listItems(name.slice(3)))
      .join(" "),
    capa: names.filter((name) => !isAdfFlag(name)).join(", "),
  };
}

/**
 * Renders a copy-pasteable diagnostic block for an unrecognised printer: the
 * generic dialect's report, the UnsupportedDialectError, and the warning on a
 * fingerprint mismatch. Includes everything a maintainer needs to add a new
 * dialect or reproduce locally.
 *
 * Body relocated verbatim from dialect-registry.ts. Pinned tests in
 * diagnostic.test.ts (moved from dialect-registry.test.ts) assert the
 * exact rendering, including the `(absent)` treatment of bare LIST tokens.
 */
export function buildDiagnostic(args: {
  capaBody: Buffer;
  infoBody: Buffer;
  transport: "tls" | "plain";
  fingerprint: string;
}): string {
  // The serial field can hold any byte, a "#" included, which would split it
  // into false segments and show part of it as a key.
  const info = parseInfoTokens(redactSerial(args.infoBody));
  const capa = parseCapaTokens(args.capaBody);
  const transportLabel = args.transport === "tls" ? "TLS" : "plain TCP";
  // Source caps derived from segment presence:
  //   flatbed: any #FB ALGNxx or #FB AREA segment seen in INFO
  //   ADF:     any #ADFxxxx segment seen in INFO (#ADFAREA, #ADFTYPE, etc.)
  //   duplex:  CAPA contains #ADFDPLX
  const hasFlatbed = info.segments.some((s) => s.startsWith("#FB "));
  const hasAdf = info.segments.some((s) => s.startsWith("#ADF"));
  const hasDuplex = capa.adfDuplex;
  const yn = (v: boolean) => (v ? "Y" : "N");
  // Treat empty string as absent: a bare `#XXXLIST` (segment present, value
  // empty) parses to "" rather than null, but for at-a-glance reading the
  // diagnostic should still mark it as (absent). Matters most for CCT, where
  // present-vs-absent drives PARA-variant selection.
  const orAbsent = (s: string | null) => (s && s.length > 0 ? s : "(absent)");
  const keys = advertisedKeys(info.segments, capa.segments);
  return [
    `CAPA fingerprint:  ${args.fingerprint}`,
    `PRD:               ${info.prdName ?? `PID ${info.prdPid ?? "(absent)"}`}`,
    `Firmware:          ${info.firmware ?? "(absent)"}`,
    `Transport:         ${transportLabel}`,
    `Source caps:       flatbed: ${yn(hasFlatbed)}  ADF: ${yn(hasAdf)}  duplex: ${yn(hasDuplex)}`,
    `Scan area (FB):    ${info.fbArea ?? "(absent)"}`,
    `Scan area (ADF):   ${info.adfArea ?? "(absent)"}`,
    `ADF duplex type:   ${orAbsent(info.adfDuplexType)}`,
    `GMM list:          ${orAbsent(capa.gmmList)}`,
    `CMX list:          ${orAbsent(capa.cmxList)}`,
    `QIT list:          ${orAbsent(capa.qitList)}`,
    `FMT list:          ${orAbsent(capa.fmtList)}`,
    `CCT list:          ${orAbsent(capa.cctList)}`,
    `INFO segments:     ${info.segments.length}`,
    `CAPA segments:     ${capa.segments.length}`,
    `INFO keys:         ${orAbsent(keys.info)}`,
    `CAPA ADF flags:    ${orAbsent(keys.adfFlags)}`,
    `CAPA keys:         ${orAbsent(keys.capa)}`,
  ].join("\n");
}
