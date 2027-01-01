import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSerial } from "../src/esci2/segments.js";

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const SERIAL_KEY = "#S/Nh";
const MAX_SEGMENT = SERIAL_KEY.length + 3 + 0xfff;

const fixtures = ["frida-capture/captures", "pcap-extract/captures"].flatMap((dir) =>
  readdirSync(path.join(TOOLS, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name)),
);

/** The fixture's bytes joined per direction, so a serial split across two records is still found. */
function streams(file: string): Buffer[] {
  const byDirection = new Map<string, Buffer[]>();
  for (const line of readFileSync(path.join(TOOLS, file), "utf8").split("\n")) {
    if (!line) continue;
    const record = JSON.parse(line) as {
      dir?: string;
      hook?: string;
      hex?: string;
      payload_hex?: string;
    };
    const hex = record.hex ?? record.payload_hex;
    if (!hex) continue;
    const direction = record.dir ?? record.hook ?? "";
    const chunks = byDirection.get(direction) ?? [];
    chunks.push(Buffer.from(hex, "hex"));
    byDirection.set(direction, chunks);
  }
  return [...byDirection.values()].map((chunks) => Buffer.concat(chunks));
}

function hasUnmaskedSerial(stream: Buffer): boolean {
  for (let at = stream.indexOf(SERIAL_KEY); at !== -1; at = stream.indexOf(SERIAL_KEY, at + 1)) {
    const segment = stream.subarray(at, at + MAX_SEGMENT);
    if (!redactSerial(segment).equals(segment)) return true;
  }
  return false;
}

describe("committed capture fixtures", () => {
  it("finds fixtures from both capture tools", () => {
    expect(fixtures.some((f) => f.startsWith("frida-capture"))).toBe(true);
    expect(fixtures.some((f) => f.startsWith("pcap-extract"))).toBe(true);
  });

  // Asserts on a boolean so a failure never prints the serial into a public CI log.
  it.each(fixtures)("%s holds no unmasked serial number", (file) => {
    expect(streams(file).some(hasUnmaskedSerial)).toBe(false);
  });
});
