# tools/pcap-extract/captures/ds-780n/

An excerpt of a Wireshark capture of Epson's Document Capture Pro scanning to a
DS-780N, contributed by the reporter of
[issue #295](https://github.com/mtheuma/epson2paperless/issues/295), received
2027-01-01. Captured against Epson's software, not epson2paperless. Transport:
ESC/I-2 over plain TCP, port 1865.

The DS-780N is an ADF-only sheet-fed scanner with a panel, and a single-pass
duplex ADF (INFO `#ADFDPLX1SCN`).

| Fixture                            | Source pcap                   | Sides       | DPI | Format | tcp.stream | Committed events |
| ---------------------------------- | ----------------------------- | ----------- | --- | ------ | ---------- | ---------------- |
| `adf-simplex-300-jpg.oracle.jsonl` | `TEST-A-02-2027-01-01.pcapng` | ADF simplex | 300 | JPG    | 7          | 75               |

## What was left out

The excerpt is the first 77 events of the session, up to the first `IMG` reply,
which is empty. It holds **no image data**, so it can't be driven to completion:
tests read the printer's INFO, CAPA and STAT replies from it and compare its
PARA with the composed one.

Two printer→host packets are removed: the acknowledgement and reply to the
12-byte `#D&T` date/time PARA that Epson's software sends first. This service
never sends one, and with its reply gone the first `PARA` reply is the scan's.

The scanner's serial number (`#S/Nh` in the INFO reply) is masked with `*`.

## The scan PARA

It matches what `composePara` builds, except for:

- **Flags.** `#ADFCRP DFL0`: no skew correction and no double-feed detection,
  both options in Epson's software. This service always asks for both
  (`SKEWDFL1`) on a printer that lists them.
- **Curve order.** The three `#GMT` segments come in RED/GRN/BLU order. Their
  bytes are the `ff680w-adf` class's, which holds them in RED/BLU/GRN order. The
  reporter's scans in [issue #292](https://github.com/mtheuma/epson2paperless/issues/292)
  used GRN/RED/BLU, so the order doesn't matter to the printer.

The colour matrix is the identity (`et2750-um08`), and the window is the full
8.5" x 15.5" ADF area.

CAPA fingerprint: `d13f4af88840a142fff1a7dd9e2ec53becd4aba090daa90fc869ebd446267e44`
