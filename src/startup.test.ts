import { describe, it, expect, vi, beforeEach, type MockInstance } from "vitest";

vi.mock("./protocol-probe.js", () => ({
  detectVariant: vi.fn(),
  detectTls: vi.fn(() => Promise.resolve(false)),
}));
vi.mock("./esci2/scanner.js", () => ({
  runEsci2Scan: vi.fn(() => Promise.resolve()),
  runEsci2ScanOverPlain: vi.fn(() => Promise.resolve()),
}));
vi.mock("./esci/scanner.js", () => ({
  runEsciScan: vi.fn(() => Promise.resolve()),
}));
vi.mock("./job-control.js", () => ({
  runJobListCommit: vi.fn(() => Promise.resolve()),
  runJobNumberCommit: vi.fn(() => Promise.resolve(Buffer.from("0300020000020001", "hex"))),
}));

import {
  buildDaemonPushScanCallback,
  buildPushScanServerOptions,
  dispatchScanSession,
  resolveScanDispatch,
  trackPendingHooks,
} from "./startup.js";
import { PushScanRefusedError } from "./pushscan.js";
import { createScanAdmission } from "./scan-admission.js";
import { createInflightTracker } from "./lifecycle.js";
import { detectTls, detectVariant } from "./protocol-probe.js";
import { runEsci2Scan, runEsci2ScanOverPlain } from "./esci2/scanner.js";
import { runEsciScan } from "./esci/scanner.js";
import { WF3620_ENTRY } from "./esci/dialects/wf3620.js";
import { runJobListCommit, runJobNumberCommit } from "./job-control.js";
import { makeConfig } from "./test-support/make-config.js";
import type { PaperlessUploadOptions } from "./paperless-upload.js";
import type { PushScanInfo } from "./pushscan.js";
import { PID_FF680W, PID_DS575W, PID_ESC320W, PID_ET7700 } from "./printer-ids.js";

const detectVariantMock = vi.mocked(detectVariant);
const detectTlsMock = vi.mocked(detectTls);
const runEsci2ScanMock = vi.mocked(runEsci2Scan);
const runEsci2ScanOverPlainMock = vi.mocked(runEsci2ScanOverPlain);
const runEsciScanMock = vi.mocked(runEsciScan);
const runJobListCommitMock = vi.mocked(runJobListCommit);
const runJobNumberCommitMock = vi.mocked(runJobNumberCommit);

const PAPERLESS_OPTS: PaperlessUploadOptions = {
  url: "http://paperless.test",
  token: "test-token",
  deleteAfterUpload: true,
};

// Job-control routing and peer validation are independent of admission, so
// those cases pass an explicit never-busy stub rather than a live admission:
// never busy, and its reservations are no-ops.
const NO_GATE = { isBusy: () => false, reserve: () => () => {} };

const FF680W_JOB_NUMBER_INFO: PushScanInfo = {
  pushScanId: null,
  jobNumber: "0",
  productName: PID_FF680W,
  ipAddress: "C0A80A08",
  duplex: false,
  action: "unknown",
  protocolVersion: "3.00",
};

// DS-575W (issue #128) is a button-only sibling of the FF-680W that drives the
// same JobList → JobNumber job-control handshake, under its own PID 0169.
const DS575W_JOB_NUMBER_INFO: PushScanInfo = {
  ...FF680W_JOB_NUMBER_INFO,
  productName: PID_DS575W,
};

describe("resolveScanDispatch", () => {
  it("resolves Start-only scanners to the first job and refuses unknown named jobs", () => {
    const config = makeConfig({
      jobs: [{ name: "First", sides: "simplex", format: "jpg" }, { name: "Second" }],
    });
    expect(resolveScanDispatch(FF680W_JOB_NUMBER_INFO, config)).toMatchObject({
      duplex: false,
      action: "jpg",
    });
    expect(resolveScanDispatch({ ...FF680W_JOB_NUMBER_INFO, jobNumber: null }, config)).toBeNull();
    expect(resolveScanDispatch({ ...FF680W_JOB_NUMBER_INFO, jobNumber: "2" }, config)).toBeNull();
  });
  it("ignores named jobs for a panel format and sides selection", () => {
    const config = makeConfig({ jobs: [{ name: "First", sides: "duplex", format: "jpg" }] });
    expect(
      resolveScanDispatch(
        { ...FF680W_JOB_NUMBER_INFO, pushScanId: "02", duplex: false, action: "pdf" },
        config,
      ),
    ).toEqual({ duplex: false, action: "pdf" });
  });
  it("uses SCAN_FORMAT + SCAN_SIDES for FF-680W-style JobNumberIn scans (duplex)", () => {
    expect(
      resolveScanDispatch(
        FF680W_JOB_NUMBER_INFO,
        makeConfig({ scanFormat: "jpg", scanSides: "duplex" }),
      ),
    ).toEqual({ duplex: true, action: "jpg" });
  });

  it("honours SCAN_SIDES=simplex for the job-number flow", () => {
    expect(
      resolveScanDispatch(
        FF680W_JOB_NUMBER_INFO,
        makeConfig({ scanFormat: "pdf", scanSides: "simplex" }),
      ),
    ).toEqual({ duplex: false, action: "pdf" });
  });

  it("still prefers panel PushScanIDIn when present (panel printers)", () => {
    // Panel precedence guard: info.duplex and config.scanSides are set to OPPOSITE
    // values so duplex:true can only come from the panel branch (info.duplex), not
    // the job-number branch (which would yield config.scanSides==="duplex" → false).
    const panelInfo = {
      ...FF680W_JOB_NUMBER_INFO,
      pushScanId: "01",
      action: "pdf" as const,
      duplex: true,
    };
    expect(resolveScanDispatch(panelInfo, makeConfig({ scanSides: "simplex" }))).toEqual({
      duplex: true,
      action: "pdf",
    });
  });

  it("uses SCAN_FORMAT + SCAN_SIDES for the DS-575W job-number flow (PID 0169)", () => {
    expect(
      resolveScanDispatch(
        DS575W_JOB_NUMBER_INFO,
        makeConfig({ scanFormat: "pdf", scanSides: "duplex" }),
      ),
    ).toEqual({ duplex: true, action: "pdf" });
  });

  it("refuses a v2 trigger with no PushScanIDIn (no guessing)", () => {
    // Only a v3 trigger falls back to config defaults; a v2 one that sends
    // JobNumberIn without a PushScanIDIn is ignored, unless it comes from a
    // printer whose job control is confirmed.
    const v2 = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 11D1", protocolVersion: "2.00" };
    expect(resolveScanDispatch(v2, makeConfig())).toBeNull();
  });

  it("uses SCAN_FORMAT + SCAN_SIDES for an FF-680W trigger without a v3 version header", () => {
    const v2 = { ...FF680W_JOB_NUMBER_INFO, protocolVersion: "2.00" };
    expect(
      resolveScanDispatch(v2, makeConfig({ scanFormat: "pdf", scanSides: "simplex" })),
    ).toEqual({
      duplex: false,
      action: "pdf",
    });
  });

  it("uses SCAN_FORMAT + SCAN_SIDES for a v3 trigger from a printer outside the known list", () => {
    const unknownV3 = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 1234" };
    expect(
      resolveScanDispatch(unknownV3, makeConfig({ scanFormat: "jpg", scanSides: "simplex" })),
    ).toEqual({ duplex: false, action: "jpg" });
  });

  it("uses SCAN_FORMAT + SCAN_SIDES for a v3 trigger with neither PushScanIDIn nor JobNumberIn", () => {
    const bare = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 1234", jobNumber: null };
    expect(
      resolveScanDispatch(bare, makeConfig({ scanFormat: "pdf", scanSides: "duplex" })),
    ).toEqual({ duplex: true, action: "pdf" });
  });

  it("does not override a v3 trigger whose PushScanIDIn decodes to preview-reject", () => {
    // The fallback stands in for a missing panel selection, not a rejected one.
    const preview = { ...FF680W_JOB_NUMBER_INFO, pushScanId: "04", action: "preview" as const };
    expect(resolveScanDispatch(preview, makeConfig({ previewAction: "reject" }))).toBeNull();
  });
});

describe("trackPendingHooks (#202)", () => {
  const ctx = {
    kind: "jobList" as const,
    headers: "",
    body: "",
    xuid: "1",
    onAbandon: () => {},
    info: FF680W_JOB_NUMBER_INFO,
    capabilities: [],
    peerAddress: "192.0.2.5",
  };

  it("counts a hook from its call until it settles", async () => {
    let finish!: () => void;
    const { options, pending } = trackPendingHooks({
      beforeResponse: () =>
        new Promise<void>((r) => {
          finish = r;
        }),
    });

    expect(pending()).toBe(0);
    const result = options.beforeResponse!(ctx);
    expect(pending()).toBe(1); // the JobList's JOBW round-trip is in flight
    finish();
    await expect(result).resolves.toBeUndefined();
    expect(pending()).toBe(0);
  });

  it("drops the count when the hook throws, and rethrows", async () => {
    const { options, pending } = trackPendingHooks({
      beforeResponse: () => Promise.reject(new Error("JOBW timeout")),
    });
    await expect(options.beforeResponse!(ctx)).rejects.toThrow("JOBW timeout");
    expect(pending()).toBe(0);
  });

  it("leaves options without a hook untouched", () => {
    const original = { validatePeer: () => true };
    const { options, pending } = trackPendingHooks(original);
    expect(options).toBe(original);
    expect(pending()).toBe(0);
  });

  // The daemon hands the wrapper its inflight tracker so its shutdown drain
  // waits out a JobList's JOBW round-trip, which reserves nothing (#207).
  describe("with an inflight tracker", () => {
    const settle = () => new Promise((r) => setImmediate(r));

    it("registers each hook with the tracker from its call until it settles", async () => {
      const inflight = createInflightTracker();
      let finish!: () => void;
      const { options } = trackPendingHooks(
        {
          beforeResponse: () =>
            new Promise<void>((r) => {
              finish = r;
            }),
        },
        inflight,
      );
      const result = options.beforeResponse!(ctx);
      expect(inflight.count).toBe(1);
      finish();
      await result;
      await settle();
      expect(inflight.count).toBe(0);
    });

    it("a refused hook settles its tracker entry without a rejection warning", async () => {
      const inflight = createInflightTracker();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { options } = trackPendingHooks(
          { beforeResponse: () => Promise.reject(new PushScanRefusedError("busy")) },
          inflight,
        );
        await expect(options.beforeResponse!(ctx)).rejects.toBeInstanceOf(PushScanRefusedError);
        await settle();
        expect(inflight.count).toBe(0);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("leaves admission to the hook: a trigger is still admitted under the wrapper", async () => {
      const inflight = createInflightTracker();
      const admission = createScanAdmission(inflight);
      const { options } = trackPendingHooks(
        buildPushScanServerOptions(makeConfig({ printerIp: "203.0.113.20" }), undefined, admission),
        inflight,
      );
      const info: PushScanInfo = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 11D1" };
      await expect(
        options.beforeResponse!({ ...ctx, kind: "pushScan", info }),
      ).resolves.toBeUndefined();
      expect(admission.isBusy()).toBe(true); // reserved for this trigger
    });
  });
});

describe("buildPushScanServerOptions", () => {
  beforeEach(() => {
    runJobListCommitMock.mockReset().mockResolvedValue(undefined);
    runJobNumberCommitMock.mockReset().mockResolvedValue(Buffer.from("0300020000020001", "hex"));
    detectTlsMock.mockReset().mockResolvedValue(false);
  });

  describe("named job admission (issue #295)", () => {
    const config = makeConfig({ jobs: [{ name: "Documents" }, { name: "Photos" }] });
    const info = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 0164" };
    const ctx = (
      kind: "jobList" | "pushScan",
      jobNumber: string | null,
      peerAddress = "192.0.2.5",
    ) => ({
      kind,
      headers: "",
      body: "",
      xuid: "1",
      capabilities: [],
      peerAddress,
      info: { ...info, jobNumber },
      onAbandon: () => {},
    });
    it("only accepts a valid job after committing the ordered list to that peer", async () => {
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      await expect(options.beforeResponse!(ctx("pushScan", "0"))).rejects.toThrow(
        /not been successfully committed/,
      );
      await options.beforeResponse!(ctx("jobList", null));
      expect(runJobListCommitMock).toHaveBeenCalledWith({ printerIp: "192.0.2.5" }, [
        "Documents",
        "Photos",
      ]);
      await expect(options.beforeResponse!(ctx("pushScan", "1"))).resolves.toBeUndefined();
      expect(runJobNumberCommitMock).toHaveBeenCalledTimes(1);
      await expect(options.beforeResponse!(ctx("pushScan", "0", "192.0.2.6"))).rejects.toThrow(
        /not been successfully committed/,
      );
    });
    it.each([null, "", "2", "1x", "0x1", "1\n", "-1"])(
      "refuses an invalid job number (%j) before JOBR",
      async (number) => {
        const options = buildPushScanServerOptions(config, undefined, NO_GATE);
        await options.beforeResponse!(ctx("jobList", null));
        await expect(options.beforeResponse!(ctx("pushScan", number))).rejects.toBeInstanceOf(
          PushScanRefusedError,
        );
        expect(runJobNumberCommitMock).not.toHaveBeenCalled();
      },
    );
    it("refuses after a failed JOBW, even for an inferred v3 product", async () => {
      runJobListCommitMock.mockRejectedValueOnce(new Error("JOBW failed"));
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      await expect(options.beforeResponse!(ctx("jobList", null))).rejects.toThrow("JOBW failed");
      await expect(options.beforeResponse!(ctx("pushScan", "0"))).rejects.toThrow(
        /not been successfully committed/,
      );
    });
    it("does not carry a successful commit across server restarts", async () => {
      await buildPushScanServerOptions(config, undefined, NO_GATE).beforeResponse!(
        ctx("jobList", null),
      );
      await expect(
        buildPushScanServerOptions(config, undefined, NO_GATE).beforeResponse!(
          ctx("pushScan", "0"),
        ),
      ).rejects.toThrow(/not been successfully committed/);
    });
    it("invalidates an earlier list when a replacement fails", async () => {
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      await options.beforeResponse!(ctx("jobList", null));
      runJobListCommitMock.mockRejectedValueOnce(new Error("JOBW failed"));
      await expect(options.beforeResponse!(ctx("jobList", null))).rejects.toThrow("JOBW failed");
      await expect(options.beforeResponse!(ctx("pushScan", "0"))).rejects.toThrow(
        /not been successfully committed/,
      );
    });
    it("refuses a list when inferred TLS job control would have been skipped", async () => {
      detectTlsMock.mockResolvedValueOnce(true);
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      await expect(options.beforeResponse!(ctx("jobList", null))).rejects.toBeInstanceOf(
        PushScanRefusedError,
      );
      expect(runJobListCommitMock).not.toHaveBeenCalled();
      await expect(options.beforeResponse!(ctx("pushScan", "0"))).rejects.toThrow(
        /not been successfully committed/,
      );
    });
    it("refuses when JOBR fails instead of silently running a named job", async () => {
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      await options.beforeResponse!(ctx("jobList", null));
      runJobNumberCommitMock.mockRejectedValueOnce(new Error("JOBR failed"));
      await expect(options.beforeResponse!(ctx("pushScan", "0"))).rejects.toThrow("JOBR failed");
    });
    it("leaves panel-choice scans independent of the named job list", async () => {
      const options = buildPushScanServerOptions(config, undefined, NO_GATE);
      const request = ctx("pushScan", null);
      await expect(
        options.beforeResponse!({
          ...request,
          info: { ...request.info, pushScanId: "02", action: "pdf" },
        }),
      ).resolves.toBeUndefined();
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });
  });

  it("runs job control over TLS, with the session's SNI name, when port 1865 is TLS", async () => {
    // Issue #260: an FF-680W whose firmware serves port 1865 over TLS.
    detectTlsMock.mockResolvedValue(true);
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.25", scanDestId: 0x02 }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "4",
      peerAddress: "203.0.113.25",
      onAbandon: () => {},
      info: { ...FF680W_JOB_NUMBER_INFO, jobNumber: null },
      capabilities: ["OfficeFormat"],
    });

    expect(detectTlsMock).toHaveBeenCalledWith({
      printerIp: "203.0.113.25",
      port: 1865,
      override: "auto",
      timeoutMs: 1000,
    });
    expect(runJobListCommitMock).toHaveBeenCalledWith({
      printerIp: "203.0.113.25",
      tls: { servername: "\x02", certFingerprint: undefined },
    });
  });

  it("runs JOBW over TLS for the ES-C320W, whose job control is confirmed (issue #212)", async () => {
    // Its v3 JobList is followed by a PushScan only once JOBW has run.
    detectTlsMock.mockResolvedValue(true);
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.25", scanDestId: 0x02 }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "4",
      peerAddress: "203.0.113.25",
      onAbandon: () => {},
      info: { ...FF680W_JOB_NUMBER_INFO, productName: PID_ESC320W, jobNumber: null },
      capabilities: ["OfficeFormat", "PanelData=0110"],
    });

    expect(runJobListCommitMock).toHaveBeenCalledWith({
      printerIp: "203.0.113.25",
      tls: { servername: "\x02", certFingerprint: undefined },
    });
  });

  describe("job control and the port-1865 transport (issue #260)", () => {
    const jobList = (info: PushScanInfo, peerAddress = "203.0.113.26") => ({
      kind: "jobList" as const,
      headers: "",
      body: "",
      xuid: "4",
      peerAddress,
      onAbandon: () => {},
      info: { ...info, jobNumber: null },
      capabilities: ["OfficeFormat"],
    });
    const INFERRED: PushScanInfo = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 1234" };
    // What job-control.ts throws when a connection never gets a welcome.
    const noWelcome = () =>
      Object.assign(new Error("JOBW welcome: socket closed before packet arrived"), {
        noWelcome: true,
      });

    it("passes the fingerprint pin to a TLS job-control connection", async () => {
      detectTlsMock.mockResolvedValue(true);
      const pin = Array<string>(32).fill("AB").join(":");
      const options = buildPushScanServerOptions(
        makeConfig({ printerProtocol: "esci2", printerCertFingerprint: pin }),
        undefined,
        NO_GATE,
      );
      await options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO));
      expect(runJobListCommitMock.mock.calls[0][0].tls?.certFingerprint).toBe(pin);
    });

    it("retries over TLS when a plain attempt gets no welcome and a fresh probe says TLS", async () => {
      // The first probe missed (a dropped handshake); the scanner is TLS.
      detectTlsMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      runJobListCommitMock.mockRejectedValueOnce(noWelcome());
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);

      await options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO));

      expect(detectTlsMock).toHaveBeenLastCalledWith({
        printerIp: "203.0.113.26",
        port: 1865,
        override: "auto",
        timeoutMs: 3000,
        fresh: true,
      });
      expect(runJobListCommitMock).toHaveBeenCalledTimes(2);
      expect(runJobListCommitMock.mock.calls[0][0].tls).toBeUndefined();
      expect(runJobListCommitMock.mock.calls[1][0].tls).toBeDefined();
    });

    it("retries the TLS step once after a re-probe, when it could not start", async () => {
      // The TLS attempt lands straight behind the re-probe's dropped connection.
      detectTlsMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      runJobListCommitMock.mockRejectedValueOnce(noWelcome()).mockRejectedValueOnce(
        Object.assign(new Error("JOBW: TLS handshake failed: ECONNRESET"), {
          beforeExchange: true,
          noWelcome: false,
        }),
      );
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);

      await options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO));

      expect(runJobListCommitMock).toHaveBeenCalledTimes(3);
      expect(runJobListCommitMock.mock.calls[2][0].tls).toBeDefined();
      expect(detectTlsMock).toHaveBeenCalledTimes(2);
    });

    it("fails with the plain error when the fresh probe still says not TLS", async () => {
      runJobListCommitMock.mockRejectedValueOnce(noWelcome());
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await expect(options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO))).rejects.toThrow(
        /socket closed before packet arrived/,
      );
      expect(detectTlsMock).toHaveBeenCalledTimes(2);
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
    });

    it("does not re-probe after a failure that is not a missed welcome", async () => {
      runJobListCommitMock.mockRejectedValueOnce(new Error("JOBW reply: read timeout"));
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await expect(options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO))).rejects.toThrow(
        /JOBW reply/,
      );
      expect(detectTlsMock).toHaveBeenCalledTimes(1);
    });

    it("does not re-probe when PRINTER_PROTOCOL names the transport", async () => {
      runJobListCommitMock.mockRejectedValueOnce(noWelcome());
      const options = buildPushScanServerOptions(
        makeConfig({ printerProtocol: "esci2-plain" }),
        undefined,
        NO_GATE,
      );
      await expect(options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO))).rejects.toThrow();
      expect(detectTlsMock).toHaveBeenCalledTimes(1);
    });

    it("retries a TLS step once when it failed before anything was written", async () => {
      detectTlsMock.mockResolvedValue(true);
      runJobListCommitMock.mockRejectedValueOnce(
        Object.assign(new Error("JOBW: TLS handshake failed: ECONNRESET"), {
          beforeExchange: true,
          noWelcome: false,
        }),
      );
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);

      await options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO));

      expect(runJobListCommitMock).toHaveBeenCalledTimes(2);
      expect(runJobListCommitMock.mock.calls[1][0].tls).toBeDefined();
      // The transport was already TLS: no re-probe.
      expect(detectTlsMock).toHaveBeenCalledTimes(1);
    });

    it("gives up after that one TLS retry", async () => {
      detectTlsMock.mockResolvedValue(true);
      const startError = () =>
        Object.assign(new Error("JOBW: TLS handshake failed"), { beforeExchange: true });
      runJobListCommitMock.mockRejectedValueOnce(startError()).mockRejectedValueOnce(startError());
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await expect(options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO))).rejects.toThrow(
        /TLS handshake failed/,
      );
      expect(runJobListCommitMock).toHaveBeenCalledTimes(2);
    });

    it("does not retry a TLS step that failed after the exchange began", async () => {
      detectTlsMock.mockResolvedValue(true);
      runJobListCommitMock.mockRejectedValueOnce(new Error("JOBW reply: read timeout"));
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await expect(options.beforeResponse?.(jobList(FF680W_JOB_NUMBER_INFO))).rejects.toThrow(
        /JOBW reply/,
      );
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
    });

    it("skips job control on a TLS port for a printer whose job control is only inferred", async () => {
      detectTlsMock.mockResolvedValue(true);
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(jobList(INFERRED));
      expect(runJobListCommitMock).not.toHaveBeenCalled();
    });

    it("still runs plain job control for an inferred printer, with no TLS retry", async () => {
      runJobListCommitMock.mockRejectedValueOnce(noWelcome());
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      // Inferred job control: the failure warns and the trigger is answered.
      await options.beforeResponse?.(jobList(INFERRED));
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
      expect(detectTlsMock).toHaveBeenCalledTimes(1);
    });
  });

  it("runs the FF-680W JOBW commit before replying to JobList", async () => {
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.20" }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "4",
      peerAddress: "203.0.113.20",
      onAbandon: () => {},
      info: { ...FF680W_JOB_NUMBER_INFO, jobNumber: null },
      capabilities: ["OfficeFormat"],
    });

    expect(runJobListCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.20" });
    expect(runJobNumberCommitMock).not.toHaveBeenCalled();
  });

  it("runs the FF-680W JOBR commit before replying to JobNumberIn PushScan", async () => {
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.21" }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "pushScan",
      headers: "",
      body: "",
      xuid: "5",
      peerAddress: "203.0.113.21",
      onAbandon: () => {},
      info: FF680W_JOB_NUMBER_INFO,
      capabilities: [],
    });

    expect(runJobNumberCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.21" });
    expect(runJobListCommitMock).not.toHaveBeenCalled();
  });

  it("runs the JOBR commit for the DS-575W JobNumberIn PushScan (PID 0169)", async () => {
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.23" }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "pushScan",
      headers: "",
      body: "",
      xuid: "8",
      peerAddress: "203.0.113.23",
      onAbandon: () => {},
      info: DS575W_JOB_NUMBER_INFO,
      capabilities: [],
    });

    expect(runJobNumberCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.23" });
    expect(runJobListCommitMock).not.toHaveBeenCalled();
  });

  it("runs the JOBW commit for the DS-575W JobList (PID 0169)", async () => {
    const options = buildPushScanServerOptions(
      makeConfig({ printerIp: "203.0.113.22" }),
      undefined,
      NO_GATE,
    );

    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "7",
      peerAddress: "203.0.113.22",
      onAbandon: () => {},
      info: { ...DS575W_JOB_NUMBER_INFO, jobNumber: null },
      capabilities: ["OfficeFormat"],
    });

    expect(runJobListCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.22" });
    expect(runJobNumberCommitMock).not.toHaveBeenCalled();
  });

  describe("shared admission (#137)", () => {
    const PANEL_INFO: PushScanInfo = {
      pushScanId: "02",
      jobNumber: null,
      productName: "PID 11D1",
      ipAddress: "C0A8013A",
      duplex: false,
      action: "pdf",
      protocolVersion: "2.00",
    };
    // pushscan.ts receives the release hook through ctx.onAbandon; `handed`
    // stands in for the server's slot.
    const handed: { release?: () => void } = {};
    const hookArgs = (kind: "pushScan" | "jobList", info: PushScanInfo) => ({
      kind,
      headers: "",
      body: "",
      xuid: "1",
      onAbandon: (release: () => void) => {
        handed.release = release;
      },
      info,
      capabilities: [] as string[],
      peerAddress: "203.0.113.20",
    });
    const busyAdmission = () => {
      const admission = createScanAdmission(createInflightTracker());
      admission.reserve();
      return admission;
    };

    it("refuses a panel PushScan while another scan holds the slot", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, busyAdmission());
      await expect(
        options.beforeResponse?.(hookArgs("pushScan", PANEL_INFO)),
      ).rejects.toBeInstanceOf(PushScanRefusedError);
    });

    it("refuses before the FF-680W JOBR read so job-control never touches a busy printer", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, busyAdmission());
      await expect(
        options.beforeResponse?.(hookArgs("pushScan", FF680W_JOB_NUMBER_INFO)),
      ).rejects.toBeInstanceOf(PushScanRefusedError);
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });

    it("never refuses a JobList at admission and takes no reservation for it", async () => {
      const admission = busyAdmission();
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await expect(
        options.beforeResponse?.(
          hookArgs("jobList", { ...FF680W_JOB_NUMBER_INFO, jobNumber: null }),
        ),
      ).resolves.toBeUndefined();
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
    });

    it("reserves the slot when admitting a panel PushScan and hands the server the release hook", async () => {
      const admission = createScanAdmission(createInflightTracker());
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      handed.release = undefined;
      await options.beforeResponse?.(hookArgs("pushScan", PANEL_INFO));
      expect(admission.isBusy()).toBe(true);
      expect(typeof handed.release).toBe("function");
      handed.release!();
      expect(admission.isBusy()).toBe(false);
    });

    it("holds the slot across the FF-680W JOBR round-trip", async () => {
      const admission = createScanAdmission(createInflightTracker());
      let finishJobr!: (b: Buffer) => void;
      runJobNumberCommitMock.mockImplementation(
        () =>
          new Promise<Buffer>((r) => {
            finishJobr = r;
          }),
      );
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      const pending = options.beforeResponse?.(hookArgs("pushScan", FF680W_JOB_NUMBER_INFO));
      await new Promise((r) => setImmediate(r));
      expect(admission.isBusy()).toBe(true); // JOBR still in flight
      finishJobr(Buffer.from("0300020000020001", "hex"));
      await pending;
      expect(admission.isBusy()).toBe(true); // still held until commit/release
    });

    it("leaves the reservation to the server when job-control fails", async () => {
      const admission = createScanAdmission(createInflightTracker());
      runJobNumberCommitMock.mockRejectedValue(new Error("JOBR timeout"));
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      handed.release = undefined;
      await expect(
        options.beforeResponse?.(hookArgs("pushScan", FF680W_JOB_NUMBER_INFO)),
      ).rejects.toThrow("JOBR timeout");
      // Still held: pushscan.ts drops it once the ERROR response has flushed.
      // Releasing here would let one-shot exit mid-response (issue #202).
      expect(admission.isBusy()).toBe(true);
      expect(typeof handed.release).toBe("function");
      handed.release!();
      expect(admission.isBusy()).toBe(false);
    });

    // A JobList reserves nothing, but its follow-up PushScan is ~0.7 s away on
    // a fresh connection (pcap-measured). The daemon's drain has to wait for
    // it, so a successful JOBW starts a bounded hand-off in the tracker that
    // leaves admission idle for that follow-up (issue #207 review).
    it("starts a hand-off for the follow-up PushScan once the JobList's JOBW succeeds", async () => {
      const inflight = createInflightTracker();
      const admission = createScanAdmission(inflight);
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await options.beforeResponse?.(hookArgs("jobList", FF680W_JOB_NUMBER_INFO));
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
      expect(inflight.count).toBe(1);
      expect(admission.isBusy()).toBe(false);
      admission.reserve(); // the follow-up PushScan is admitted and takes over
      await new Promise((r) => setImmediate(r));
      expect(inflight.count).toBe(1);
      expect(admission.isBusy()).toBe(true);
    });

    it("starts no hand-off when JOBW fails", async () => {
      const inflight = createInflightTracker();
      const admission = createScanAdmission(inflight);
      runJobListCommitMock.mockRejectedValue(new Error("JOBW timeout"));
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await expect(
        options.beforeResponse?.(hookArgs("jobList", FF680W_JOB_NUMBER_INFO)),
      ).rejects.toThrow("JOBW timeout");
      expect(inflight.count).toBe(0);
    });

    it("starts no hand-off for a v2 JobList, which uses no job control", async () => {
      const inflight = createInflightTracker();
      const admission = createScanAdmission(inflight);
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await options.beforeResponse?.(
        hookArgs("jobList", {
          ...FF680W_JOB_NUMBER_INFO,
          productName: "PID 11D1",
          protocolVersion: "2.00",
        }),
      );
      expect(inflight.count).toBe(0);
    });
  });

  it("does not run job-control for a v2 request", async () => {
    const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);

    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "6",
      peerAddress: "192.0.2.5",
      onAbandon: () => {},
      info: { ...FF680W_JOB_NUMBER_INFO, productName: "PID 11D1", protocolVersion: "2.00" },
      capabilities: ["OfficeFormat"],
    });

    expect(runJobListCommitMock).not.toHaveBeenCalled();
    expect(runJobNumberCommitMock).not.toHaveBeenCalled();
  });

  // Job control follows the request, not a product list: a v3 JobList is
  // answered after the JOBW write and a v3 PushScan after the JOBR read, for
  // any printer. v1 and v2 requests never use it.
  describe("job control from the request type", () => {
    const UNKNOWN_V3: PushScanInfo = { ...FF680W_JOB_NUMBER_INFO, productName: "PID 1234" };
    const args = (
      kind: "jobList" | "pushScan" | "scanEnd",
      info: PushScanInfo,
      onAbandon: (release: () => void) => void = () => {},
    ) => ({
      kind,
      headers: "",
      body: "",
      xuid: "9",
      peerAddress: "203.0.113.30",
      onAbandon,
      info,
      capabilities: [] as string[],
    });
    let infoSpy: MockInstance<typeof console.log>;
    let warnSpy: MockInstance<typeof console.warn>;
    const logged = (spy: MockInstance<typeof console.log>) =>
      spy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    beforeEach(() => {
      infoSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      return () => {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
      };
    });

    it("runs JOBW for a v3 JobList from a printer outside the known list", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(args("jobList", { ...UNKNOWN_V3, jobNumber: null }));
      expect(runJobListCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.30" });
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });

    it("runs JOBR for a v3 PushScan from a printer outside the known list", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(args("pushScan", UNKNOWN_V3));
      expect(runJobNumberCommitMock).toHaveBeenCalledWith({ printerIp: "203.0.113.30" });
      expect(runJobListCommitMock).not.toHaveBeenCalled();
    });

    it("runs no JOBR for a v3 PushScan that carries a PushScanIDIn", async () => {
      // A panel selection means the printer is not waiting on a job read.
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(
        args("pushScan", { ...UNKNOWN_V3, pushScanId: "02", jobNumber: null, action: "pdf" }),
      );
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });

    it("never runs job control for a v2 request from an unconfirmed product", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      const v2 = { ...UNKNOWN_V3, protocolVersion: "2.00" };
      await options.beforeResponse?.(args("jobList", v2));
      await options.beforeResponse?.(args("pushScan", v2));
      expect(runJobListCommitMock).not.toHaveBeenCalled();
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });

    it("runs job control for an FF-680W request without a v3 version header", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      const v2 = { ...FF680W_JOB_NUMBER_INFO, protocolVersion: "2.00" };
      await options.beforeResponse?.(args("jobList", { ...v2, jobNumber: null }));
      await options.beforeResponse?.(args("pushScan", v2));
      expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
      expect(runJobNumberCommitMock).toHaveBeenCalledTimes(1);
    });

    it("runs no job control for a v3 ScanEnd", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(args("scanEnd", UNKNOWN_V3));
      expect(runJobListCommitMock).not.toHaveBeenCalled();
      expect(runJobNumberCommitMock).not.toHaveBeenCalled();
    });

    it("logs the inference once per unrecognised PID", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(args("jobList", { ...UNKNOWN_V3, jobNumber: null }));
      await options.beforeResponse?.(args("pushScan", UNKNOWN_V3));
      await options.beforeResponse?.(args("pushScan", { ...UNKNOWN_V3, productName: "PID 5678" }));
      const lines = logged(infoSpy)
        .split("\n")
        .filter((line) => /job control/i.test(line) && /inferred/i.test(line));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("PID 1234");
      expect(lines[1]).toContain("PID 5678");
    });

    it("logs no inference for the FF-680W or DS-575W", async () => {
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await options.beforeResponse?.(args("pushScan", FF680W_JOB_NUMBER_INFO));
      await options.beforeResponse?.(args("pushScan", DS575W_JOB_NUMBER_INFO));
      expect(logged(infoSpy)).not.toMatch(/inferred/i);
    });

    it("warns and carries on when JOBR fails for an unrecognised PID", async () => {
      runJobNumberCommitMock.mockRejectedValue(new Error("JOBR timeout"));
      const admission = createScanAdmission(createInflightTracker());
      let release: (() => void) | undefined;
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await expect(
        options.beforeResponse?.(
          args("pushScan", UNKNOWN_V3, (r) => {
            release = r;
          }),
        ),
      ).resolves.toBeUndefined();
      expect(logged(warnSpy)).toMatch(/PID 1234[\s\S]*JOBR timeout/);
      // The scan goes ahead, so the slot stays reserved for the callback.
      expect(admission.isBusy()).toBe(true);
      expect(typeof release).toBe("function");
    });

    it("warns, carries on and still expects the follow-up when JOBW fails for an unrecognised PID", async () => {
      runJobListCommitMock.mockRejectedValue(new Error("JOBW timeout"));
      const inflight = createInflightTracker();
      const admission = createScanAdmission(inflight);
      const options = buildPushScanServerOptions(makeConfig(), undefined, admission);
      await expect(
        options.beforeResponse?.(args("jobList", { ...UNKNOWN_V3, jobNumber: null })),
      ).resolves.toBeUndefined();
      expect(logged(warnSpy)).toMatch(/PID 1234[\s\S]*JOBW timeout/);
      expect(inflight.count).toBe(1); // hand-off for the PushScan that follows the OK
    });

    it("still answers a job-control failure with an error for the FF-680W and DS-575W", async () => {
      runJobNumberCommitMock.mockRejectedValue(new Error("JOBR timeout"));
      const options = buildPushScanServerOptions(makeConfig(), undefined, NO_GATE);
      await expect(
        options.beforeResponse?.(args("pushScan", FF680W_JOB_NUMBER_INFO)),
      ).rejects.toThrow("JOBR timeout");
      await expect(
        options.beforeResponse?.(args("pushScan", DS575W_JOB_NUMBER_INFO)),
      ).rejects.toThrow("JOBR timeout");
    });
  });
});

describe("dispatchScanSession", () => {
  beforeEach(() => {
    detectVariantMock.mockReset();
    runEsci2ScanMock.mockReset().mockResolvedValue(undefined);
    runEsci2ScanOverPlainMock.mockReset().mockResolvedValue(undefined);
    runEsciScanMock.mockReset().mockResolvedValue(undefined);
  });

  it("dispatches the selected named job with job > per-format > global settings", async () => {
    detectVariantMock.mockResolvedValue("esci2-plain");
    const config = makeConfig({
      outputDir: "/test-output",
      scanFormat: "pdf",
      scanSides: "duplex",
      scanResolution: 100,
      jpegQuality: 80,
      postProcess: "document",
      scanColorMode: "color",
      perFormat: { pdf: {}, jpg: { scanResolution: 400, scanColorMode: "auto", jpegQuality: 85 } },
      jobs: [
        { name: "Default" },
        { name: "Photos", format: "jpg", sides: "simplex", resolution: 600, outputDir: "photos" },
      ],
    });
    const scan = resolveScanDispatch({ ...FF680W_JOB_NUMBER_INFO, jobNumber: "1" }, config);
    expect(scan).not.toBeNull();
    await dispatchScanSession({ config, ...scan!, paperless: undefined, productName: "PID 0164" });
    expect(runEsci2ScanOverPlainMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "jpg",
        duplex: false,
        resolution: 600,
        colorMode: "auto",
        jpegQuality: 85,
        postProcess: "document",
        outputDir: "/test-output/photos",
      }),
    );
    expect(config.outputDir).toBe("/test-output");
  });

  it("forwards the configured override, IP and push-scan PID to detectVariant", async () => {
    // The exact-object assertion pins the full call shape, including the PID
    // threading the probe's hint depends on (the ET-7700 welcomes with the
    // legacy-shaped 0x02 discriminator, so the probe needs the PID to route
    // it correctly).
    detectVariantMock.mockResolvedValue("esci2");
    const config = makeConfig({ printerProtocol: "esci2", printerIp: "203.0.113.7" });
    await dispatchScanSession({
      config,
      printerIp: "203.0.113.7",
      duplex: false,
      action: "jpg",
      paperless: undefined,
      productName: PID_ET7700,
    });

    expect(detectVariantMock).toHaveBeenCalledTimes(1);
    expect(detectVariantMock).toHaveBeenCalledWith({
      printerIp: "203.0.113.7",
      port: 1865,
      override: "esci2",
      timeoutMs: 3000,
      productName: PID_ET7700,
    });
  });

  it("variant=esci2 routes to runEsci2Scan with cert fingerprint threaded through", async () => {
    detectVariantMock.mockResolvedValue("esci2");
    const fp =
      "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
    const config = makeConfig({
      printerProtocol: "esci2",
      printerCertFingerprint: fp,
      tempDir: "/tmp/scan",
      scanDestId: 0x05,
    });
    await dispatchScanSession({
      config,
      duplex: true,
      action: "pdf",
      paperless: PAPERLESS_OPTS,
      productName: null,
    });

    expect(runEsci2ScanMock).toHaveBeenCalledTimes(1);
    expect(runEsci2ScanOverPlainMock).not.toHaveBeenCalled();
    expect(runEsciScanMock).not.toHaveBeenCalled();
    expect(runEsci2ScanMock).toHaveBeenCalledWith({
      printerIp: "192.0.2.5",
      port: 1865,
      destId: 0x05,
      outputDir: "/test-output",
      tempDir: "/tmp/scan",
      duplex: true,
      action: "pdf",
      postProcess: "none",
      jpegQuality: 90,
      resolution: 200,
      colorMode: "color",
      timeoutMs: 60000,
      paperless: PAPERLESS_OPTS,
      printerCertFingerprint: fp,
    });
  });

  it("variant=esci2-plain routes to runEsci2ScanOverPlain WITHOUT cert fingerprint", async () => {
    detectVariantMock.mockResolvedValue("esci2-plain");
    const config = makeConfig({ printerProtocol: "esci2-plain" });
    await dispatchScanSession({
      config,
      duplex: false,
      action: "jpg",
      paperless: PAPERLESS_OPTS,
      productName: null,
    });

    expect(runEsci2ScanOverPlainMock).toHaveBeenCalledTimes(1);
    expect(runEsci2ScanMock).not.toHaveBeenCalled();
    expect(runEsciScanMock).not.toHaveBeenCalled();
    const call = runEsci2ScanOverPlainMock.mock.calls[0][0];
    expect(call).not.toHaveProperty("printerCertFingerprint");
    expect(call.paperless).toBe(PAPERLESS_OPTS);
    expect(call.duplex).toBe(false);
    expect(call.action).toBe("jpg");
    expect(call.resolution).toBe(200);
    expect(call.colorMode).toBe("color");
  });

  it("forwards ESCI2_TIMEOUT_MS to both ESC/I-2 scanners", async () => {
    detectVariantMock.mockResolvedValue("esci2");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci2", esci2TimeoutMs: 90000 }),
      duplex: false,
      action: "jpg",
      paperless: undefined,
      productName: null,
    });
    expect(runEsci2ScanMock.mock.calls[0][0].timeoutMs).toBe(90000);

    detectVariantMock.mockResolvedValue("esci2-plain");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci2-plain", esci2TimeoutMs: 90000 }),
      duplex: false,
      action: "jpg",
      paperless: undefined,
      productName: null,
    });
    expect(runEsci2ScanOverPlainMock.mock.calls[0][0].timeoutMs).toBe(90000);
  });

  // Issue #155: the daemon frees the scan slot on this hook. An optional field
  // dropped on one route still typechecks, and would quietly bring back the
  // refusal for every printer on that variant.
  it("forwards onSessionEnd to all three scanners", async () => {
    const onSessionEnd = (): void => {};
    const args = { duplex: false, action: "jpg" as const, paperless: undefined, productName: null };

    detectVariantMock.mockResolvedValue("esci2");
    await dispatchScanSession({ config: makeConfig(), ...args, onSessionEnd });
    expect(runEsci2ScanMock.mock.calls[0][0].onSessionEnd).toBe(onSessionEnd);

    detectVariantMock.mockResolvedValue("esci2-plain");
    await dispatchScanSession({ config: makeConfig(), ...args, onSessionEnd });
    expect(runEsci2ScanOverPlainMock.mock.calls[0][0].onSessionEnd).toBe(onSessionEnd);

    detectVariantMock.mockResolvedValue("esci");
    await dispatchScanSession({ config: makeConfig(), ...args, onSessionEnd });
    expect(runEsciScanMock.mock.calls[0][0].onSessionEnd).toBe(onSessionEnd);
  });

  it("forwards SCAN_COLOR_MODE=grayscale to both ESC/I-2 scanners", async () => {
    // esci2-plain — the DS-575W's actual path.
    detectVariantMock.mockResolvedValue("esci2-plain");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci2-plain", scanColorMode: "grayscale" }),
      duplex: false,
      action: "pdf",
      paperless: undefined,
      productName: null,
    });
    expect(runEsci2ScanOverPlainMock.mock.calls[0][0].colorMode).toBe("grayscale");

    // esci2 over TLS takes the same session shape.
    detectVariantMock.mockResolvedValue("esci2");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci2", scanColorMode: "grayscale" }),
      duplex: false,
      action: "pdf",
      paperless: undefined,
      productName: null,
    });
    expect(runEsci2ScanMock.mock.calls[0][0].colorMode).toBe("grayscale");

    // Legacy has no greyscale wire request at all — the dispatcher resolves
    // grayscale to a forced host-side conversion at finalize.
    detectVariantMock.mockResolvedValue("esci");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci", scanColorMode: "grayscale" }),
      duplex: false,
      action: "pdf",
      paperless: undefined,
      productName: null,
    });
    expect(runEsciScanMock.mock.calls[0][0].grayscaleConversion).toBe("force");
  });

  it("forwards SCAN_COLOR_MODE=auto: colorMode to ESC/I-2, grayscaleConversion to the legacy arm", async () => {
    detectVariantMock.mockResolvedValue("esci2-plain");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci2-plain", scanColorMode: "auto" }),
      duplex: false,
      action: "pdf",
      paperless: undefined,
      productName: null,
    });
    // The shell maps "auto" to a colour wire request + per-page host-side conversion.
    expect(runEsci2ScanOverPlainMock.mock.calls[0][0].colorMode).toBe("auto");

    // Legacy has no colour-mode wire axis; only the post-processing mode arrives.
    detectVariantMock.mockResolvedValue("esci");
    await dispatchScanSession({
      config: makeConfig({ printerProtocol: "esci", scanColorMode: "auto" }),
      duplex: false,
      action: "pdf",
      paperless: undefined,
      productName: null,
    });
    expect(runEsciScanMock.mock.calls[0][0].grayscaleConversion).toBe("auto");
  });

  it("variant=esci routes to runEsciScan with forcedSource + jpegQuality + diagnoseProtocol", async () => {
    detectVariantMock.mockResolvedValue("esci");
    const config = makeConfig({
      printerProtocol: "esci",
      esciForceSource: "adf-duplex",
      jpegQuality: 75,
      diagnoseProtocol: true,
    });
    await dispatchScanSession({
      config,
      duplex: true,
      action: "pdf",
      paperless: PAPERLESS_OPTS,
      productName: null,
    });

    expect(runEsciScanMock).toHaveBeenCalledTimes(1);
    expect(runEsci2ScanMock).not.toHaveBeenCalled();
    expect(runEsci2ScanOverPlainMock).not.toHaveBeenCalled();
    expect(runEsciScanMock).toHaveBeenCalledWith({
      printerIp: "192.0.2.5",
      port: 1865,
      outputDir: "/test-output",
      tempDir: "",
      entry: WF3620_ENTRY,
      duplex: true,
      forcedSource: "adf-duplex",
      format: "pdf",
      jpegQuality: 75,
      resolution: 200,
      postProcess: "none",
      grayscaleConversion: "off",
      paperless: PAPERLESS_OPTS,
      diagnoseProtocol: true,
    });
  });

  it("variant=esci passes forcedSource=null when esciForceSource is unset", async () => {
    detectVariantMock.mockResolvedValue("esci");
    const config = makeConfig({ printerProtocol: "esci" });
    await dispatchScanSession({
      config,
      duplex: false,
      action: "jpg",
      paperless: undefined,
      productName: null,
    });

    const call = runEsciScanMock.mock.calls[0][0];
    expect(call.forcedSource).toBeNull();
  });

  it("variant=esci routes XP-620 PID to the xp620 legacy dialect", async () => {
    detectVariantMock.mockResolvedValue("esci");
    const config = makeConfig({ printerProtocol: "esci" });
    await dispatchScanSession({
      config,
      duplex: false,
      action: "jpg",
      paperless: undefined,
      productName: "PID 08C8",
    });

    expect(runEsciScanMock).toHaveBeenCalledWith(
      expect.objectContaining({ entry: expect.objectContaining({ name: "xp620" }) }),
    );
  });

  it("propagates scanner rejection to the caller", async () => {
    detectVariantMock.mockResolvedValue("esci2");
    const boom = new Error("scan failed");
    runEsci2ScanMock.mockRejectedValueOnce(boom);
    const config = makeConfig({ printerProtocol: "esci2" });

    await expect(
      dispatchScanSession({
        config,
        duplex: false,
        action: "jpg",
        paperless: undefined,
        productName: null,
      }),
    ).rejects.toThrow("scan failed");
  });
});

/**
 * Hostname mode has no configured literal to fall back on, so the
 * kernel-observed push-scan peer is the only routing input there is. A
 * button-only scan touches it three times, not once — JOBW and JOBR in
 * beforeResponse, then the dispatch — and every one of them has to land on the
 * same address, or the job-control round-trips and the scan itself would talk
 * to different hosts.
 */
describe("observed-peer propagation (DS-575W button scan, hostname mode)", () => {
  const OBSERVED = "192.0.2.77";

  beforeEach(() => {
    runJobListCommitMock.mockReset().mockResolvedValue(undefined);
    runJobNumberCommitMock.mockReset().mockResolvedValue(Buffer.from("0300020000020001", "hex"));
    detectVariantMock.mockReset().mockResolvedValue("esci2-plain");
    runEsci2ScanOverPlainMock.mockReset().mockResolvedValue(undefined);
  });

  it("routes JOBW, JOBR and the scan itself to the observed peer", async () => {
    const config = makeConfig({ printerIp: undefined, printerHostname: "scanner.lan" });
    const options = buildPushScanServerOptions(config, undefined, NO_GATE);

    // 1. JobList → the JOBW commit opens its own TCP/1865 round-trip.
    await options.beforeResponse?.({
      kind: "jobList",
      headers: "",
      body: "",
      xuid: "9",
      onAbandon: () => {},
      info: { ...DS575W_JOB_NUMBER_INFO, jobNumber: null },
      capabilities: ["OfficeFormat"],
      peerAddress: OBSERVED,
    });

    // 2. JobNumberIn PushScan → the JOBR commit, a second round-trip.
    await options.beforeResponse?.({
      kind: "pushScan",
      headers: "",
      body: "",
      xuid: "10",
      onAbandon: () => {},
      info: DS575W_JOB_NUMBER_INFO,
      capabilities: [],
      peerAddress: OBSERVED,
    });

    // 3. The scan session.
    await dispatchScanSession({
      config,
      duplex: true,
      action: "pdf",
      paperless: undefined,
      productName: PID_DS575W,
      printerIp: OBSERVED,
    });

    expect(runJobListCommitMock).toHaveBeenCalledTimes(1);
    expect(runJobListCommitMock).toHaveBeenCalledWith({ printerIp: OBSERVED });
    expect(runJobNumberCommitMock).toHaveBeenCalledTimes(1);
    expect(runJobNumberCommitMock).toHaveBeenCalledWith({ printerIp: OBSERVED });

    // The probe and the scanner share dispatchScanSession's single resolution,
    // so the routing address can't diverge between deciding the variant and
    // running it.
    expect(detectVariantMock).toHaveBeenCalledTimes(1);
    expect(detectVariantMock.mock.calls[0][0]).toMatchObject({ printerIp: OBSERVED });
    expect(runEsci2ScanOverPlainMock).toHaveBeenCalledTimes(1);
    expect(runEsci2ScanOverPlainMock.mock.calls[0][0]).toMatchObject({ printerIp: OBSERVED });
  });

  it("has nothing to fall back on when the peer is missing in hostname mode", async () => {
    // The corollary of the above: with no PRINTER_IP configured, dropping the
    // observed peer is a hard error, never a silent guess at an address.
    const config = makeConfig({ printerIp: undefined, printerHostname: "scanner.lan" });
    const options = buildPushScanServerOptions(config, undefined, NO_GATE);

    await expect(
      options.beforeResponse?.({
        kind: "jobList",
        headers: "",
        body: "",
        xuid: "11",
        // The server rejects non-IPv4 peers before this hook runs, so an empty
        // peer only ever reaches it from here: this pins the hook's own guard.
        peerAddress: "",
        onAbandon: () => {},
        info: { ...DS575W_JOB_NUMBER_INFO, jobNumber: null },
        capabilities: ["OfficeFormat"],
      }),
    ).rejects.toThrow(/peer address is required/);

    await expect(
      dispatchScanSession({
        config,
        duplex: true,
        action: "pdf",
        paperless: undefined,
        productName: PID_DS575W,
      }),
    ).rejects.toThrow(/No printer address/);
  });
});

describe("per-format settings reach the scanner (#261)", () => {
  // PDFs small, JPEGs high quality: every setting differs between the formats
  // and from the global value, so a wrong source shows up in any of the four.
  const perFormatConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) =>
    makeConfig({
      scanResolution: 300,
      scanColorMode: "color",
      jpegQuality: 90,
      postProcess: "none",
      perFormat: {
        pdf: {
          scanResolution: 200,
          scanColorMode: "auto",
          jpegQuality: 70,
          postProcess: "document",
        },
        jpg: { scanResolution: 600, scanColorMode: "grayscale", jpegQuality: 95 },
      },
      ...overrides,
    });
  const PDF = { resolution: 200, colorMode: "auto", jpegQuality: 70, postProcess: "document" };
  const JPG = { resolution: 600, colorMode: "grayscale", jpegQuality: 95, postProcess: "none" };

  beforeEach(() => {
    detectVariantMock.mockReset();
    runEsci2ScanMock.mockReset().mockResolvedValue(undefined);
    runEsci2ScanOverPlainMock.mockReset().mockResolvedValue(undefined);
    runEsciScanMock.mockReset().mockResolvedValue(undefined);
  });

  const base = { duplex: false, paperless: undefined, productName: null } as const;

  it.each([
    ["esci2", runEsci2ScanMock],
    ["esci2-plain", runEsci2ScanOverPlainMock],
  ] as const)("%s: picks the settings for the scan's output format", async (variant, mock) => {
    detectVariantMock.mockResolvedValue(variant);
    const config = perFormatConfig({ printerProtocol: variant });
    await dispatchScanSession({ ...base, config, action: "pdf" });
    await dispatchScanSession({ ...base, config, action: "jpg" });
    expect(mock.mock.calls[0][0]).toMatchObject(PDF);
    expect(mock.mock.calls[1][0]).toMatchObject(JPG);
  });

  it("legacy ESC/I: picks the settings for the scan's output format", async () => {
    detectVariantMock.mockResolvedValue("esci");
    const config = perFormatConfig({ printerProtocol: "esci" });
    await dispatchScanSession({ ...base, config, action: "pdf" });
    await dispatchScanSession({ ...base, config, action: "jpg" });
    expect(runEsciScanMock.mock.calls[0][0]).toMatchObject({
      resolution: 200,
      jpegQuality: 70,
      postProcess: "document",
      grayscaleConversion: "auto",
    });
    expect(runEsciScanMock.mock.calls[1][0]).toMatchObject({
      resolution: 600,
      jpegQuality: 95,
      postProcess: "none",
      grayscaleConversion: "force",
    });
  });

  it("a per-scan override outranks the per-format setting", async () => {
    detectVariantMock.mockResolvedValue("esci2");
    await dispatchScanSession({
      ...base,
      config: perFormatConfig({ printerProtocol: "esci2" }),
      action: "pdf",
      overrides: { scanColorMode: "color", postProcess: "none" },
    });
    expect(runEsci2ScanMock.mock.calls[0][0]).toMatchObject({
      ...PDF,
      colorMode: "color",
      postProcess: "none",
    });
  });

  it("logs the effective settings at scan start", async () => {
    detectVariantMock.mockResolvedValue("esci2");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await dispatchScanSession({
        ...base,
        config: perFormatConfig({ printerProtocol: "esci2" }),
        action: "jpg",
      });
      const lines = logSpy.mock.calls.map((call) => String(call[0]));
      expect(lines.some((l) => l.includes("Scan settings (jpg): resolution=600"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  describe("by trigger path", () => {
    const admission = { commit: () => {}, release: () => {} };
    const panel = (overrides: Partial<PushScanInfo>): PushScanInfo => ({
      pushScanId: "02",
      jobNumber: null,
      productName: "PID 11D1",
      ipAddress: "C0A8013A",
      duplex: false,
      action: "pdf",
      protocolVersion: "2.00",
      ...overrides,
    });
    const settle = () => new Promise((r) => setImmediate(r));

    async function trigger(config: ReturnType<typeof makeConfig>, info: PushScanInfo) {
      detectVariantMock.mockResolvedValue("esci2");
      buildDaemonPushScanCallback({ config, admission })(info, "192.0.2.5");
      await settle();
      return runEsci2ScanMock.mock.calls[0][0];
    }

    it("panel choice: Save as PDF and Save as JPEG get their own settings", async () => {
      const config = perFormatConfig({ printerProtocol: "esci2" });
      expect(await trigger(config, panel({ action: "pdf" }))).toMatchObject(PDF);
      runEsci2ScanMock.mockClear();
      expect(await trigger(config, panel({ action: "jpg" }))).toMatchObject(JPG);
    });

    it("Preview: follows the format PREVIEW_ACTION maps it to", async () => {
      const config = perFormatConfig({ printerProtocol: "esci2", previewAction: "jpg" });
      expect(await trigger(config, panel({ action: "preview" }))).toMatchObject(JPG);
    });

    it("no panel choice: follows SCAN_FORMAT", async () => {
      const config = perFormatConfig({ printerProtocol: "esci2", scanFormat: "jpg" });
      expect(await trigger(config, FF680W_JOB_NUMBER_INFO)).toMatchObject(JPG);
    });
  });
});
