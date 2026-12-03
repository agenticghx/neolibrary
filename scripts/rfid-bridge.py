#!/usr/bin/env python3
"""
Phase 0 & Phase 1 UHF RFID bridge for Neolibrary (SparkFun Simultaneous RFID Reader M7E Hecto, WRL-24738).

Modes:
  1. Bench test (no server needed):
     python3 scripts/rfid-bridge.py --bench-test --port /dev/cu.usbserial-XXXX --expect 10

  2. Live Neolibrary sync & 3-second tag pairing (create an API token on Your data -> Agent access):
     python3 scripts/rfid-bridge.py --sync --port /dev/cu.usbserial-XXXX \\
       --url https://your-neolibrary-url --token nl_... \\
       --station bench-pad --zone home --location "Home · Study desk"

  3. 5-second shelf sweep:
     python3 scripts/rfid-bridge.py --sweep --port /dev/cu.usbserial-XXXX \\
       --url https://your-neolibrary-url --token nl_... \\
       --zone home --location "Home · Study shelf 2"

  4. Dry-run without hardware:
     python3 scripts/rfid-bridge.py --bench-test --simulate --expect 3
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from typing import Any

# ThingMagic M7E-Hecto binary serial protocol constants (US FCC 902-928 MHz)
HEADER = 0xFF
OP_GET_VERSION = 0x03
OP_SET_BAUD = 0x06
OP_READ_TAG_MULTIPLE = 0x22
OP_GET_TAG_BUFFER = 0x29
OP_CLEAR_TAG_BUFFER = 0x2A
OP_SET_REGION = 0x97
OP_SET_PROTOCOL = 0x93
OP_SET_READ_POWER = 0x92

REGION_NA_FCC = 0x01
PROTOCOL_GEN2 = 0x05


def crc16_tm(data: bytes) -> int:
    """CRC-16/CCITT variant used by ThingMagic M6E/M7E serial frames."""
    crc = 0xFFFF
    for byte in data:
        crc ^= (byte << 8) & 0xFFFF
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def build_frame(opcode: int, payload: bytes = b"") -> bytes:
    body = bytes([len(payload), opcode]) + payload
    crc = crc16_tm(body)
    return bytes([HEADER]) + body + struct.pack(">H", crc)


def normalize_epc(raw_hex: str) -> str:
    clean = "".join(ch for ch in raw_hex.upper() if ch in "0123456789ABCDEF")
    return "-".join(clean[i : i + 4] for i in range(0, len(clean), 4))


class ThingMagicSerialReader:
    """Minimal ThingMagic M7E-Hecto USB-C serial driver (requires pyserial)."""

    def __init__(self, port: str, baud: int = 115200, power_cdbm: int = 2000) -> None:
        try:
            import serial  # type: ignore[import-not-found]
        except ImportError as exc:
            raise SystemExit("pyserial is required for USB-C reading. Install it with: pip install pyserial") from exc

        self._ser = serial.Serial(port, baudrate=baud, timeout=0.4)
        time.sleep(0.15)
        self._init_reader(power_cdbm)

    def _xfer(self, opcode: int, payload: bytes = b"") -> tuple[int, bytes]:
        self._ser.reset_input_buffer()
        self._ser.write(build_frame(opcode, payload))
        self._ser.flush()
        head = self._ser.read(3)
        if len(head) < 3 or head[0] != HEADER:
            return -1, b""
        length = head[1]
        rest = self._ser.read(length + 4)  # status(2) + data(length) + crc(2)
        if len(rest) < length + 4:
            return -1, b""
        status = struct.unpack(">H", rest[:2])[0]
        data = rest[2 : 2 + length]
        return status, data

    def _init_reader(self, power_cdbm: int) -> None:
        self._xfer(OP_GET_VERSION)
        self._xfer(OP_SET_REGION, bytes([REGION_NA_FCC]))
        self._xfer(OP_SET_PROTOCOL, struct.pack(">H", PROTOCOL_GEN2))
        clamped = max(500, min(2700, power_cdbm))
        self._xfer(OP_SET_READ_POWER, struct.pack(">H", clamped))

    def scan_once(self, window_ms: int = 250) -> list[dict[str, Any]]:
        self._xfer(OP_CLEAR_TAG_BUFFER)
        # Flags=0x0000, searchFlags=0x0000, timeout=window_ms
        payload = struct.pack(">BBH", 0x00, 0x00, max(50, min(2000, window_ms)))
        status, data = self._xfer(OP_READ_TAG_MULTIPLE, payload)
        if status != 0 or not data:
            return []
        count = data[-1]
        if count == 0:
            return []

        # Request metadata flags: RSSI (0x0002) + EPC
        buf_status, buf = self._xfer(OP_GET_TAG_BUFFER, struct.pack(">HB", 0x0002, 0x00))
        if buf_status != 0 or len(buf) < 6:
            return []

        tags: list[dict[str, Any]] = []
        # Parse response entries (RSSI signed int8 + 16-bit EPC bit-length + PC(2) + EPC + CRC(2))
        idx = 3
        while idx + 4 < len(buf):
            rssi = struct.unpack("b", buf[idx : idx + 1])[0]
            epc_bits = struct.unpack(">H", buf[idx + 1 : idx + 3])[0]
            epc_bytes = epc_bits // 8
            start = idx + 3
            end = start + epc_bytes
            if epc_bytes < 6 or end > len(buf):
                break
            # Strip 2-byte PC header and 2-byte EPC CRC if present
            core = buf[start + 2 : end - 2] if epc_bytes >= 12 else buf[start:end]
            epc = normalize_epc(core.hex())
            if len(epc.replace("-", "")) >= 8:
                tags.append({"epc": epc, "rssi": rssi})
            idx = end
        return tags

    def close(self) -> None:
        self._ser.close()


class SimulatedReader:
    """Hardware-free simulator for testing the bench report and Neolibrary sync."""

    def __init__(self) -> None:
        self._samples = [
            {"epc": "E280-1191-A503-0041", "rssi": -43},
            {"epc": "E280-1191-A503-0042", "rssi": -49},
            {"epc": "E280-1191-A503-0099", "rssi": -54},
        ]

    def scan_once(self, window_ms: int = 250) -> list[dict[str, Any]]:
        time.sleep(min(window_ms / 1000.0, 0.25))
        return list(self._samples)

    def close(self) -> None:
        return


def post_rfid(url: str, token: str, payload: dict[str, Any]) -> dict[str, Any]:
    endpoint = url.rstrip("/") + "/api/physical/rfid"
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_bench_test(reader: Any, duration_s: float, expect: int) -> int:
    print(f"Starting {duration_s:.0f}s bench test (expecting {expect} tagged books)...")
    counts: dict[str, int] = defaultdict(int)
    rssi_sum: dict[str, int] = defaultdict(int)
    sweeps = 0
    end_at = time.time() + duration_s

    while time.time() < end_at:
        sweeps += 1
        seen_this_sweep = set()
        for tag in reader.scan_once(250):
            epc = tag["epc"]
            if epc in seen_this_sweep:
                continue
            seen_this_sweep.add(epc)
            counts[epc] += 1
            rssi_sum[epc] += int(tag.get("rssi", -60))

    print(f"\nBench test finished ({sweeps} sweeps):")
    if not counts:
        print("  FAIL: 0 tags read. Check USB-C cable, 3-position sticker stagger, or raise --power up to 2500.")
        return 1

    for epc, n in sorted(counts.items(), key=lambda kv: -kv[1]):
        avg_rssi = rssi_sum[epc] / n
        hit_rate = (n / max(1, sweeps)) * 100
        print(f"  {epc}  hits: {n}/{sweeps} ({hit_rate:4.0f}%)  avg signal: {avg_rssi:5.1f} dBm")

    found = len(counts)
    if expect > 0 and found < expect:
        print(f"\nRESULT: PARTIAL ({found} of {expect} expected books read). Try rotating the bag or staggering tags.")
        return 1
    print(f"\nRESULT: PASS ({found} unique tagged books read reliably).")
    return 0


def run_sweep(reader: Any, url: str, token: str, zone: str, location: str, station: str, duration_s: float) -> int:
    print(f"Sweeping '{location}' for {duration_s:.0f}s...")
    ordered: list[str] = []
    end_at = time.time() + duration_s
    while time.time() < end_at:
        for tag in reader.scan_once(250):
            if tag["epc"] not in ordered:
                ordered.append(tag["epc"])
    print(f"Detected {len(ordered)} unique tags. Sending sweep to Neolibrary...")
    res = post_rfid(
        url,
        token,
        {
            "kind": "sweep",
            "zone": zone,
            "location": location,
            "stationId": station,
            "epcs": ordered,
        },
    )
    print(json.dumps(res, indent=2))
    return 0


def run_sync(reader: Any, url: str, token: str, zone: str, location: str, station: str, absent_s: float) -> int:
    print(f"Live RFID sync active on '{station}' ({location}). Press Ctrl+C to stop.")
    present: dict[str, float] = {}
    last_heartbeat = 0.0

    try:
        while True:
            now = time.time()
            tags = reader.scan_once(250)
            new_tags = []
            for tag in tags:
                epc = tag["epc"]
                if epc not in present:
                    new_tags.append(tag)
                present[epc] = now

            if new_tags or (now - last_heartbeat >= 30.0):
                res = post_rfid(
                    url,
                    token,
                    {
                        "kind": "seen" if new_tags else "heartbeat",
                        "stationId": station,
                        "stationName": station,
                        "zone": zone,
                        "location": location,
                        "tags": tags,
                    },
                )
                last_heartbeat = now
                if new_tags:
                    print(f"[{time.strftime('%H:%M:%S')}] Arrived: {[t['epc'] for t in new_tags]} -> {res}")

            departed = [epc for epc, last_ts in list(present.items()) if now - last_ts >= absent_s]
            if departed:
                for epc in departed:
                    del present[epc]
                res = post_rfid(
                    url,
                    token,
                    {
                        "kind": "departed",
                        "stationId": station,
                        "epcs": departed,
                    },
                )
                print(f"[{time.strftime('%H:%M:%S')}] Departed: {departed} -> {res}")

            time.sleep(0.35)
    except KeyboardInterrupt:
        print("\nStopped.")
        return 0
    except urllib.error.URLError as exc:
        print(f"Could not reach Neolibrary: {exc}", file=sys.stderr)
        return 1


def main() -> int:
    p = argparse.ArgumentParser(description="SparkFun M7E Hecto UHF RFID bench test and Neolibrary bridge.")
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--bench-test", action="store_true", help="Run the Phase 0 stack/backpack test locally")
    mode.add_argument("--sync", action="store_true", help="Stream live arrivals/departures to Neolibrary")
    mode.add_argument("--sweep", action="store_true", help="5-second shelf sweep sent to Neolibrary")

    p.add_argument("--port", help="USB-C serial device (e.g. /dev/cu.usbserial-0001)")
    p.add_argument("--power", type=int, default=2000, help="Read power in centidBm (500-2700; default 2000 = 20 dBm)")
    p.add_argument("--simulate", action="store_true", help="Run without physical hardware plugged in")
    p.add_argument("--duration", type=float, default=10.0, help="Seconds for --bench-test or --sweep")
    p.add_argument("--expect", type=int, default=0, help="Expected number of tagged books for --bench-test")
    p.add_argument("--absent", type=float, default=8.0, help="Seconds unseen before marking a book departed")
    p.add_argument("--url", help="Neolibrary base URL (e.g. https://your-site.up.railway.app)")
    p.add_argument("--token", help="Neolibrary API token (from Your data -> Agent access)")
    p.add_argument("--station", default="bench-pad", help="Station name (e.g. bench-pad, home-bag-drop)")
    p.add_argument("--zone", default="home", choices=["home", "bag", "work", "other"], help="Zone for this reader")
    p.add_argument("--location", default="Home · Study desk", help="Location label sent to Neolibrary")

    args = p.parse_args()
    if not args.simulate and not args.port:
        p.error("Provide --port /dev/cu.usbserial-... (or pass --simulate to test without hardware).")
    if (args.sync or args.sweep) and (not args.url or not args.token):
        p.error("--sync and --sweep require --url and --token.")

    reader: Any = SimulatedReader() if args.simulate else ThingMagicSerialReader(args.port, power_cdbm=args.power)
    try:
        if args.bench_test:
            return run_bench_test(reader, args.duration, args.expect)
        if args.sweep:
            return run_sweep(reader, args.url, args.token, args.zone, args.location, args.station, args.duration)
        return run_sync(reader, args.url, args.token, args.zone, args.location, args.station, args.absent)
    finally:
        reader.close()


if __name__ == "__main__":
    raise SystemExit(main())
