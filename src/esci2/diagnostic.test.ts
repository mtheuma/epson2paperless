import { describe, it, expect } from "vitest";
import { buildDiagnostic, UnsupportedDialectError } from "./diagnostic.js";

describe("buildDiagnostic", () => {
  it("populates every spec-required field", () => {
    const info = Buffer.from(
      "#ADFAREAd850i0001400#FB AREAd850i0001170#PRDh010PID 1147        #VERh008FB  2.00",
      "ascii",
    );
    const capa = Buffer.from(
      "#GMMLISTUG10UG18#CMXLISTUNITUM08#QITLISTPREFON  OFF #CCTLISTCOL MONOPREF#ADFDPLX",
      "ascii",
    );
    const diagnostic = buildDiagnostic({
      capaBody: capa,
      infoBody: info,
      transport: "plain",
      fingerprint: "abc123",
    });
    expect(diagnostic).toContain("PID 1147");
    expect(diagnostic).toContain("FB  2.00");
    expect(diagnostic).toContain("plain TCP");
    // Source caps line — derived from INFO + CAPA segment presence.
    expect(diagnostic).toMatch(/Source caps:.*flatbed: Y.*ADF: Y.*duplex: Y/);
    expect(diagnostic).toContain("d850i0001170"); // FB scan area
    expect(diagnostic).toContain("d850i0001400"); // ADF scan area
    expect(diagnostic).toContain("UG10UG18");
    expect(diagnostic).toContain("UNITUM08");
    expect(diagnostic).toContain("COL MONOPREF"); // CCT list surfaced
    expect(diagnostic).toContain("abc123");
  });

  it("names the transport the session ran over", () => {
    const transportLine = (transport: "tls" | "plain") =>
      buildDiagnostic({
        capaBody: Buffer.alloc(0),
        infoBody: Buffer.alloc(0),
        transport,
        fingerprint: "transport",
      })
        .split("\n")
        .find((line) => line.startsWith("Transport:"));
    expect(transportLine("tls")).toBe("Transport:         TLS");
    expect(transportLine("plain")).toBe("Transport:         plain TCP");
  });

  it("shows INFO's ADF duplex type, which back-page rotation is derived from", () => {
    const duplexTypeLine = (info: string) =>
      buildDiagnostic({
        capaBody: Buffer.from("#ADFDPLX", "ascii"),
        infoBody: Buffer.from(info, "ascii"),
        transport: "plain",
        fingerprint: "dplx",
      })
        .split("\n")
        .find((line) => line.startsWith("ADF duplex type:"));
    expect(duplexTypeLine("#ADFAREAd850i0001400#ADFDPLX2SCN")).toBe("ADF duplex type:   2SCN");
    expect(duplexTypeLine("#ADFAREAd850i0001400")).toBe("ADF duplex type:   (absent)");
  });

  it("renders the PRD line for each product-field form", () => {
    const prdLine = (info: string) =>
      buildDiagnostic({
        capaBody: Buffer.alloc(0),
        infoBody: Buffer.from(info, "latin1"),
        transport: "plain",
        fingerprint: "prd",
      })
        .split("\n")
        .find((line) => line.startsWith("PRD:"));
    expect(prdLine("#PRDh010PID 11D1        ")).toBe("PRD:               PID 11D1");
    // Name form (FF-680W, DS-575W): the name, without a "PID" prefix.
    expect(prdLine("#PRDh007FF-680W\0#VERh008ADF 1.00")).toBe("PRD:               FF-680W");
    expect(prdLine("#VERh008FB  2.00")).toBe("PRD:               PID (absent)");
  });

  it("marks ADF/duplex as N for a flatbed-only printer", () => {
    const info = Buffer.from("#FB AREAd850i0001170#PRDh010PID 112A", "ascii");
    const capa = Buffer.from("#GMMLISTUG10UG18", "ascii"); // no #ADFDPLX, no #CCTLIST
    const diagnostic = buildDiagnostic({
      capaBody: capa,
      infoBody: info,
      transport: "plain",
      fingerprint: "def456",
    });
    expect(diagnostic).toMatch(/Source caps:.*flatbed: Y.*ADF: N.*duplex: N/);
    expect(diagnostic).toContain("(absent)"); // for the ADF scan-area row
    expect(diagnostic).toMatch(/CCT list:\s+\(absent\)/); // CCT absence is meaningful, not just blank
  });

  it("renders a bare #CCTLIST (segment present, value empty) as (absent), not blank", () => {
    // A bare LIST segment followed immediately by another # or end-of-body
    // parses to an empty string, not null. The diagnostic must still mark
    // it as (absent) so a maintainer can tell at a glance — the
    // present-vs-absent distinction drives PARA-variant selection.
    const info = Buffer.from("#FB AREAd850i0001170#PRDh010PID 9999", "ascii");
    const capa = Buffer.from("#GMMLISTUG10UG18#CCTLIST#ADFDPLX", "ascii");
    const diagnostic = buildDiagnostic({
      capaBody: capa,
      infoBody: info,
      transport: "plain",
      fingerprint: "empty1",
    });
    expect(diagnostic).toMatch(/CCT list:\s+\(absent\)/);
  });

  it("renders a bare #GMMLIST (segment present, value empty) as (absent), not blank", () => {
    // Same disambiguation must apply consistently across all LIST rows,
    // not just CCT — the whole point of the diagnostic block is at-a-glance reading.
    const info = Buffer.from("#FB AREAd850i0001170#PRDh010PID 9999", "ascii");
    const capa = Buffer.from("#GMMLIST#CMXLISTUNITUM08", "ascii");
    const diagnostic = buildDiagnostic({
      capaBody: capa,
      infoBody: info,
      transport: "plain",
      fingerprint: "empty2",
    });
    expect(diagnostic).toMatch(/GMM list:\s+\(absent\)/);
    // Sanity-check: the non-empty CMX value still renders normally.
    expect(diagnostic).toContain("UNITUM08");
  });

  describe("the advertised key sets", () => {
    const lineOf = (label: string, replies: { info?: string; capa?: string }) =>
      buildDiagnostic({
        infoBody: Buffer.from(replies.info ?? "", "latin1"),
        capaBody: Buffer.from(replies.capa ?? "", "latin1"),
        transport: "plain",
        fingerprint: "keys",
      })
        .split("\n")
        .find((line) => line.startsWith(`${label}:`))
        ?.slice(19);

    // The ES-C320W's CAPA (issue #212), shortened.
    const ES_C320W =
      "#ADFDPLX#ADFLDF #ADFNSDF#ADFCRP #ADFSKEW#ADFRSMSLISTd200d300d600#FMTLISTJPG " +
      "#JPGRANGd001d100#CR2RANGi-000200d200#LAMLISTON  OFF #eDCLISTON  OFF ";

    it("lists CAPA's ADF flags, apart from its other keys", () => {
      expect(lineOf("CAPA ADF flags", { capa: ES_C320W })).toBe("DPLX LDF NSDF CRP SKEW");
      expect(lineOf("CAPA keys", { capa: ES_C320W })).toBe(
        "ADFRSMSLIST, FMTLIST, JPGRANG, CR2RANG, LAMLIST, eDCLIST",
      );
    });

    it("splits several flags in one segment, and drops a flag's value", () => {
      expect(lineOf("CAPA ADF flags", { capa: "#ADFDFL1DFL3#ADFOVSNd000d000" })).toBe(
        "DFL1 DFL3 OVSN",
      );
    });

    it("keeps the unit in a flatbed key, and shows an unknown key without its value", () => {
      expect(lineOf("CAPA keys", { capa: "#FB RSMSLISTd075#XYZi0000001#QRS\x00\x01" })).toBe(
        "FB RSMSLIST, XYZ, QRS??",
      );
    });

    it("lists INFO's keys once each, never a value: one of them is the serial number", () => {
      const info =
        "#ADFTYPEFEED#ADFASCN#FB ALGNLEFT#S/Nh010ABC1234567\x00\x00#S/NZZ987#DFMd100#EXI";
      expect(lineOf("INFO keys", { info })).toBe("ADF, FB, S/N, DFM, EXI");
      const block = buildDiagnostic({
        infoBody: Buffer.from(info, "latin1"),
        capaBody: Buffer.alloc(0),
        transport: "tls",
        fingerprint: "serial",
      });
      expect(block).not.toMatch(/ABC1234567|ZZ987/);
    });

    it("skips the serial field by its length, so a # inside it starts no key", () => {
      // 16 bytes, as the FF-680W sends: ten characters, then binary.
      const info = "#DSZi0001536#S/Nh010ABC123#XYZ\x00\x00\x02#\x01\x00#AFM#DFMd100";
      expect(lineOf("INFO keys", { info })).toBe("DSZ, S/N, AFM, DFM");
      expect(lineOf("INFO segments", { info })).toBe("4");
    });

    it("shows unprintable bytes in an INFO key as ?", () => {
      expect(lineOf("INFO keys", { info: "#A\x01\x02#EXI" })).toBe("A??, EXI");
    });

    it("marks an empty set as (absent)", () => {
      expect(lineOf("INFO keys", {})).toBe("(absent)");
      expect(lineOf("CAPA ADF flags", { capa: "#GMMLISTUG10" })).toBe("(absent)");
      expect(lineOf("CAPA keys", {})).toBe("(absent)");
    });
  });

  it("throws an UnsupportedDialectError naming the fingerprint and the reason", () => {
    expect(() => {
      throw new UnsupportedDialectError("xyz", "diagnostic body", "no scan area");
    }).toThrow(/xyz\): no scan area\./);
  });
});
