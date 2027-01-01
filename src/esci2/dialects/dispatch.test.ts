import { describe, it, expect, vi } from "vitest";
import {
  resolveDialect,
  applyEntrySourceOverride,
  makeParaSpec,
  assertSourceSupported,
  withCapabilities,
} from "./dispatch.js";
import { OVERRIDES_BY_FINGERPRINT, type ModelOverride } from "./model-overrides.js";
import { UnsupportedDialectError } from "../diagnostic.js";
import { computeCapaFingerprint } from "../capa-fingerprint.js";
import { parseCapaTokens, parseInfoTokens } from "../capabilities.js";
import { deriveCapabilities } from "../derivation.js";
import { composePara } from "../para-composer.js";
import { parseParaSegments } from "../test-support/para-parse.js";
import { REPLAY_FIXTURES, readInit1Bodies } from "../test-support/capability-bodies.js";
import { recordedDialect, unresolvedFields } from "../test-support/dialects.js";

const ET4950_FP = "2fb08fc1bde6d17291b2ffb702dbc6b7de88899c9215d0e3267e7c51409df3e2";
const ET2750_FP = "de76c9302793fa8fd663c22288dea07f8fcacaee8cd710bf2d49f7075f2b56e7";
const ET2810_FP = "708704b6abb184cede037fcd9893ea81f69651fde28780cde0162dfa33a33f6e";
const FF680W_FP = "5d4dea564bf876ff0714a167b700007bd381de839615ad8dbded0c59c53eaabd";
const UNKNOWN_FP = "0000000000000000000000000000000000000000000000000000000000000000";
const ET4800_FP = "7870a725ab969136d5eb04387bf01d3cc3168aabb3d11cfaca7d59a4169971c2";

const STUB_CAPA = Buffer.from("#GMMLISTUG10UG18#CMXLISTUNITUM08#FMTLISTRAW JPG ", "ascii"); // minimal stub
const UNKNOWN_PID_INFO = Buffer.from("#PRDh010PID 9999        #FB AREAd850i0001170", "ascii");

const ET4950 = readInit1Bodies(
  "tools/frida-capture/captures/2026-04-24T09-05-08-flatbed-1p-jpg.jsonl",
);
const XP7100 = readInit1Bodies("tools/pcap-extract/captures/xp-7100/jpg-flatbed.jsonl");
const FF680W = readInit1Bodies("tools/pcap-extract/captures/ff-680w/adf-simplex-200.jsonl");

/** A CAPA body no model override was recorded with: one extra segment. */
const doctored = (capa: Buffer) => Buffer.concat([capa, Buffer.from("#ZZZZd001", "ascii")]);

/**
 * Runs the lookup with the console captured; returns the result, the
 * warnings, and the info lines.
 */
function lookup(info: Buffer, capa: Buffer, fingerprint = computeCapaFingerprint(capa)) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const resolved = resolveDialect({
      info: parseInfoTokens(info),
      capa: parseCapaTokens(capa),
      fingerprint,
      infoBody: info,
      capaBody: capa,
      transport: "plain",
    });
    return {
      resolved,
      warnings: warn.mock.calls.map((args) => args.join(" ")),
      infos: log.mock.calls.map((args) => args.join(" ")),
    };
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
}

describe("resolveDialect", () => {
  it("resolves by the INFO product ID first", () => {
    const { resolved, warnings } = lookup(ET4950.info, ET4950.capa);
    expect(resolved.dialect).toMatchObject(
      unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(ET4950_FP)!),
    );
    expect(resolved.matchedBy).toBe("pid");
    expect(warnings).toEqual([]);
  });

  it("resolves by the INFO product name when the printer reports a name", () => {
    const { resolved, warnings } = lookup(FF680W.info, FF680W.capa);
    expect(resolved.dialect).toMatchObject(
      unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(FF680W_FP)!),
    );
    expect(resolved.matchedBy).toBe("name");
    expect(warnings).toEqual([]);
  });

  // The ET-3950 and XP-4100 case: a model whose PID isn't recorded resolves
  // through the CAPA fingerprint it shares with a sibling.
  it("falls back to the CAPA fingerprint when the PID isn't recorded", () => {
    // The ET-4950's own INFO reply, under a PID no entry records.
    const text = ET4950.info.toString("latin1");
    expect(text).toContain("PID 11D1");
    const info = Buffer.from(text.replace("PID 11D1", "PID 9999"), "latin1");
    const { resolved, warnings } = lookup(info, ET4950.capa);
    expect(resolved.dialect).toMatchObject(
      unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(ET4950_FP)!),
    );
    expect(resolved.matchedBy).toBe("fingerprint");
    expect(warnings).toEqual([]);
  });

  it("matches the PID case-insensitively", () => {
    const info = Buffer.from("#PRDh010PID 11d1        ", "ascii");
    expect(lookup(info, STUB_CAPA, UNKNOWN_FP).resolved.dialect).toMatchObject(
      unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(ET4950_FP)!),
    );
  });

  describe("a PID or name hit with a CAPA fingerprint the model wasn't recorded with", () => {
    it("warns with the diagnostic and proceeds with the identified model (PID)", () => {
      const capa = doctored(ET4950.capa);
      const fingerprint = computeCapaFingerprint(capa);
      expect(OVERRIDES_BY_FINGERPRINT.has(fingerprint)).toBe(false);
      const { resolved, warnings } = lookup(ET4950.info, capa, fingerprint);
      expect(resolved.dialect).toMatchObject(
        unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(ET4950_FP)!),
      );
      expect(resolved.matchedBy).toBe("pid");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("by its PID 11D1");
      expect(warnings[0]).toContain(`CAPA fingerprint:  ${fingerprint}`);
      expect(warnings[0]).toContain("PRD:               PID 11D1");
    });

    it("warns with the diagnostic and proceeds with the identified model (name)", () => {
      const { resolved, warnings } = lookup(FF680W.info, doctored(FF680W.capa));
      expect(resolved.dialect).toMatchObject(
        unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(FF680W_FP)!),
      );
      expect(resolved.matchedBy).toBe("name");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("by its product name FF-680W");
      expect(warnings[0]).toContain("PRD:               FF-680W");
    });

    it("names the model the fingerprint belongs to, and still follows the PID", () => {
      const { resolved, warnings } = lookup(ET4950.info, XP7100.capa);
      expect(resolved.dialect).toMatchObject(
        unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(ET4950_FP)!),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("it is the XP-7100");
    });
  });

  describe("a printer whose PID, name and fingerprint are all unknown", () => {
    it("gets the generic dialect, with a warning and the diagnostic block at info", () => {
      const { resolved, warnings, infos } = lookup(UNKNOWN_PID_INFO, STUB_CAPA, UNKNOWN_FP);
      expect(resolved.matchedBy).toBe("generic");
      expect(resolved.dialect.displayName).toBe("generic ESC/I-2 dialect (PID 9999)");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        "PID 9999 not recognised — untested, running the generic ESC/I-2 dialect, please report",
      );
      const diagnostic = infos.filter((line) => line.includes("CAPA fingerprint:"));
      expect(diagnostic).toHaveLength(1);
      expect(diagnostic[0]).toContain("[INFO]");
      expect(diagnostic[0]).toContain(`CAPA fingerprint:  ${UNKNOWN_FP}`);
      expect(diagnostic[0]).toContain("PRD:               PID 9999");
      expect(diagnostic[0]).toContain("Transport:         plain TCP");
    });

    it("an unknown product name is named in the warning and the diagnostic", () => {
      const info = Buffer.from("#PRDh007XX-000W\0#ADFAREAd850i0001400", "latin1");
      const { resolved, warnings, infos } = lookup(info, STUB_CAPA, UNKNOWN_FP);
      expect(resolved.matchedBy).toBe("generic");
      expect(warnings[0]).toContain("XX-000W not recognised");
      expect(infos.join("\n")).toContain("PRD:               XX-000W");
    });

    it("fails fast with the diagnostic when INFO advertises no scan area", () => {
      const info = Buffer.from("#PRDh010PID 9999        ", "ascii");
      try {
        lookup(info, STUB_CAPA, UNKNOWN_FP);
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(UnsupportedDialectError);
        const e = err as UnsupportedDialectError;
        expect(e.reason).toBe("its INFO reply advertises no scan area");
        expect(e.capaFingerprint).toBe(UNKNOWN_FP);
        expect(e.diagnostic).toContain("PRD:               PID 9999");
      }
    });

    it("fails fast with the diagnostic when CAPA can't be parsed", () => {
      try {
        lookup(UNKNOWN_PID_INFO, Buffer.from("garbage", "ascii"), UNKNOWN_FP);
        expect.fail("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(UnsupportedDialectError);
        expect((err as UnsupportedDialectError).reason).toBe("its CAPA reply couldn't be parsed");
      }
    });
  });

  // Every replay fixture must resolve by its model identity to the entry its
  // fingerprint names, silently: the identity lookup changes nothing sent.
  // The FF-680W, DS-575W and DS-780N resolve by name, so no trigger has to supply one.
  it.each(REPLAY_FIXTURES)("resolves the $model fixture $path by identity", ({ model, path }) => {
    const { info, capa } = readInit1Bodies(path);
    const { resolved, warnings } = lookup(info, capa);
    expect(resolved.dialect).toMatchObject(
      unresolvedFields(OVERRIDES_BY_FINGERPRINT.get(computeCapaFingerprint(capa))!),
    );
    expect(resolved.matchedBy).toBe(
      ["FF-680W", "DS-575W", "DS-780N"].includes(model) ? "name" : "pid",
    );
    expect(warnings).toEqual([]);
  });
});

describe("applyEntrySourceOverride", () => {
  it("pins ctx.source = 'flatbed' for fixed-flatbed entries", () => {
    const entry = recordedDialect(ET2750_FP); // fixed-flatbed
    const ctx = { source: "adf" as "adf" | "flatbed", duplex: false };
    applyEntrySourceOverride(ctx, entry);
    expect(ctx.source).toBe("flatbed");
  });

  it("pins ctx.source = 'adf' for fixed-adf entries", () => {
    const entry = recordedDialect(FF680W_FP); // fixed-adf
    const ctx = { source: "flatbed" as "adf" | "flatbed", duplex: false };
    applyEntrySourceOverride(ctx, entry);
    expect(ctx.source).toBe("adf");
  });

  it("leaves ctx.source unchanged for a printer with both sources", () => {
    const entry = recordedDialect(ET4950_FP); // flatbed + ADF: read from the status
    const ctx = { source: "adf" as "adf" | "flatbed", duplex: false };
    applyEntrySourceOverride(ctx, entry);
    expect(ctx.source).toBe("adf");
  });
});

describe("makeParaSpec", () => {
  it("projects entry + flatbed onto ParaSpec.fbExtents", () => {
    const entry = recordedDialect(ET4950_FP);
    const spec = makeParaSpec(entry, "flatbed", "jpg");
    expect(spec.source).toBe("flatbed");
    expect(spec.action).toBe("jpg");
    expect(spec.gmm).toBe("UG10");
    expect(spec.fbExtents).toEqual(entry.fbExtents);
    expect(spec.adfExtents).toEqual(entry.adfExtents);
    expect(spec.optionalSegments).toEqual({ qit: true, cct: true });
  });

  it("projects entry + adf-simplex correctly", () => {
    const entry = recordedDialect(ET4950_FP);
    const spec = makeParaSpec(entry, "adf-simplex", "jpg");
    expect(spec.source).toBe("adf-simplex");
  });

  it("projects entry + adf-duplex correctly", () => {
    const entry = recordedDialect(ET4950_FP);
    const spec = makeParaSpec(entry, "adf-duplex", "pdf");
    expect(spec.source).toBe("adf-duplex");
    expect(spec.action).toBe("pdf");
  });

  it("projects FF-680W paraProfile", () => {
    const entry = recordedDialect(FF680W_FP);
    const spec = makeParaSpec(entry, "adf-duplex", "jpg");
    expect(spec.profile).toBe("adf-crp");
  });
});

describe("an override's capability fields follow the printer's own replies", () => {
  // The ET-2950 (PID 11D0) is known only from a diagnostic with no CCT line,
  // so whether it sends #CCT is whatever its live CAPA lists.
  const ET2950_INFO = Buffer.from("#PRDh010PID 11D0        #FB AREAd850i0001170", "ascii");

  it.each([
    ["#QITLISTPREFON  OFF #CCTLISTPREFCOL MONO", { qit: true, cct: true }],
    ["#QITLISTPREFON  OFF ", { qit: true, cct: false }],
    ["#CCTLISTPREFMONO", { qit: false, cct: false }],
  ])("ET-2950 with CAPA lists %j sends %o", (lists, segments) => {
    const { resolved } = lookup(ET2950_INFO, Buffer.from(lists + "#GMMLISTUG10", "ascii"));
    expect(resolved.matchedBy).toBe("pid");
    expect(resolved.dialect.displayName).toMatch(/ET-2950/);
    expect(resolved.dialect.optionalSegments).toEqual(segments);
    expect(resolved.dialect.paraProfile).toBe("standard");
  });

  it("a known crop-mode scanner whose CAPA drops #ADFCRP gets the standard profile", () => {
    const text = FF680W.capa.toString("latin1");
    expect(text).toContain("#ADFCRP");
    const capa = Buffer.from(text.replace(/#ADFCRP[^#]*/, ""), "latin1");
    const { resolved, warnings } = lookup(FF680W.info, capa);
    expect(resolved.matchedBy).toBe("name");
    expect(resolved.dialect.paraProfile).toBe("standard");
    // Its window (1700 x 7200 at 200 DPI, 8.5 x 36 in) keeps its physical
    // size at the standard profile's 300 DPI reference...
    const rescaled = withCapabilities(
      OVERRIDES_BY_FINGERPRINT.get(FF680W_FP)!,
      parseInfoTokens(FF680W.info),
      deriveCapabilities(parseInfoTokens(FF680W.info), parseCapaTokens(capa)),
    );
    expect(rescaled.adfExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 10800 });
    // ...where it no longer fits: only crop mode scans past the 15.5-inch
    // ADF area. The changed CAPA is a fingerprint mismatch, so the session
    // gets the generic window (A4, centred) instead, with a warning.
    expect(resolved.dialect.adfExtents).toMatchObject({ x0: 34, y0: 0, w: 2481, h: 3506 });
    expect(warnings.filter((w) => w.includes("adf scan window"))).toHaveLength(1);
    const para = composePara(makeParaSpec(resolved.dialect, "adf-simplex", "jpg", 300));
    const acq = parseParaSegments(para).find((s) => s.code === "ACQ");
    expect(acq?.values).toEqual([34, 0, 2481, 3506]);
  });

  it("keeps a crop-mode scanner's window as recorded when its profile matches", () => {
    const { resolved } = lookup(FF680W.info, FF680W.capa);
    expect(resolved.dialect.paraProfile).toBe("adf-crp");
    expect(resolved.dialect.adfExtents).toEqual(
      OVERRIDES_BY_FINGERPRINT.get(FF680W_FP)!.adfExtents,
    );
  });

  it("an override's source detection follows the sources its INFO advertises", () => {
    expect(lookup(ET4950.info, ET4950.capa).resolved.dialect.sourceDetection).toBe(
      "pre-para-status",
    );
    const text = ET4950.info.toString("latin1");
    expect(text).toContain("#ADFAREA");
    const noAdf = Buffer.from(text.replace(/#ADFAREA[^#]*/, ""), "latin1");
    const { resolved } = lookup(noAdf, ET4950.capa);
    expect(resolved.matchedBy).toBe("pid");
    expect(resolved.dialect.sourceDetection).toBe("fixed-flatbed");
  });
});

describe("an override that inherits the generic window", () => {
  it("is sent the window computed at the wire DPI, not the reference window scaled", () => {
    // The DS-575W keeps its own window; inheriting it would change 75 DPI.
    const DS575W = readInit1Bodies(
      "tools/pcap-extract/captures/ds-575w/adf-simplex-400-mono-jpg.jsonl",
    );
    const info = parseInfoTokens(DS575W.info);
    const derived = deriveCapabilities(info, parseCapaTokens(DS575W.capa));
    const entry = OVERRIDES_BY_FINGERPRINT.get(computeCapaFingerprint(DS575W.capa))!;
    const acqAt75 = (e: ModelOverride) => {
      const para = composePara(
        makeParaSpec(withCapabilities(e, info, derived), "adf-simplex", "jpg", 75),
      );
      return parseParaSegments(para).find((s) => s.code === "ACQ")?.values;
    };
    // Scaled from 1700 x 3100 at 200 DPI, the window rounds one pixel past
    // the 637 x 1162 area; the generic window is clipped to it.
    expect(acqAt75(entry)).toEqual([0, 0, 638, 1163]);
    expect(acqAt75({ ...entry, adfExtents: "generic" })).toEqual([0, 0, 637, 1162]);
  });

  // An ET-4950 whose INFO reply advertises a narrower flatbed and no ADF.
  const NARROW_FB_ONLY = Buffer.from(
    "#PRDh010PID 11D1        #FB ALGNLEFT#FB AREAd800i0001100",
    "ascii",
  );

  it("follows the printer's own scan area", () => {
    const { resolved } = lookup(NARROW_FB_ONLY, ET4950.capa);
    expect(resolved.dialect.displayName).toMatch(/ET-4950/);
    expect(resolved.dialect.fbExtents).toMatchObject({ x0: 0, y0: 0, w: 2400, h: 3300 });
    const para = composePara(makeParaSpec(resolved.dialect, "flatbed", "jpg", 600));
    expect(parseParaSegments(para).find((s) => s.code === "ACQ")?.values).toEqual([
      0, 0, 4800, 6600,
    ]);
  });

  it("has no window where INFO advertises no area, and no warning: the source is never selected", () => {
    const { resolved, warnings } = lookup(NARROW_FB_ONLY, ET4950.capa);
    expect(resolved.dialect.sourceDetection).toBe("fixed-flatbed");
    expect(resolved.dialect.adfExtents).toBeNull();
    expect(warnings).toEqual([]);
    expect(() => assertSourceSupported(resolved.dialect, "adf-simplex")).toThrow(
      /has no ADF scan window/,
    );
  });

  it("has no window where INFO advertises an unusable area: warns with the diagnostic, then refuses a scan from it", () => {
    const badAdf = Buffer.concat([NARROW_FB_ONLY, Buffer.from("#ADFAREAd850", "ascii")]);
    const { resolved, warnings } = lookup(badAdf, ET4950.capa);
    expect(resolved.dialect.sourceDetection).toBe("pre-para-status");
    expect(resolved.dialect.adfExtents).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("advertises no usable adf scan area");
    expect(warnings[0]).toContain(`CAPA fingerprint:  ${ET4950_FP}`);
    expect(() => assertSourceSupported(resolved.dialect, "adf-simplex")).toThrow(
      /has no ADF scan window.*no usable ADF scan area/,
    );
    expect(() => assertSourceSupported(resolved.dialect, "flatbed")).not.toThrow();
  });

  it("is replaced as a whole: a dialect given its own window sends that one", () => {
    const dialect = recordedDialect(ET4950_FP);
    expect(dialect.fbExtents?.generic).toBeDefined();
    const own = { ...dialect, fbExtents: { x0: 0, y0: 0, w: 1000, h: 1000 } };
    const para = composePara(makeParaSpec(own, "flatbed", "jpg", 600));
    expect(parseParaSegments(para).find((s) => s.code === "ACQ")?.values).toEqual([
      0, 0, 2000, 2000,
    ]);
  });
});

describe("on a CAPA fingerprint mismatch, an override's own window must fit the scan area", () => {
  // The XP-7100 keeps its own window: US Letter, 2550 x 3300 at 300 DPI, on
  // both sources. This INFO narrows its flatbed to 8 inches (2400 pixels).
  const xp7100Info = XP7100.info.toString("latin1");
  const NARROW_FB = Buffer.from(xp7100Info.replace(/#FB AREAd\d{3}/, "#FB AREAd800"), "latin1");

  it("a window that no longer fits is replaced by the generic one, with a warning", () => {
    expect(xp7100Info).toMatch(/#FB AREAd850/);
    const { resolved, warnings } = lookup(NARROW_FB, doctored(XP7100.capa));
    expect(resolved.matchedBy).toBe("pid");
    // The generic window: A4 at 300 DPI, clipped to the 2400-pixel width.
    expect(resolved.dialect.fbExtents).toMatchObject({ x0: 0, y0: 0, w: 2400, h: 3506 });
    expect(resolved.dialect.fbExtents?.generic).toBeDefined();
    const para = composePara(makeParaSpec(resolved.dialect, "flatbed", "jpg", 600));
    expect(parseParaSegments(para).find((s) => s.code === "ACQ")?.values).toEqual([
      0, 0, 4800, 7012,
    ]);
    // The ADF area is unchanged, so its window still fits and is kept.
    expect(resolved.dialect.adfExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 3300 });
    const fit = warnings.filter((w) => w.includes("doesn't fit"));
    expect(fit).toHaveLength(1);
    expect(fit[0]).toContain("XP-7100");
    expect(fit[0]).toContain("flatbed");
    expect(fit[0]).toContain("generic scan window");
  });

  it("a source INFO advertises no area for is left with no window, and no warning: it is never selected", () => {
    const noFb = Buffer.from(xp7100Info.replace(/#FB AREA[^#]*/, ""), "latin1");
    const { resolved, warnings } = lookup(noFb, doctored(XP7100.capa));
    expect(resolved.dialect.sourceDetection).toBe("fixed-adf");
    expect(resolved.dialect.fbExtents).toBeNull();
    expect(resolved.dialect.adfExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 3300 });
    expect(warnings.filter((w) => w.includes("doesn't fit"))).toEqual([]);
    expect(warnings.filter((w) => w.includes("advertises no usable"))).toEqual([]);
  });

  it("a source advertised with an area that isn't usable is left with no window, warned about once", () => {
    const badFb = Buffer.from(xp7100Info.replace(/#FB AREAd\d{3}/, "#FB AREAd000"), "latin1");
    const { resolved, warnings } = lookup(badFb, doctored(XP7100.capa));
    expect(resolved.dialect.sourceDetection).toBe("pre-para-status");
    expect(resolved.dialect.fbExtents).toBeNull();
    expect(warnings.filter((w) => w.includes("advertises no usable flatbed"))).toHaveLength(1);
  });

  // The ET-2750 is flatbed-only: its override records no ADF window.
  const ET2750 = readInit1Bodies(
    "tools/pcap-extract/captures/et-2750/flatbed-single-page-pdf.jsonl",
  );
  const et2750Info = ET2750.info.toString("latin1");

  it("a source the override has none of but INFO advertises gets the generic window, with a warning", () => {
    expect(et2750Info).not.toContain("#ADFAREA");
    const withAdf = Buffer.from(et2750Info + "#ADFAREAd850i0001400", "latin1");
    const { resolved, warnings } = lookup(withAdf, doctored(ET2750.capa));
    expect(resolved.matchedBy).not.toBe("generic");
    expect(resolved.dialect.displayName).toMatch(/ET-2750/);
    // The printer reports both sources, so the status before PARA can pick the ADF.
    expect(resolved.dialect.sourceDetection).toBe("pre-para-status");
    expect(resolved.dialect.adfExtents).toMatchObject({ x0: 0, y0: 0, w: 2481, h: 3506 });
    expect(resolved.dialect.adfExtents?.generic).toBeDefined();
    expect(() => assertSourceSupported(resolved.dialect, "adf-simplex")).not.toThrow();
    // Its own flatbed window still fits and is kept.
    expect(resolved.dialect.fbExtents).toEqual({ x0: 0, y0: 0, w: 2477, h: 3500 });
    const generic = warnings.filter((w) => w.includes("generic scan window"));
    expect(generic).toHaveLength(1);
    expect(generic[0]).toContain("ET-2750");
    expect(generic[0]).toContain("adf");
    expect(warnings.filter((w) => w.includes("advertises no usable"))).toEqual([]);
  });

  it("a source the override has none of, advertised with an unusable area, is warned about", () => {
    const badAdf = Buffer.from(et2750Info + "#ADFAREAd850", "latin1");
    const { resolved, warnings } = lookup(badAdf, doctored(ET2750.capa));
    expect(resolved.dialect.adfExtents).toBeNull();
    expect(warnings.filter((w) => w.includes("advertises no usable adf"))).toHaveLength(1);
  });

  it("a window that still fits is kept, with no window warning", () => {
    const { resolved, warnings } = lookup(XP7100.info, doctored(XP7100.capa));
    expect(resolved.matchedBy).toBe("pid");
    expect(resolved.dialect.fbExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 3300 });
    expect(resolved.dialect.adfExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 3300 });
    expect(warnings.filter((w) => w.includes("doesn't fit"))).toEqual([]);
  });

  it("is not checked when the fingerprint matches: the recorded window is sent", () => {
    const { resolved, warnings } = lookup(NARROW_FB, XP7100.capa);
    expect(resolved.dialect.fbExtents).toEqual({ x0: 0, y0: 0, w: 2550, h: 3300 });
    expect(warnings).toEqual([]);
  });
});

describe("assertSourceSupported", () => {
  it("rejects adf-duplex on a simplex-only ADF", () => {
    const entry = recordedDialect(ET4800_FP);
    expect(() => assertSourceSupported(entry, "adf-duplex")).toThrow(/no duplex ADF/);
  });

  it("names the model and the fix in the error", () => {
    const entry = recordedDialect(ET4800_FP);
    expect(() => assertSourceSupported(entry, "adf-duplex")).toThrow(/ET-4800/);
    expect(() => assertSourceSupported(entry, "adf-duplex")).toThrow(/SCAN_SIDES=simplex/);
  });

  it("allows adf-simplex on a simplex-only ADF", () => {
    const entry = recordedDialect(ET4800_FP);
    expect(() => assertSourceSupported(entry, "adf-simplex")).not.toThrow();
  });

  it("refuses adf-duplex on a known duplex model whose CAPA doesn't advertise it", () => {
    // The ET-4950 family's ADF is duplex, but the session goes by the
    // printer's own CAPA: without #ADFDPLX, its dialect has no duplex ADF.
    const text = ET4950.capa.toString("latin1");
    expect(text).toContain("#ADFDPLX");
    const capa = Buffer.from(text.replace("#ADFDPLX", ""), "latin1");
    const { resolved } = lookup(ET4950.info, capa);
    expect(resolved.matchedBy).toBe("pid");
    expect(resolved.dialect.adfDuplex).toBe(false);
    expect(() => assertSourceSupported(resolved.dialect, "adf-duplex")).toThrow(/no duplex ADF/);
    expect(() => assertSourceSupported(resolved.dialect, "adf-simplex")).not.toThrow();
  });

  it("allows adf-duplex on duplex-capable hardware", () => {
    const entry = recordedDialect(ET4950_FP);
    expect(() => assertSourceSupported(entry, "adf-duplex")).not.toThrow();
  });

  // Regression: the ET-2810 is flatbed-only and SCAN_SIDES defaults to "duplex",
  // so every default-config host-triggered scan on it arrives here with
  // duplex=true. The source resolves to flatbed, so duplex is inert and the
  // guard must not fire. An earlier design rejected on `duplex` at entry
  // resolution and broke exactly this case.
  it("allows flatbed on a flatbed-only entry even though duplex was requested", () => {
    const entry = recordedDialect(ET2810_FP);
    expect(() => assertSourceSupported(entry, "flatbed")).not.toThrow();
  });
});
