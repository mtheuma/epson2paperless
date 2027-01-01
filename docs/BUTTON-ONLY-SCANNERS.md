# Button-only scanners

The **FF-680W**, **DS-575W** and **ES-C320W** have no panel to pick a destination from — just a Start button. Before that button can reach `epson2paperless`, the scanner has to be paired with it, over SNMP or with [Epson's software](#if-the-scanner-refuses-the-new-name).

## Why pairing is needed

The scanner stores a single destination name and sends every panel trigger to it, so the `ClientName` advertised by `epson2paperless` (i.e. `SCAN_DEST_NAME`) must match that stored name exactly. If it doesn't, pressing Start never reaches the service — you'll see healthy keepalives in the log but no scan.

## Read the stored destination name

```bash
snmpget -v1 -c epson <printer-ip> \
  1.3.6.1.4.1.1248.1.1.3.1.10.2.5.0
```

- **A name comes back** — common on the FF-680W if you've run Epson's software, which stores the PC's hostname. Either set `SCAN_DEST_NAME` to that value, or overwrite the stored name (below). Note the current value first if you may want to restore it.
- **An empty string comes back** — common on the DS-575W, whose button is not paired to a network destination out of the box. You must set it before pressing Start will reach the service.

## Set the stored destination name

Set the stored name to match `SCAN_DEST_NAME`:

```bash
snmpset -v1 -c epson <printer-ip> \
  1.3.6.1.4.1.1248.1.1.3.1.10.2.5.0 \
  s 'Paperless'
```

For example, with `SCAN_DEST_NAME=Paperless`, set the SNMP value to `Paperless` too. To undo, `snmpset` the original value back (or an empty string if it started empty).

## If the scanner refuses the new name

Some scanners reject the `snmpset` with an error such as `noAccess` or `noSuchName`. This has been reported on the ES-C320W and on an FF-680W with firmware 18.62. Pair the scanner with Epson's software instead:

1. On a computer, use Epson's scanning software to connect the scanner's Start button to that computer.
2. Set `SCAN_DEST_NAME` to the destination name the scanner now stores, which is usually the computer's name, and restart `epson2paperless`.

## If Start reaches the service but nothing scans

The log shows `Received PushScan request` when you press Start, but no `Scan requested` line and no error follows. This was reported on an FF-680W with firmware 18.61 ([issue #260](https://github.com/mtheuma/epson2paperless/issues/260)). Start worked after both of these steps, though we don't know which one fixed it:

1. Update the scanner's firmware with Epson Software Updater on Windows. The Mac version didn't offer the update (18.62).
2. Pair the scanner again with Epson's Windows software, then set `SCAN_DEST_NAME` to the name it now stores and restart `epson2paperless`.

## Scan settings

With no panel to read a choice from, output format and sides come from the environment instead: `SCAN_FORMAT` and `SCAN_SIDES` in the [Configure](../README.md#configure) table. All three models are ADF-only.
