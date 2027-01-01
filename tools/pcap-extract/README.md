# pcap-extract

Converts a Wireshark `.pcap` of a WF-3620/XP-620 (or any plain-TCP legacy)
scan session into a small JSONL fixture used by `src/esci/scanner.test.ts`.

## Requirements

- `tshark` on PATH, or set `TSHARK_PATH`.

## Usage

```
TSHARK_PATH="/c/Program Files/Wireshark/tshark.exe" \
  npm run pcap:extract -- <pcap> <hostIp> <printerIp> <port> <out.jsonl> [--stream N]
```

`--stream N` isolates one `tcp.stream` when the pcap holds multiple
conversations on `<port>` (e.g. a rejected TLS probe ahead of the real
session). Only segments that carry payload (`tcp.len>0`) are read, so a
conversation with none, such as an aborted SYN/RST, is ignored. A capture with
more than one payload-carrying conversation is refused, naming the streams,
until `--stream` picks one.

Extraction is TCP-sequence-aware: per direction, segments are ordered by
`tcp.seq`, duplicate retransmits are dropped, partial overlaps are trimmed
to their new bytes, and a byte range missing from the capture entirely is a
hard error. Retransmission-flagged frames are kept — on lossy (Wi-Fi)
captures they can be the only copy of a byte range.

## Serial numbers

Some scanners (the FF-680W, DS-575W and ES-C320W among them) send their serial
number in the INFO reply, as `#S/Nh`. The extractor overwrites it with `*`,
keeping the length, and `tools/fixture-serials.test.ts` fails if any committed
fixture still holds one. Nothing else is masked: check a new fixture for other
identifying data before committing it.

## Fixture format

One JSON object per line. Most events are `{dir, ts, hex}`. Long runs of
IS-0xa200 image chunks are collapsed into one
`{summary: "image-stream", chunkCount, totalBytes, chunkSize}` record so
the committed fixture stays under a few KB. `chunkCount` counts `0xa200`
IS chunks, not TCP frames. The replay test re-synthesises a pixel stream
of `totalBytes` from a known fill pattern.
