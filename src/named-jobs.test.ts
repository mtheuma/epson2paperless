import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadConfig, findNamedJob, resolveJobOutputDir } from "./config.js";

describe("JOBS_FILE", () => {
  let dir: string;
  let filename: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "named-jobs-"));
    filename = path.join(dir, "jobs.toml");
    vi.stubEnv("JOBS_FILE", filename);
    vi.stubEnv("PRINTER_IP", "192.0.2.5");
    vi.stubEnv("PRINTER_HOSTNAME", undefined);
    vi.stubEnv("OUTPUT_DIR", path.join(dir, "output"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  function read(source: string) {
    writeFileSync(filename, source);
    return loadConfig();
  }
  it("keeps jobs undefined with no configured file", () => {
    vi.stubEnv("JOBS_FILE", undefined);
    expect(loadConfig().jobs).toBeUndefined();
  });
  it("preserves TOML table order, types, Unicode and omitted settings", () => {
    const config = read(`
[[jobs]]
name = "Eingänge"
format = "pdf"
sides = "duplex"
resolution = 300
colorMode = "grayscale"
postProcess = "document"
outputDir = "inbox"

[[jobs]]
name = "Fotos"
format = "jpg" # everything else inherits
`);
    expect(config.jobs).toEqual([
      {
        name: "Eingänge",
        format: "pdf",
        sides: "duplex",
        resolution: 300,
        colorMode: "grayscale",
        postProcess: "document",
        outputDir: "inbox",
      },
      { name: "Fotos", format: "jpg" },
    ]);
  });
  it("rejects invalid UTF-8 bytes", () => {
    writeFileSync(
      filename,
      Buffer.concat([Buffer.from("[[jobs]]\nname = '"), Buffer.from([0xff]), Buffer.from("'")]),
    );
    expect(() => loadConfig()).toThrow(/JOBS_FILE/);
  });
  it("rejects a missing file and an explicitly blank path", () => {
    expect(() => loadConfig()).toThrow(/JOBS_FILE/);
    vi.stubEnv("JOBS_FILE", "  ");
    expect(() => loadConfig()).toThrow(/JOBS_FILE/);
  });
  it.each([
    "[[jobs]\nname = 'A'", // invalid syntax
    "jobs = []",
    "[[jobs]]\nformat = 'pdf'",
    "[[jobs]]\nname = ' '",
    `[[jobs]]\nname = '${"x".repeat(31)}'`,
    `[[jobs]]\nname = '${"😀".repeat(16)}'`,
    "[[jobs]]\nname = 'A'\n[[jobs]]\nname = 'A'",
    "[[jobs]]\nname = 'A'\nformat = 'png'",
    "[[jobs]]\nname = 'A'\nsides = 'double'",
    "[[jobs]]\nname = 'A'\nresolution = '300'",
    "[[jobs]]\nname = 'A'\nresolution = 49",
    "[[jobs]]\nname = 'A'\nresolution = 300.5",
    "[[jobs]]\nname = 'A'\nresolution = 1201",
    "[[jobs]]\nname = 'A'\ncolorMode = 'sepia'",
    "[[jobs]]\nname = 'A'\npostProcess = 'unknown'",
    "[[jobs]]\nname = 'A'\noutputDir = '../escape'",
    "[[jobs]]\nname = 'A'\noutputDir = ' '",
    "[[jobs]]\nname = 'A'\nresoluton = 300",
    "[[jobs]]\nname = 'A'\nname = 'B'",
    Array.from({ length: 31 }, (_, i) => `[[jobs]]\nname = 'Job ${i}'`).join("\n"),
  ])("rejects invalid job definitions at startup (%j)", (source) => {
    expect(() => read(source)).toThrow(/JOBS_FILE/);
  });
  it("accepts 30 jobs and 30 UTF-16 code units", () => {
    const source = Array.from(
      { length: 30 },
      (_, i) => `[[jobs]]\nname = '${String(i).padStart(2, "0")}${"é".repeat(28)}'`,
    ).join("\n");
    expect(read(source).jobs).toHaveLength(30);
  });
  it("resolves relative output folders under OUTPUT_DIR and preserves absolute paths", () => {
    const base = path.join(dir, "output");
    expect(resolveJobOutputDir(base, "inbox/2027")).toBe(path.join(base, "inbox", "2027"));
    expect(resolveJobOutputDir(base, dir)).toBe(dir);
    expect(resolveJobOutputDir(base)).toBe(base);
    expect(() => resolveJobOutputDir(base, "../escape")).toThrow(/inside OUTPUT_DIR/);
  });
});

describe("findNamedJob", () => {
  const jobs = Array.from({ length: 30 }, (_, index) => ({ name: `Job ${index}` }));
  it.each([
    ["0", 0],
    ["9", 9],
    ["A", 10],
    ["a", 10],
    ["1D", 29],
  ] as const)("resolves hexadecimal %s to job %s", (number, index) => {
    expect(findNamedJob(jobs, number)).toBe(jobs[index]);
  });
  it.each([null, "", " 1", "1\n", "+1", "0x1", "1z", "1E", "ff"])(
    "rejects an invalid or unknown index (%j)",
    (number) => {
      expect(findNamedJob(jobs, number)).toBeUndefined();
    },
  );
});
