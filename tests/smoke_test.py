#!/usr/bin/env python3
"""
QGuard End-to-End Live QEMU Verification Suite

Tests against real QEMU + OVMF UEFI + Intel i6300esb PCI hardware watchdog + VirtIO NIC:
  Test 1: Healthy Slot A boot from raw GPT IFS_A + GPT-GUID-resolved ROOT_A + io-sock/DHCP + live TCP /status
  Test 2: Broken/hanging Slot B (raw IFS_B) -> real i6300esb WDT reset -> automatic rollback to Slot A
  Test 3: Healthy Slot A -> raw IFS_B trial -> QNX commit & WDT disarm -> live TCP /status confirms Slot B v2.0.0
  Test 4: Corrupt/garbage raw IFS_B -> UEFI PE32+ validation fails closed -> WDT reset -> rollback to Slot A
  Test 5: Live QNX io-sock + VirtIO NIC + DHCP + Host<->Guest TCP/HTTP contract & gateway ping verification
"""

import json
import os
import select
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")
META_TOOL = os.path.join(BUILD, "qguard-meta")

if os.environ.get("QGUARD_IN_DOCKER") != "1":
    sys.exit("ERROR: smoke_test.py must run inside the QGuard Docker container (use 'make smoke').")

OVMF_CODE = os.environ.get("OVMF_CODE", "/usr/share/OVMF/OVMF_CODE_4M.fd")
OVMF_VARS_SRC = os.environ.get("OVMF_VARS_SRC", "/usr/share/OVMF/OVMF_VARS_4M.fd")
IFS_B_PART_GUID = uuid.UUID("51475244-4D45-5441-5041-525400000004").bytes_le


def alloc_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_request(port: int, path: str, method: str = "GET", timeout: float = 5.0) -> tuple[int, dict]:
    url = f"http://127.0.0.1:{port}{path}"
    req = urllib.request.Request(url, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def find_gpt_part_offset(disk_img: str, part_guid: bytes) -> int:
    with open(disk_img, "rb") as f:
        f.seek(512)
        hdr = f.read(512)
        assert hdr[:8] == b"EFI PART"
        entries_lba, num_entries, entry_size = struct.unpack_from("<QII", hdr, 72)
        f.seek(entries_lba * 512)
        table = f.read(num_entries * entry_size)
        for i in range(num_entries):
            ent = table[i * entry_size:(i + 1) * entry_size]
            if ent[16:32] == part_guid:
                first_lba = struct.unpack_from("<Q", ent, 32)[0]
                return first_lba * 512
    raise RuntimeError("Partition GUID not found in GPT")


def run_qemu_until(
    disk_img: str,
    markers: list[str],
    timeout_sec: float,
    hold_after_sec: float = 0.0,
    forbid_after: str | None = None,
    hostfwd_port: int | None = None,
    on_ready=None,
) -> str:
    vars_copy = disk_img + ".ovmf_vars.fd"
    shutil.copyfile(OVMF_VARS_SRC, vars_copy)

    netdev_arg = "user,id=net0"
    if hostfwd_port is not None:
        netdev_arg += f",hostfwd=tcp:127.0.0.1:{hostfwd_port}-:8080"

    cmd = [
        "qemu-system-x86_64",
        "-machine", "q35",
        "-smp", "2",
        "-m", "512M",
        "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF_CODE}",
        "-drive", f"if=pflash,format=raw,file={vars_copy}",
        "-drive", f"file={disk_img},format=raw,if=none,id=disk0",
        "-device", "ide-hd,drive=disk0,bus=ide.0",
        "-netdev", netdev_arg,
        "-device", "virtio-net-pci,netdev=net0",
        "-object", "rng-random,filename=/dev/urandom,id=rng0",
        "-device", "virtio-rng-pci,rng=rng0",
        "-device", "i6300esb",
        "-action", "watchdog=reset",
        "-nographic",
        "-serial", "stdio",
        "-monitor", "none",
    ]
    if os.access("/dev/kvm", os.W_OK):
        cmd[1:1] = ["-enable-kvm", "-cpu", "host"]
    else:
        cmd[1:1] = ["-cpu", "max"]

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,
    )

    out_chunks: list[bytes] = []
    full_text = ""
    found_idx = 0
    matched_time = None
    on_ready_ran = False
    deadline = time.monotonic() + timeout_sec

    try:
        while time.monotonic() < deadline:
            rlist, _, _ = select.select([proc.stdout], [], [], 0.2)
            if rlist:
                chunk = os.read(proc.stdout.fileno(), 4096)
                if not chunk:
                    break
                out_chunks.append(chunk)
                full_text = b"".join(out_chunks).decode("utf-8", errors="replace")

                while found_idx < len(markers) and markers[found_idx] in full_text:
                    found_idx += 1
                    if found_idx == len(markers):
                        matched_time = time.monotonic()

            if matched_time is not None:
                if on_ready is not None and not on_ready_ran:
                    on_ready_ran = True
                    extra = on_ready(proc, hostfwd_port)
                    if extra:
                        full_text += extra
                if hold_after_sec <= 0.0:
                    break
                if forbid_after:
                    after_text = full_text[full_text.rfind(markers[-1]):]
                    if forbid_after in after_text:
                        raise AssertionError(
                            f"Forbidden marker '{forbid_after}' appeared during hold window!\n{full_text}"
                        )
                if time.monotonic() - matched_time >= hold_after_sec:
                    break
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        if os.path.exists(vars_copy):
            os.remove(vars_copy)

    if found_idx < len(markers):
        raise AssertionError(
            f"Timed out waiting for marker #{found_idx + 1}: {markers[found_idx]!r}\n"
            f"--- SERIAL LOG ---\n{full_text}\n--- END LOG ---"
        )
    return full_text


def read_serial_until(proc: subprocess.Popen, marker: str, timeout_sec: float) -> str:
    chunks: list[bytes] = []
    text = ""
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        rlist, _, _ = select.select([proc.stdout], [], [], 0.2)
        if rlist:
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk:
                break
            chunks.append(chunk)
            text = b"".join(chunks).decode("utf-8", errors="replace")
            if marker in text:
                return text
    raise AssertionError(f"Timed out waiting for serial marker {marker!r}\n--- OUTPUT ---\n{text}")


def test_1_healthy_slot_a() -> None:
    print("\n=== TEST 1: Healthy Slot A Cold Boot (Raw IFS_A + GPT ROOT_A + io-sock/DHCP + TCP /status) ===")
    disk = os.path.join(BUILD, "test1-slot-a.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-hang.img"), disk)
    port = alloc_free_port()

    def check_status(_proc, p: int) -> str:
        code, body = http_request(p, "/status")
        assert code == 200, f"Expected HTTP 200, got {code}: {body}"
        assert body["running_slot"] == "A", body
        assert body["version"] == "1.0.0", body
        assert body["meta"]["active_slot"] == "A", body
        assert body["meta"]["state"] == "CONFIRMED", body
        assert body["watchdog"]["available"] is True, body
        assert body["watchdog"]["driver"] == "i6300esb", body
        assert body["watchdog"]["enabled"] is False, body
        print(f"  HTTP GET /status OK (127.0.0.1:{p} -> QNX :8080): slot={body['running_slot']} v{body['version']} seq={body['meta']['seq']}")
        return ""

    log = run_qemu_until(
        disk,
        markers=[
            "[QGUARD-UEFI] QNX 8.0 A/B Boot Switcher",
            "i6300esb PCI watchdog detected",
            "STATE=CONFIRMED -> booting Slot A",
            "Chainloading raw GPT partition IFS_A",
            "Loaded raw IFS PE32+",
            "[QNX-SLOT-A] Booting QNX Neutrino 8.0",
            "GPT-resolved ROOT_A -> /dev/hd0.qnx6.4",
            "SLOT=A",
            "VERSION=1.0.0",
            "inet 10.0.2.15",
            "[qguardd] Listening on 0.0.0.0:8080",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hostfwd_port=port,
        on_ready=check_status,
    )
    print("  PASS: UEFI booted raw IFS_A, GPT-resolved ROOT_A, DHCP 10.0.2.15, live TCP /status verified!")
    with open(os.path.join(BUILD, "test1.log"), "w") as f:
        f.write(log)


def test_2_hanging_slot_b_wdt_rollback() -> None:
    print("\n=== TEST 2: Broken/Hanging Slot B (Raw IFS_B) -> Real i6300esb WDT Reset -> Auto-Rollback ===")
    disk = os.path.join(BUILD, "test2-rollback.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-hang.img"), disk)

    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

    t0 = time.monotonic()
    log = run_qemu_until(
        disk,
        markers=[
            "STATE=TRIAL -> booting Slot B",
            "Armed i6300esb hardware watchdog (6s) BEFORE QNX chainload",
            "Chainloading raw GPT partition IFS_B",
            "[QNX-SLOT-B-HANG] Booted broken Slot B trial image!",
            "PREVIOUS BOOT TRIGGERED WDT RESET!",
            "TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT A (rollback_count=1)",
            "Chainloading raw GPT partition IFS_A",
            "[QNX-SLOT-A] Booting QNX Neutrino 8.0",
            "SLOT=A",
            "inet 10.0.2.15",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=45.0,
    )
    elapsed = time.monotonic() - t0
    with open(os.path.join(BUILD, "test2.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print(f"  PASS in {elapsed:.1f}s! Hardware WDT reset broken Slot B -> UEFI rolled back to raw IFS_A!")
    print(dump.strip())
    assert "active=A" in dump and "rollbacks=1" in dump and "state=CONFIRMED" in dump


def test_3_healthy_slot_b_trial_commit() -> None:
    print("\n=== TEST 3: Healthy Slot A -> Raw IFS_B Trial -> QNX Commit & WDT Disarm + TCP /status ===")
    disk = os.path.join(BUILD, "test3-commit-b.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-good.img"), disk)
    port = alloc_free_port()

    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

    def check_slot_b_status(_proc, p: int) -> str:
        code, body = http_request(p, "/status")
        assert code == 200, f"Expected HTTP 200, got {code}: {body}"
        assert body["running_slot"] == "B", body
        assert body["version"] == "2.0.0", body
        assert body["meta"]["active_slot"] == "B", body
        assert body["meta"]["state"] == "CONFIRMED", body
        assert body["watchdog"]["enabled"] is False, body
        print(f"  HTTP GET /status OK on Slot B: v{body['version']} state={body['meta']['state']} wdt_enabled={body['watchdog']['enabled']}")
        return ""

    log = run_qemu_until(
        disk,
        markers=[
            "STATE=TRIAL -> booting Slot B",
            "Armed i6300esb hardware watchdog (6s) BEFORE QNX chainload",
            "Chainloading raw GPT partition IFS_B",
            "[QNX-SLOT-B] Booting QNX Neutrino 8.0",
            "GPT-resolved ROOT_B -> /dev/hd0.qnx6.5",
            "SLOT=B",
            "VERSION=2.0.0",
            "inet 10.0.2.15",
            "[qguardd] Listening on 0.0.0.0:8080",
            "COMMITTED Slot B",
            "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hold_after_sec=8.0,
        forbid_after="[QGUARD-UEFI]",
        hostfwd_port=port,
        on_ready=check_slot_b_status,
    )
    with open(os.path.join(BUILD, "test3.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print("  PASS: Raw IFS_B mounted GPT-resolved ROOT_B (VERSION=2.0.0), committed, disarmed WDT & served TCP /status!")
    print(dump.strip())
    assert "active=B" in dump and "state=CONFIRMED" in dump


def test_4_corrupt_raw_ifs_b_rollback() -> None:
    print("\n=== TEST 4: Corrupt/Dead-on-Arrival Raw IFS_B -> UEFI Fails Closed -> WDT Rollback to Slot A ===")
    disk = os.path.join(BUILD, "test4-corrupt-ifs.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-good.img"), disk)

    # Corrupt the PE32+ header of raw IFS_B partition (simulates dead-on-arrival boot image)
    ifs_b_off = find_gpt_part_offset(disk, IFS_B_PART_GUID)
    with open(disk, "r+b") as f:
        f.seek(ifs_b_off)
        f.write(b"\xDE\xAD\xBE\xEF" * 1024)

    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

    t0 = time.monotonic()
    log = run_qemu_until(
        disk,
        markers=[
            "STATE=TRIAL -> booting Slot B",
            "Armed i6300esb hardware watchdog (6s) BEFORE QNX chainload",
            "Raw IFS partition does not contain a valid PE32+ x86_64 image!",
            "Halting for hardware watchdog reset -> automatic rollback",
            "PREVIOUS BOOT TRIGGERED WDT RESET!",
            "TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT A (rollback_count=1)",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=45.0,
    )
    elapsed = time.monotonic() - t0
    with open(os.path.join(BUILD, "test4.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print(f"  PASS in {elapsed:.1f}s! Corrupt raw IFS_B caught in UEFI -> WDT reset -> automatic rollback to Slot A!")
    print(dump.strip())
    assert "active=A" in dump and "rollbacks=1" in dump and "state=CONFIRMED" in dump


def test_5_host_guest_networking_and_http_contract() -> None:
    print("\n=== TEST 5: Live Host<->Guest TCP/HTTP Contract & QNX Gateway Reachability ===")
    disk = os.path.join(BUILD, "test5-net.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-good.img"), disk)
    port = alloc_free_port()

    def verify_network(proc: subprocess.Popen, p: int) -> str:
        # 1. Host -> Guest TCP HTTP /health
        code, health = http_request(p, "/health")
        assert code == 200 and health == {"ok": True}, f"Unexpected /health: {code} {health}"

        # 2. Host -> Guest TCP HTTP /status (full ping-pong copy & WDT telemetry)
        code, st = http_request(p, "/status")
        assert code == 200, f"Unexpected /status: {code} {st}"
        assert st["running_slot"] == "A" and st["version"] == "1.0.0", st
        assert len(st["meta"]["copies"]) == 2, st
        assert st["meta"]["copies"][st["meta"]["active_copy"]]["valid"] is True, st
        assert st["watchdog"]["driver"] == "i6300esb", st

        # 3. Fail-closed HTTP error handling (404 & 405)
        code404, err404 = http_request(p, "/does-not-exist")
        assert code404 == 404 and err404.get("error") == "not_found", (code404, err404)
        code405, err405 = http_request(p, "/status", method="DELETE")
        assert code405 == 405 and err405.get("error") == "method_not_allowed", (code405, err405)

        # 4. Guest -> Host/Gateway ICMP ping via live QNX shell.
        # Match actual ping statistics line (cannot match echoed command input).
        assert proc.stdin is not None
        proc.stdin.write(b"ping -c 1 10.0.2.2\n")
        proc.stdin.flush()
        out = read_serial_until(proc, "1 packets transmitted, 1 packets received", timeout_sec=10.0)
        assert "64 bytes from 10.0.2.2" in out, out
        print(f"  Verified HTTP 200 /health, 200 /status, 404, 405 over TCP 127.0.0.1:{p} AND guest ping -> 10.0.2.2!")
        return out

    log = run_qemu_until(
        disk,
        markers=[
            "inet 10.0.2.15",
            "[qguardd] Listening on 0.0.0.0:8080",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hostfwd_port=port,
        on_ready=verify_network,
    )
    with open(os.path.join(BUILD, "test5.log"), "w") as f:
        f.write(log)
    print("  PASS: Full bidirectional Host<->Guest QNX 8.0 networking verified live!")


def main() -> int:
    try:
        test_1_healthy_slot_a()
        test_2_hanging_slot_b_wdt_rollback()
        test_3_healthy_slot_b_trial_commit()
        test_4_corrupt_raw_ifs_b_rollback()
        test_5_host_guest_networking_and_http_contract()
        print("\nALL 5 LIVE QEMU VERIFICATION TESTS PASSED!")
        return 0
    except Exception as exc:
        print(f"\nTEST FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
