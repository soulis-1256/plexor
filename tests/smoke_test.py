#!/usr/bin/env python3
"""
QGuard End-to-End Live QEMU Verification Suite

Tests against real QEMU + OVMF UEFI + Intel i6300esb PCI hardware watchdog:
  Test 1: Healthy Slot A boot from raw GPT IFS_A + GPT-GUID-resolved ROOT_A mount
  Test 2: Broken/hanging Slot B (raw IFS_B) -> real i6300esb WDT reset -> automatic rollback to Slot A
  Test 3: Healthy Slot A -> Slot B trial -> QNX commit & WDT disarm -> survives past WDT timeout
  Test 4: Corrupt/garbage raw IFS_B -> UEFI PE32+ validation fails closed -> WDT reset -> rollback to Slot A
"""

import os
import select
import shutil
import struct
import subprocess
import sys
import time
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")
META_TOOL = os.path.join(BUILD, "qguard-meta")

if os.environ.get("QGUARD_IN_DOCKER") != "1":
    sys.exit("ERROR: smoke_test.py must run inside the QGuard Docker container (use 'make smoke').")

OVMF_CODE = os.environ.get("OVMF_CODE", "/usr/share/OVMF/OVMF_CODE_4M.fd")
OVMF_VARS_SRC = os.environ.get("OVMF_VARS_SRC", "/usr/share/OVMF/OVMF_VARS_4M.fd")
IFS_B_PART_GUID = uuid.UUID("51475244-4D45-5441-5041-525400000004").bytes_le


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


def run_qemu_until(disk_img: str, markers: list[str], timeout_sec: float,
                   hold_after_sec: float = 0.0, forbid_after: str | None = None) -> str:
    vars_copy = disk_img + ".ovmf_vars.fd"
    shutil.copyfile(OVMF_VARS_SRC, vars_copy)

    cmd = [
        "qemu-system-x86_64",
        "-machine", "q35",
        "-smp", "2",
        "-m", "512M",
        "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF_CODE}",
        "-drive", f"if=pflash,format=raw,file={vars_copy}",
        "-drive", f"file={disk_img},format=raw,if=none,id=disk0",
        "-device", "ide-hd,drive=disk0,bus=ide.0",
        "-netdev", "user,id=net0",
        "-device", "virtio-net-pci,netdev=net0",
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
                if hold_after_sec <= 0.0:
                    break
                if forbid_after:
                    after_text = full_text[full_text.rfind(markers[-1]):]
                    if forbid_after in after_text:
                        raise AssertionError(f"Forbidden marker '{forbid_after}' appeared during hold window!\n{full_text}")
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


def test_1_healthy_slot_a() -> None:
    print("\n=== TEST 1: Healthy Slot A Cold Boot (Raw IFS_A + GPT-Resolved ROOT_A) ===")
    disk = os.path.join(BUILD, "test1-slot-a.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-hang.img"), disk)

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
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=30.0,
    )
    print("  PASS: UEFI booted raw IFS_A, GPT-resolved ROOT_A (/dev/hd0.qnx6.4), QNX healthy!")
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
    print("\n=== TEST 3: Healthy Slot A -> Raw IFS_B Trial -> QNX Commit & WDT Disarm ===")
    disk = os.path.join(BUILD, "test3-commit-b.img")
    shutil.copyfile(os.path.join(BUILD, "qguard-disk-good.img"), disk)

    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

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
            "COMMITTED Slot B",
            "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hold_after_sec=8.0,
        forbid_after="[QGUARD-UEFI]",
    )
    with open(os.path.join(BUILD, "test3.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print("  PASS: Raw IFS_B mounted GPT-resolved ROOT_B (VERSION=2.0.0), committed & disarmed WDT!")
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


def main() -> int:
    try:
        test_1_healthy_slot_a()
        test_2_hanging_slot_b_wdt_rollback()
        test_3_healthy_slot_b_trial_commit()
        test_4_corrupt_raw_ifs_b_rollback()
        print("\nALL 4 LIVE QEMU VERIFICATION TESTS PASSED!")
        return 0
    except Exception as exc:
        print(f"\nTEST FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
