#!/usr/bin/env python3
"""
Milestone 0 End-to-End QEMU Live Verification Suite

Tests against real QEMU + OVMF UEFI + Intel i6300esb PCI hardware watchdog:
  Test 1: Healthy Slot A boot + ROOT_A mount verification
  Test 2: Broken/hanging Slot B -> real i6300esb hardware reset -> automatic rollback to Slot A
  Test 3: Healthy Slot A -> Slot B trial -> QNX userspace commit & WDT disarm -> stays alive past WDT timeout
"""

import os
import select
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")
META_TOOL = os.path.join(BUILD, "qota_meta_tool")


def _find_ovmf(env_var: str, candidates: list[str]) -> str:
    override = os.environ.get(env_var)
    if override and os.path.isfile(override):
        return override
    for path in candidates:
        if os.path.isfile(path):
            return path
    raise FileNotFoundError(f"Could not find {env_var}; tried: {candidates}")


OVMF_CODE = _find_ovmf("OVMF_CODE", [
    "/usr/share/edk2/x64/OVMF_CODE.4m.fd",
    "/usr/share/OVMF/OVMF_CODE_4M.fd",
    "/usr/share/OVMF/OVMF_CODE.fd",
    "/usr/share/edk2/ovmf/OVMF_CODE.fd",
])
OVMF_VARS_SRC = _find_ovmf("OVMF_VARS_SRC", [
    "/usr/share/edk2/x64/OVMF_VARS.4m.fd",
    "/usr/share/OVMF/OVMF_VARS_4M.fd",
    "/usr/share/OVMF/OVMF_VARS.fd",
    "/usr/share/edk2/ovmf/OVMF_VARS.fd",
])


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
    print("\n=== TEST 1: Healthy Slot A Cold Boot + ROOT_A Verification ===")
    disk = os.path.join(BUILD, "test1-slot-a.img")
    shutil.copyfile(os.path.join(BUILD, "qota-disk-hang.img"), disk)

    log = run_qemu_until(
        disk,
        markers=[
            "[QOTA-UEFI] QNX 8.0 A/B Boot Switcher",
            "i6300esb PCI watchdog detected",
            "STATE=CONFIRMED -> booting Slot A",
            "[QNX-SLOT-A] Booting QNX Neutrino 8.0",
            "SLOT=A",
            "VERSION=1.0.0",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=30.0,
    )
    print("  PASS: UEFI booted Slot A, mounted ROOT_A (SLOT=A VERSION=1.0.0), QNX healthy!")
    with open(os.path.join(BUILD, "test1.log"), "w") as f:
        f.write(log)


def test_2_hanging_slot_b_wdt_rollback() -> None:
    print("\n=== TEST 2: Broken/Hanging Slot B -> Real i6300esb WDT Reset -> Auto-Rollback to Slot A ===")
    disk = os.path.join(BUILD, "test2-rollback.img")
    shutil.copyfile(os.path.join(BUILD, "qota-disk-hang.img"), disk)

    # Arm Trial Slot B with tries=1 and 6s hardware watchdog timeout
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

    t0 = time.monotonic()
    log = run_qemu_until(
        disk,
        markers=[
            "STATE=TRIAL -> booting Slot B",
            "Armed i6300esb hardware watchdog (6s) BEFORE QNX chainload",
            "[QNX-SLOT-B-HANG] Booted broken Slot B trial image!",
            "PREVIOUS BOOT TRIGGERED WDT RESET!",
            "TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT A (rollback_count=1)",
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
    print(f"  PASS in {elapsed:.1f}s! Hardware WDT reset broken Slot B -> UEFI rolled back -> Slot A healthy!")
    print(dump.strip())
    assert "active=A" in dump and "rollbacks=1" in dump and "state=CONFIRMED" in dump


def test_3_healthy_slot_b_trial_commit() -> None:
    print("\n=== TEST 3: Healthy Slot A -> Slot B Trial -> QNX Commit & WDT Disarm ===")
    disk = os.path.join(BUILD, "test3-commit-b.img")
    shutil.copyfile(os.path.join(BUILD, "qota-disk-good.img"), disk)

    # Arm Trial Slot B with tries=1 and 6s WDT; hold 8s AFTER healthy boot to prove WDT was truly disarmed!
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)

    log = run_qemu_until(
        disk,
        markers=[
            "STATE=TRIAL -> booting Slot B",
            "Armed i6300esb hardware watchdog (6s) BEFORE QNX chainload",
            "[QNX-SLOT-B] Booting QNX Neutrino 8.0",
            "SLOT=B",
            "VERSION=2.0.0",
            "COMMITTED Slot B",
            "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hold_after_sec=8.0,
        forbid_after="[QOTA-UEFI]",
    )
    with open(os.path.join(BUILD, "test3.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print("  PASS: Slot B mounted ROOT_B (VERSION=2.0.0), committed ping-pong metadata, disarmed WDT (survived 8s hold > 6s WDT)!")
    print(dump.strip())
    assert "active=B" in dump and "state=CONFIRMED" in dump


def main() -> int:
    try:
        test_1_healthy_slot_a()
        test_2_hanging_slot_b_wdt_rollback()
        test_3_healthy_slot_b_trial_commit()
        print("\nALL 3 MILESTONE 0 LIVE QEMU TESTS PASSED!")
        return 0
    except Exception as exc:
        print(f"\nTEST FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
