/**
 * Split an ESC/I-2 INFO/CAPA body into "#" prefixed segments. Each segment
 * runs from a "#" byte to the byte before the next "#", or to end-of-buffer.
 */
export function splitHashSegments(body: Buffer): string[] {
  const text = body.toString("ascii");
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "#") {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < text.length && text[end] !== "#") end++;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

const SERIAL_SEGMENT = "#S/Nh";

/**
 * An INFO body with its serial number (`#S/Nh` + three hex digits of length,
 * then that many bytes) overwritten with `*`, so a debug log pasted into a
 * public issue doesn't carry it. Lengths are kept, so the dump stays
 * byte-aligned with the reply.
 */
export function redactSerial(info: Buffer): Buffer {
  const at = info.indexOf(SERIAL_SEGMENT, 0, "latin1");
  if (at === -1) return info;
  const lengthAt = at + SERIAL_SEGMENT.length;
  const length = Number.parseInt(info.toString("latin1", lengthAt, lengthAt + 3), 16);
  if (!Number.isInteger(length)) return info;
  const out = Buffer.from(info);
  out.fill("*", lengthAt + 3, Math.min(lengthAt + 3 + length, out.length));
  return out;
}
