#!/usr/bin/env python3
"""
Plexor End-to-End Live QEMU Verification Suite

Tests against real QEMU + OVMF UEFI + emulated Intel i6300esb PCI watchdog + VirtIO NIC:
  Test 1: Healthy Slot A cold boot (raw IFS_A, GPT ROOT_A, io-sock/DHCP, TCP /status)
  Test 2: Hanging Slot B (raw IFS_B) -> real i6300esb WDT reset -> auto-rollback to Slot A
  Test 3: Healthy Slot A -> raw IFS_B trial -> QNX commit & WDT disarm + TCP /status (v2.0.0)
  Test 4: Corrupt raw IFS_B -> UEFI PE32+ validation fails closed -> WDT reset -> rollback to Slot A
  Test 5: Live bidirectional Host<->Guest TCP/HTTP contract, native QNX /dev/ota/status & gateway ping
  Test 6: Live tampered Ed25519 signature (403, zero disk writes) & tampered payload SHA-256 (422) rejection
  Test 7: Live full-OS A->B OTA over TCP (IFS+ROOT v2.0.0) -> sysmgr_reboot -> commit -> downgrade reject (409)
  Test 8: Live TCP OTA of signed stalled boot image -> sysmgr_reboot -> real i6300esb WDT reset -> rollback to Slot A
  Test 9: Real mid-flash SIGKILL power-cut survival (partial ROOT_B overwrite -> clean Slot A recovery)
  Test 10: Live TCP OTA of full-boot OS with failing checks.d/ hook -> plexor-verify vetoes commit -> WDT rollback to Slot A
  Test 11: Live bidirectional A->B->A full-OS roundtrip OTA (v1.0.0 -> v2.0.0 -> v3.0.0) + monotonic epoch=2 downgrade rejection (409)
  Test 12: Reject a second install while a trial is pending and preserve the staged images
  Test 13: Recover a torn boot record and stop when both records are invalid
  Test 14: Fall back without attempting a trial if the watchdog is missing
  Test 15: Reject mismatched boot and system versions before starting candidate services
  Test 16: Roll back a trial with a malformed public key even if the PEM labels are intact
"""

import hashlib
import http.client
import json
import os
import select
import shutil
import socket
import struct
import subprocess
import sys
import time
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")
META_TOOL = os.path.join(BUILD, "plexor-meta")

if os.environ.get("PLEXOR_IN_DOCKER") != "1":
    sys.exit("ERROR: smoke_test.py must run inside the Plexor Docker container (use 'make smoke').")

OVMF_CODE = os.environ.get("OVMF_CODE", "/usr/share/OVMF/OVMF_CODE_4M.fd")
OVMF_VARS_SRC = os.environ.get("OVMF_VARS_SRC", "/usr/share/OVMF/OVMF_VARS_4M.fd")
IFS_A_PART_GUID = uuid.UUID("504C5852-4D45-5441-5041-525400000003").bytes_le
ROOT_A_PART_GUID = uuid.UUID("504C5852-4D45-5441-5041-525400000005").bytes_le
ROOT_B_PART_GUID = uuid.UUID("504C5852-4D45-5441-5041-525400000006").bytes_le
IFS_B_PART_GUID = uuid.UUID("504C5852-4D45-5441-5041-525400000004").bytes_le


def alloc_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_request(
    port: int,
    path: str,
    method: str = "GET",
    data: bytes | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.putrequest(method, path)
        conn.putheader("Connection", "close")
        if data is not None:
            conn.putheader("Content-Length", str(len(data)))
            conn.putheader("Content-Type", "application/octet-stream")
        conn.endheaders()

        if data is not None:
            mv = memoryview(data)
            off = 0
            try:
                while off < len(mv):
                    end = min(off + 65536, len(mv))
                    conn.send(mv[off:end])
                    off = end
            except (BrokenPipeError, ConnectionResetError):
                # Server rejected early (e.g. 403/409 after reading 256B header) and half-closed
                pass

        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        return resp.status, json.loads(raw)
    finally:
        conn.close()


def find_gpt_part_range(disk_img: str, part_guid: bytes) -> tuple[int, int]:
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
                first_lba, last_lba = struct.unpack_from("<QQ", ent, 32)
                return first_lba * 512, (last_lba - first_lba + 1) * 512
    raise RuntimeError("Partition GUID not found in GPT")


def sha256_disk_slice(disk_img: str, offset: int, length: int) -> str:
    h = hashlib.sha256()
    with open(disk_img, "rb") as f:
        f.seek(offset)
        rem = length
        while rem > 0:
            chunk = f.read(min(65536, rem))
            if not chunk:
                break
            h.update(chunk)
            rem -= len(chunk)
    return h.hexdigest()


def spawn_qemu(disk_img: str, hostfwd_port: int | None = None, *, watchdog: bool = True) -> tuple[subprocess.Popen, str]:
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
        "-nographic",
        "-serial", "stdio",
        "-monitor", "none",
    ]
    if watchdog:
        cmd.extend(["-device", "i6300esb", "-action", "watchdog=reset"])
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
    return proc, vars_copy


def stop_qemu(proc: subprocess.Popen, vars_copy: str, hard_kill: bool = False) -> None:
    if proc.poll() is None:
        if hard_kill:
            proc.kill()
        else:
            proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
    if os.path.exists(vars_copy):
        os.remove(vars_copy)


def wait_markers(
    proc: subprocess.Popen,
    markers: list[str],
    timeout_sec: float,
    prior_text: str = "",
) -> str:
    chunks: list[bytes] = []
    search_start = len(prior_text)
    full_text = prior_text
    found_idx = 0
    deadline = time.monotonic() + timeout_sec

    while time.monotonic() < deadline:
        rlist, _, _ = select.select([proc.stdout], [], [], 0.2)
        if rlist:
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk:
                break
            chunks.append(chunk)
            new_text = b"".join(chunks).decode("utf-8", errors="replace")
            full_text = prior_text + new_text

            window = full_text[search_start:]
            while found_idx < len(markers) and markers[found_idx] in window:
                pos = window.find(markers[found_idx])
                search_start += pos + len(markers[found_idx])
                window = full_text[search_start:]
                found_idx += 1
            if found_idx == len(markers):
                return full_text

    raise AssertionError(
        f"Timed out waiting for marker #{found_idx + 1}: {markers[found_idx]!r}\n"
        f"--- SERIAL LOG ---\n{full_text}\n--- END LOG ---"
    )


def run_qemu_until(
    disk_img: str,
    markers: list[str],
    timeout_sec: float,
    hold_after_sec: float = 0.0,
    forbid_after: str | None = None,
    hostfwd_port: int | None = None,
    on_ready=None,
) -> str:
    proc, vars_copy = spawn_qemu(disk_img, hostfwd_port=hostfwd_port)
    try:
        full_text = wait_markers(proc, markers, timeout_sec)
        if on_ready is not None:
            extra = on_ready(proc, hostfwd_port)
            if extra:
                full_text += extra

        if hold_after_sec > 0.0:
            end_hold = time.monotonic() + hold_after_sec
            hold_chunks: list[bytes] = []
            while time.monotonic() < end_hold:
                rlist, _, _ = select.select([proc.stdout], [], [], 0.2)
                if rlist:
                    chunk = os.read(proc.stdout.fileno(), 4096)
                    if not chunk:
                        break
                    hold_chunks.append(chunk)
                    hold_text = b"".join(hold_chunks).decode("utf-8", errors="replace")
                    if forbid_after and forbid_after in hold_text:
                        raise AssertionError(
                            f"Forbidden marker '{forbid_after}' appeared during hold window!\n{full_text}{hold_text}"
                        )
            full_text += b"".join(hold_chunks).decode("utf-8", errors="replace")
        return full_text
    finally:
        stop_qemu(proc, vars_copy)


def test_1_healthy_slot_a() -> None:
    print("\n=== TEST 1: Healthy Slot A Cold Boot (Raw IFS_A + GPT ROOT_A + io-sock/DHCP + TCP /status) ===")
    disk = os.path.join(BUILD, "test1-slot-a.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-hang.img"), disk)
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
            "[PLEXOR-UEFI] QNX 8.0 A/B Boot Switcher",
            "i6300esb PCI watchdog detected",
            "STATE=CONFIRMED -> booting Slot A",
            "Chainloading raw GPT partition IFS_A",
            "Loaded raw IFS PE32+",
            "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v1.0.0)",
            "GPT-resolved ROOT_A -> /dev/hd0.qnx6.4",
            "VERSION=1.0.0",
            "inet 10.0.2.15",
            "[plexord] Listening on 0.0.0.0:8080",
            "[plexor-verify] CHECK system_mount: PASS",
            "[plexor-verify] CHECK data_rw: PASS",
            "[plexor-verify] CHECK net_iface: PASS",
            "[plexor-verify] CHECK ota_resmgr: PASS",
            "[plexor-verify] CHECK ota_http: PASS",
            "[plexor-verify] CHECK hook:10-core-devs: PASS",
            "[plexor-verify] ALL CHECKS PASSED -> Slot A CONFIRMED",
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
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-hang.img"), disk)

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
            "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v1.0.0)",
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
    assert "active=A" in dump and "rollbacks=1" in dump and "state=CONFIRMED" in dump


def test_3_healthy_slot_b_trial_commit() -> None:
    print("\n=== TEST 3: Healthy Slot A -> Raw IFS_B Trial -> QNX Commit & WDT Disarm + TCP /status ===")
    disk = os.path.join(BUILD, "test3-commit-b.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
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
            "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v2.0.0)",
            "GPT-resolved ROOT_B -> /dev/hd0.qnx6.5",
            "VERSION=2.0.0",
            "inet 10.0.2.15",
            "[plexord] Listening on 0.0.0.0:8080",
            "[plexor-verify] CHECK hook:10-core-devs: PASS",
            "[plexor-verify] ALL CHECKS PASSED -> COMMITTED Slot B",
            "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hold_after_sec=8.0,
        forbid_after="[PLEXOR-UEFI]",
        hostfwd_port=port,
        on_ready=check_slot_b_status,
    )
    with open(os.path.join(BUILD, "test3.log"), "w") as f:
        f.write(log)

    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    print("  PASS: Raw IFS_B mounted GPT-resolved ROOT_B (VERSION=2.0.0), committed, disarmed WDT & served TCP /status!")
    assert "active=B" in dump and "state=CONFIRMED" in dump


def test_4_corrupt_raw_ifs_b_rollback() -> None:
    print("\n=== TEST 4: Corrupt/Dead-on-Arrival Raw IFS_B -> UEFI Fails Closed -> WDT Rollback to Slot A ===")
    disk = os.path.join(BUILD, "test4-corrupt-ifs.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)

    ifs_b_off, _ = find_gpt_part_range(disk, IFS_B_PART_GUID)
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
    assert "active=A" in dump and "rollbacks=1" in dump and "state=CONFIRMED" in dump


def test_5_host_guest_networking_and_dev_ota() -> None:
    print("\n=== TEST 5: Live Host<->Guest TCP/HTTP Contract, Native /dev/ota/status & Gateway Ping ===")
    disk = os.path.join(BUILD, "test5-net.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
    port = alloc_free_port()

    def verify_network_and_resmgr(proc: subprocess.Popen, p: int) -> str:
        # 1. Host -> Guest TCP HTTP /health, /status, 404, 405
        code, health = http_request(p, "/health")
        assert code == 200 and health == {"ok": True}, (code, health)

        code, st = http_request(p, "/status")
        assert code == 200 and st["running_slot"] == "A" and st["version"] == "1.0.0", (code, st)
        assert len(st["meta"]["copies"]) == 2 and st["watchdog"]["driver"] == "i6300esb", st

        code404, err404 = http_request(p, "/does-not-exist")
        assert code404 == 404 and err404.get("error") == "not_found", (code404, err404)
        code405, err405 = http_request(p, "/status", method="DELETE")
        assert code405 == 405 and err405.get("error") == "method_not_allowed", (code405, err405)

        # Reject duplicate Content-Length smuggling attempt with HTTP 400
        with socket.create_connection(("127.0.0.1", p), timeout=5.0) as s:
            s.sendall(
                b"POST /update HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Length: 256\r\n"
                b"Content-Length: 256\r\n"
                b"Connection: close\r\n\r\n"
            )
            raw_smug = s.recv(4096).decode("utf-8", errors="replace")
            assert raw_smug.startswith("HTTP/1.1 400"), raw_smug

        # 2. Native QNX /dev/ota/status resource manager read via serial shell
        assert proc.stdin is not None
        proc.stdin.write(b"cat /dev/ota/status\n")
        proc.stdin.flush()
        out1 = wait_markers(proc, ['"running_slot":"A"', '"driver":"i6300esb"'], timeout_sec=10.0)

        # 3. Guest -> Host/Gateway ICMP ping
        proc.stdin.write(b"ping -c 1 10.0.2.2\n")
        proc.stdin.flush()
        out2 = wait_markers(proc, ["64 bytes from 10.0.2.2", "1 packets transmitted, 1 packets received"], timeout_sec=10.0)

        # 4. Verify zero resident healthcheck daemon (plexor-verify exited cleanly; plexord running)
        # Split the sentinel string in the command so serial TTY echo does not trigger early match.
        proc.stdin.write(b"pidin -F '%n'; echo __PIDIN_\"END\"__\n")
        proc.stdin.flush()
        out3 = wait_markers(proc, ["__PIDIN_END__"], timeout_sec=10.0)
        pidin_body = out3.split("__PIDIN_END__")[0]
        assert "plexord" in pidin_body, f"Expected plexord in pidin output:\n{pidin_body}"
        assert "plexor-verify" not in pidin_body, f"plexor-verify should have exited (one-shot), found in:\n{pidin_body}"

        print(f"  Verified HTTP 200/404/405 over TCP 127.0.0.1:{p}, native QNX /dev/ota/status JSON, ping -> 10.0.2.2, and zero resident verifier daemon!")
        return out1 + out2 + out3

    log = run_qemu_until(
        disk,
        markers=[
            "inet 10.0.2.15",
            "[plexord] Listening on 0.0.0.0:8080",
            "[plexor-verify] CHECK system_mount: PASS",
            "[plexor-verify] CHECK data_rw: PASS",
            "[plexor-verify] CHECK net_iface: PASS",
            "[plexor-verify] CHECK ota_resmgr: PASS",
            "[plexor-verify] CHECK ota_http: PASS",
            "[plexor-verify] CHECK hook:10-core-devs: PASS",
            "[plexor-verify] ALL CHECKS PASSED -> Slot A CONFIRMED",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hostfwd_port=port,
        on_ready=verify_network_and_resmgr,
    )
    with open(os.path.join(BUILD, "test5.log"), "w") as f:
        f.write(log)
    print("  PASS: Full Host<->Guest networking and native QNX /dev/ota resource manager verified live!")


def test_6_tampered_bundle_rejection() -> None:
    print("\n=== TEST 6: Live Tampered Ed25519 Signature (403) & Payload SHA-256 Mismatch (422) Rejection ===")
    disk = os.path.join(BUILD, "test6-tamper.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    ifs_b_off, ifs_b_len = find_gpt_part_range(disk, IFS_B_PART_GUID)
    ifs_b_hash_before = sha256_disk_slice(disk, ifs_b_off, ifs_b_len)
    port = alloc_free_port()

    with open(os.path.join(BUILD, "update-v2-hang.pxb"), "rb") as f:
        valid_small_bundle = f.read()

    # 6a. Flip a byte in the Ed25519 signature (byte 200 inside [192..255])
    bad_sig_bundle = bytearray(valid_small_bundle)
    bad_sig_bundle[200] ^= 0xFF

    # 6b. Keep Ed25519 signature intact, flip a byte inside IFS payload (byte 512)
    bad_payload_bundle = bytearray(valid_small_bundle)
    bad_payload_bundle[512] ^= 0xFF

    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        log = wait_markers(
            proc,
            ["inet 10.0.2.15", "[plexord] Listening on 0.0.0.0:8080", "[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        # Missing ROOT must be rejected at the header gate, even before signature checks.
        partial = bytearray(valid_small_bundle[:256])
        struct.pack_into("<I", partial, 56, 0)
        code, result = http_request(port, "/update", method="POST", data=bytes(partial))
        assert code == 400 and result["error"] == "invalid_bundle_header", (code, result)

        # 6a: Tampered signature MUST be rejected with 403 BEFORE writing disk
        code, body = http_request(port, "/update", method="POST", data=bytes(bad_sig_bundle))
        assert code == 403 and body.get("error") == "invalid_ed25519_signature", (code, body)
        code_s, st = http_request(port, "/status")
        assert code_s == 200 and st["meta"]["seq"] == 1 and st["meta"]["state"] == "CONFIRMED", st
        print(f"  6a PASS: Tampered Ed25519 signature rejected with HTTP {code} ({body['error']}), seq still 1")

        # Verify zero sectors of IFS_B were modified after 403 rejection
        assert sha256_disk_slice(disk, ifs_b_off, ifs_b_len) == ifs_b_hash_before, "IFS_B modified despite 403!"

        # 6b: Tampered payload after valid header MUST fail SHA-256 check with 422 without changing PLEXOR_META
        code2, body2 = http_request(port, "/update", method="POST", data=bytes(bad_payload_bundle))
        assert code2 == 422 and body2.get("error") == "ifs_sha256_mismatch", (code2, body2)
        code_s2, st2 = http_request(port, "/status")
        assert code_s2 == 200 and st2["meta"]["seq"] == 1 and st2["meta"]["state"] == "CONFIRMED", st2
        print(f"  6b PASS: Tampered payload rejected with HTTP {code2} ({body2['error']}), PLEXOR_META untouched (seq=1)")

        with open(os.path.join(BUILD, "test6.log"), "w") as f:
            f.write(log)
    finally:
        stop_qemu(proc, vars_copy)


def test_7_live_ota_a_to_b_and_downgrade_rejection() -> None:
    print("\n=== TEST 7: Live Full-OS A->B OTA over TCP (v1.0.0 -> v2.0.0) + Anti-Downgrade Rejection (409) ===")
    disk = os.path.join(BUILD, "test7-live-ota.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    port = alloc_free_port()

    with open(os.path.join(BUILD, "update-v2.0.0.pxb"), "rb") as f:
        v2_bundle = f.read()
    with open(os.path.join(BUILD, "update-v1-downgrade.pxb"), "rb") as f:
        v1_downgrade_bundle = f.read()

    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        t0 = time.monotonic()
        log = wait_markers(
            proc,
            ["[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v1.0.0)", "[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        # Confirm starting on Slot A v1.0.0 epoch=1
        c0, s0 = http_request(port, "/status")
        assert c0 == 200 and s0["running_slot"] == "A" and s0["version"] == "1.0.0" and s0["meta"]["min_epoch"] == 1, s0

        # Stream full signed v2.0.0 bundle (IFS + ROOT) over TCP and trigger reboot
        c_up, up_body = http_request(port, "/update?reboot=1", method="POST", data=v2_bundle, timeout=60.0)
        assert c_up == 200 and up_body.get("ok") is True, (c_up, up_body)
        assert up_body["staged_slot"] == "B" and up_body["version"] == "2.0.0" and up_body["epoch"] == 2, up_body
        print(f"  Streamed {len(v2_bundle)} bytes over TCP -> HTTP 200 staged_slot=B epoch=2; waiting for live reboot...")

        # Watch live QNX reboot -> UEFI TRIAL arm WDT -> newly flashed Slot B v2.0.0 -> commit!
        log = wait_markers(
            proc,
            [
                "STATE=TRIAL -> booting Slot B",
                "Armed i6300esb hardware watchdog (8s) BEFORE QNX chainload",
                "Chainloading raw GPT partition IFS_B",
                "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v2.0.0)",
                "GPT-resolved ROOT_B -> /dev/hd0.qnx6.5",
                "VERSION=2.0.0",
                "COMMITTED Slot B",
                "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
            ],
            timeout_sec=45.0,
            prior_text=log,
        )

        # Verify live /status on newly booted Slot B v2.0.0 with min_epoch advanced to 2
        c1, s1 = http_request(port, "/status")
        assert c1 == 200 and s1["running_slot"] == "B" and s1["version"] == "2.0.0", s1
        assert s1["meta"]["active_slot"] == "B" and s1["meta"]["state"] == "CONFIRMED", s1
        assert s1["meta"]["min_epoch"] == 2 and s1["watchdog"]["enabled"] is False, s1
        print(f"  Live A->B upgrade confirmed in {time.monotonic() - t0:.1f}s! Slot B v2.0.0 CONFIRMED, min_epoch=2")

        # Anti-downgrade test: validly signed v1.0.0 (epoch=1 < min_epoch=2) MUST be rejected with 409!
        c_dg, dg_body = http_request(port, "/update", method="POST", data=v1_downgrade_bundle, timeout=30.0)
        assert c_dg == 409 and "downgrade_rejected" in dg_body.get("error", ""), (c_dg, dg_body)
        c2, s2 = http_request(port, "/status")
        assert c2 == 200 and s2["meta"]["active_slot"] == "B" and s2["meta"]["state"] == "CONFIRMED", s2
        print(f"  Anti-downgrade PASS: signed epoch=1 bundle rejected with HTTP {c_dg} ({dg_body['error']})")

        with open(os.path.join(BUILD, "test7.log"), "w") as f:
            f.write(log)
    finally:
        stop_qemu(proc, vars_copy)


def test_8_live_ota_boot_stall_wdt_rollback() -> None:
    print("\n=== TEST 8: Live TCP OTA of Signed Stalled Boot Image -> WDT Reset -> Auto-Rollback to Slot A ===")
    disk = os.path.join(BUILD, "test8-ota-hang.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    port = alloc_free_port()

    with open(os.path.join(BUILD, "update-v2-hang.pxb"), "rb") as f:
        hang_bundle = f.read()

    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        t0 = time.monotonic()
        log = wait_markers(
            proc,
            ["[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        c_up, up_body = http_request(port, "/update?reboot=1", method="POST", data=hang_bundle, timeout=30.0)
        assert c_up == 200 and up_body["staged_slot"] == "B", (c_up, up_body)

        log = wait_markers(
            proc,
            [
                "STATE=TRIAL -> booting Slot B",
                "Armed i6300esb hardware watchdog (8s) BEFORE QNX chainload",
                "[QNX-SLOT-B-HANG] Booted broken Slot B trial image!",
                "PREVIOUS BOOT TRIGGERED WDT RESET!",
                "TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT A (rollback_count=1)",
                "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
            ],
            timeout_sec=50.0,
            prior_text=log,
        )

        c_after, st_after = http_request(port, "/status")
        assert c_after == 200 and st_after["running_slot"] == "A" and st_after["version"] == "1.0.0", st_after
        assert st_after["meta"]["rollback_count"] == 1 and st_after["meta"]["state"] == "CONFIRMED", st_after
        print(f"  PASS in {time.monotonic() - t0:.1f}s! Bad OTA rolled back via hardware WDT -> Slot A v1.0.0 live!")

        with open(os.path.join(BUILD, "test8.log"), "w") as f:
            f.write(log)
    finally:
        stop_qemu(proc, vars_copy)


def test_9_mid_flash_sigkill_power_cut_recovery() -> None:
    print("\n=== TEST 9: Real Mid-Flash SIGKILL Power-Cut Survival & Clean Slot A Recovery ===")
    disk = os.path.join(BUILD, "test9-powercut.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    ifs_b_off, ifs_b_len = find_gpt_part_range(disk, IFS_B_PART_GUID)
    root_off, root_len = find_gpt_part_range(disk, ROOT_B_PART_GUID)
    active_ranges = [find_gpt_part_range(disk, guid) for guid in (IFS_A_PART_GUID, ROOT_A_PART_GUID)]
    active_before = [sha256_disk_slice(disk, *part) for part in active_ranges]
    with open(os.path.join(BUILD, "root_v1.img"), "rb") as f:
        baseline_root = f.read()

    with open(os.path.join(BUILD, "update-v2.0.0.pxb"), "rb") as f:
        v2_bundle = f.read()

    def read_data_marker(proc: subprocess.Popen) -> str:
        assert proc.stdin is not None
        proc.stdin.write(b"cat /data/plexor/marker.txt\n")
        proc.stdin.flush()
        return wait_markers(proc, ["persistent-data-ok"], 5)

    # Phase 1: Boot Slot A, start streaming update-v2.0.0.pxb, pause mid-stream, and SIGKILL QEMU!
    port1 = alloc_free_port()
    proc1, vars1 = spawn_qemu(disk, hostfwd_port=port1)
    stream_sock = None
    try:
        log1 = wait_markers(
            proc1,
            ["[plexord] Listening on 0.0.0.0:8080", "[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        log1 += read_data_marker(proc1)

        # Stop streaming after the complete boot image and part of the root filesystem.
        stream_sock = socket.create_connection(("127.0.0.1", port1), timeout=10.0)
        hdr = (
            f"POST /update HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{port1}\r\n"
            f"Content-Length: {len(v2_bundle)}\r\n"
            f"Content-Type: application/octet-stream\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        ifs_size = struct.unpack_from("<I", v2_bundle, 52)[0]
        partial_bytes = 256 + ifs_size + 1024 * 1024
        stream_sock.sendall(hdr)
        stream_sock.sendall(v2_bundle[:partial_bytes])

        # Only the target can confirm which bytes were written.
        observed_written = 0
        poll_deadline = time.monotonic() + 20.0
        while time.monotonic() < poll_deadline:
            code, st = http_request(port1, "/status", timeout=5.0)
            if (code == 200 and st["ota"]["in_progress"] and
                    st["ota"]["last_result"] == "flashing_root" and
                    st["ota"]["bytes_written"] >= ifs_size + 512 * 1024):
                observed_written = st["ota"]["bytes_written"]
                break
            time.sleep(0.1)

        assert ifs_size < observed_written < len(v2_bundle) - 256, f"Did not observe mid-flash write progress (got {observed_written})"
        print(f"  Confirmed live mid-flash write ({observed_written} / {len(v2_bundle) - 256} bytes, phase={st['ota']['last_result']}) -> executing hard SIGKILL!")

        # Cut VM power while ROOT_B is incomplete.
        stop_qemu(proc1, vars1, hard_kill=True)
        with open(os.path.join(BUILD, "test9-cut.log"), "w") as f:
            f.write(log1)
    finally:
        if stream_sock is not None:
            stream_sock.close()
        stop_qemu(proc1, vars1, hard_kill=True)

    # Compare both complete active partitions against the disk before it first booted.
    assert [sha256_disk_slice(disk, *part) for part in active_ranges] == active_before, "Slot A changed"
    # Verify the full IFS and that the unsent part of ROOT_B is still the baseline.
    assert 0 < ifs_size <= ifs_b_len
    assert sha256_disk_slice(disk, ifs_b_off, ifs_size) == v2_bundle[60:92].hex()
    with open(disk, "rb") as f:
        f.seek(root_off)
        interrupted = f.read(root_len)
    sent_root = partial_bytes - 256 - ifs_size
    assert interrupted[sent_root:] == baseline_root[sent_root:]
    assert hashlib.sha256(interrupted).digest() != v2_bundle[92:124]
    dump = subprocess.check_output([META_TOOL, "dump", disk], text=True)
    assert "active=A" in dump and "state=CONFIRMED" in dump and "seq=1" in dump, dump
    print("  Verified disk post-SIGKILL: IFS_B complete, ROOT_B incomplete, PLEXOR_META intact (active=A, CONFIRMED, seq=1)")

    # Phase 2: Cold-boot fresh QEMU from that exact power-cut disk image -> Slot A recovers cleanly!
    port2 = alloc_free_port()

    def check_recovery(proc: subprocess.Popen, p: int) -> str:
        code, st = http_request(p, "/status")
        assert code == 200 and st["running_slot"] == "A" and st["version"] == "1.0.0", st
        assert st["meta"]["active_slot"] == "A" and st["meta"]["state"] == "CONFIRMED", st
        print(f"  Post-power-cut cold boot OK: Slot A v{st['version']} CONFIRMED, /status healthy!")
        return read_data_marker(proc)

    log2 = run_qemu_until(
        disk,
        markers=[
            "STATE=CONFIRMED -> booting Slot A",
            "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v1.0.0)",
            "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
        ],
        timeout_sec=35.0,
        hostfwd_port=port2,
        on_ready=check_recovery,
    )
    with open(os.path.join(BUILD, "test9-recover.log"), "w") as f:
        f.write(log2)
    print("  PASS: Mid-flash SIGKILL left IFS_A and ROOT_A byte-identical. Slot A rebooted and read the original DATA marker.")


def test_10_live_ota_healthcheck_fail_wdt_rollback() -> None:
    print("\n=== TEST 10: Live TCP OTA of Full-Boot OS with Failing checks.d/ Hook -> Veto Commit -> WDT Rollback ===")
    disk = os.path.join(BUILD, "test10-badcheck.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    port = alloc_free_port()

    with open(os.path.join(BUILD, "update-v2-badcheck.pxb"), "rb") as f:
        badcheck_bundle = f.read()

    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        t0 = time.monotonic()
        log = wait_markers(
            proc,
            ["[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        c_up, up_body = http_request(port, "/update?reboot=1", method="POST", data=badcheck_bundle, timeout=60.0)
        assert c_up == 200 and up_body["staged_slot"] == "B" and up_body["version"] == "2.0.0-badcheck", (c_up, up_body)
        print(f"  Streamed {len(badcheck_bundle)} bytes (v2.0.0-badcheck) -> staged Slot B; rebooting into trial...")

        # Candidate Slot B boots full QNX OS + io-sock + plexord, passes core checks,
        # then checks.d/50-app-selftest fails -> plexor-verify vetoes commit -> WDT resets -> Slot A!
        log = wait_markers(
            proc,
            [
                "STATE=TRIAL -> booting Slot B",
                "Armed i6300esb hardware watchdog (8s) BEFORE QNX chainload",
                "VERSION=2.0.0-badcheck",
                "[plexor-verify] CHECK ota_http: PASS",
                "[plexor-verify] CHECK hook:10-core-devs: PASS",
                "[plexor-verify] CHECK hook:50-app-selftest: FAIL (exit=1)",
                "[plexor-verify] VERIFICATION FAILED -> Slot B NOT committed",
                "PREVIOUS BOOT TRIGGERED WDT RESET!",
                "TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT A (rollback_count=1)",
                "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
            ],
            timeout_sec=55.0,
            prior_text=log,
        )

        # Ensure broken candidate NEVER printed HEALTHY BOOT COMPLETE
        assert "[QNX-SLOT-B] HEALTHY BOOT COMPLETE" not in log, "Failing Slot B must never reach HEALTHY BOOT COMPLETE!"

        c_after, st_after = http_request(port, "/status")
        assert c_after == 200 and st_after["running_slot"] == "A" and st_after["version"] == "1.0.0", st_after
        assert st_after["meta"]["rollback_count"] == 1 and st_after["meta"]["state"] == "CONFIRMED", st_after
        assert st_after["meta"]["min_epoch"] == 1 and st_after["watchdog"]["enabled"] is False, st_after
        print(f"  PASS in {time.monotonic() - t0:.1f}s! Failing app healthcheck vetoed Slot B -> WDT reset -> Slot A v1.0.0 live!")

        with open(os.path.join(BUILD, "test10.log"), "w") as f:
            f.write(log)
    finally:
        stop_qemu(proc, vars_copy)


def test_11_live_ota_a_to_b_to_a_roundtrip() -> None:
    print("\n=== TEST 11: Live Full-OS Bidirectional Roundtrip A->B->A (v1.0.0 -> v2.0.0 -> v3.0.0) + Epoch Escalation ===")
    disk = os.path.join(BUILD, "test11-roundtrip.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    port = alloc_free_port()

    with open(os.path.join(BUILD, "update-v2.0.0.pxb"), "rb") as f:
        v2_bundle = f.read()
    with open(os.path.join(BUILD, "update-v3.0.0.pxb"), "rb") as f:
        v3_bundle = f.read()

    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        t0 = time.monotonic()
        log = wait_markers(
            proc,
            ["[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v1.0.0)", "[QNX-SLOT-A] HEALTHY BOOT COMPLETE"],
            timeout_sec=35.0,
        )

        # Hop 1: Slot A (v1.0.0, epoch=1) -> Slot B (v2.0.0, epoch=2)
        c1, b1 = http_request(port, "/update?reboot=1", method="POST", data=v2_bundle, timeout=60.0)
        assert c1 == 200 and b1["staged_slot"] == "B" and b1["epoch"] == 2, (c1, b1)
        log = wait_markers(
            proc,
            [
                "STATE=TRIAL -> booting Slot B",
                "Chainloading raw GPT partition IFS_B",
                "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v2.0.0)",
                "COMMITTED Slot B",
                "[QNX-SLOT-B] HEALTHY BOOT COMPLETE",
            ],
            timeout_sec=45.0,
            prior_text=log,
        )
        cs1, s1 = http_request(port, "/status")
        assert cs1 == 200 and s1["running_slot"] == "B" and s1["version"] == "2.0.0", s1
        assert s1["meta"]["active_slot"] == "B" and s1["meta"]["min_epoch"] == 2, s1

        # Hop 2: Slot B (v2.0.0, epoch=2) -> Slot A (v3.0.0, epoch=3)
        c2, b2 = http_request(port, "/update?reboot=1", method="POST", data=v3_bundle, timeout=60.0)
        assert c2 == 200 and b2["staged_slot"] == "A" and b2["version"] == "3.0.0" and b2["epoch"] == 3, (c2, b2)
        log = wait_markers(
            proc,
            [
                "STATE=TRIAL -> booting Slot A",
                "Armed i6300esb hardware watchdog (8s) BEFORE QNX chainload",
                "Chainloading raw GPT partition IFS_A",
                "[QNX-PLEXOR] Booting QNX Neutrino 8.0 (v3.0.0)",
                "GPT-resolved ROOT_A -> /dev/hd0.qnx6.4",
                "VERSION=3.0.0",
                "COMMITTED Slot A",
                "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
            ],
            timeout_sec=45.0,
            prior_text=log,
        )

        cs2, s2 = http_request(port, "/status")
        assert cs2 == 200 and s2["running_slot"] == "A" and s2["version"] == "3.0.0", s2
        assert s2["meta"]["active_slot"] == "A" and s2["meta"]["state"] == "CONFIRMED", s2
        assert s2["meta"]["min_epoch"] == 3 and s2["meta"]["slot_a_epoch"] == 3 and s2["meta"]["slot_b_epoch"] == 2, s2
        assert s2["watchdog"]["enabled"] is False, s2

        # Monotonic anti-downgrade check: previously valid v2.0.0 (epoch=2 < min_epoch=3) MUST now be rejected (409)
        c_dg, dg_body = http_request(port, "/update", method="POST", data=v2_bundle, timeout=30.0)
        assert c_dg == 409 and "downgrade_rejected" in dg_body.get("error", ""), (c_dg, dg_body)

        # Also verify host plexor-meta dump-json matches live QNX state
        disk_json = json.loads(subprocess.check_output([META_TOOL, "dump-json", disk], text=True))
        assert disk_json["active_slot"] == "A" and disk_json["state"] == "CONFIRMED" and disk_json["min_epoch"] == 3, disk_json

        print(f"  PASS in {time.monotonic() - t0:.1f}s! Full A->B->A roundtrip confirmed (v3.0.0, min_epoch=3, v2 rejected 409)!")
        with open(os.path.join(BUILD, "test11.log"), "w") as f:
            f.write(log)
    finally:
        stop_qemu(proc, vars_copy)


def test_12_pending_trial_is_immutable() -> None:
    print("\n=== TEST 12: A second install cannot overwrite a staged trial ===")
    disk = os.path.join(BUILD, "test12-pending.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-ota.img"), disk)
    ranges = [find_gpt_part_range(disk, guid) for guid in (IFS_B_PART_GUID, ROOT_B_PART_GUID)]
    port = alloc_free_port()
    proc, vars_copy = spawn_qemu(disk, hostfwd_port=port)
    try:
        wait_markers(proc, ["[QNX-SLOT-A] HEALTHY BOOT COMPLETE"], timeout_sec=35.0)
        with open(os.path.join(BUILD, "update-v2.0.0.pxb"), "rb") as f:
            code, staged = http_request(port, "/update", method="POST", data=f.read())
        assert code == 200 and staged["staged_slot"] == "B", staged
        before = [sha256_disk_slice(disk, *r) for r in ranges]
        with open(os.path.join(BUILD, "update-v3.0.0.pxb"), "rb") as f:
            code, result = http_request(port, "/update", method="POST", data=f.read())
        assert code == 409 and result["error"] == "boot_not_confirmed", (code, result)
        assert before == [sha256_disk_slice(disk, *r) for r in ranges]
        code, status = http_request(port, "/status")
        assert code == 200 and status["meta"]["seq"] == staged["seq"], status
        assert status["meta"]["state"] == "TRIAL" and status["meta"]["pending_slot"] == "B", status
        print("  PASS: HTTP 409, both staged partitions and trial sequence unchanged")
    finally:
        stop_qemu(proc, vars_copy)


def test_13_torn_metadata() -> None:
    print("\n=== TEST 13: Recover one torn record, refuse two invalid records ===")
    disk = os.path.join(BUILD, "test13-meta.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
    meta_guid = uuid.UUID("504C5852-4D45-5441-5041-525400000002").bytes_le
    base, _ = find_gpt_part_range(disk, meta_guid)
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "8"], check=True)
    # Tear the newest record's CRC, then the remaining confirmed record.
    for copy in (1, 0):
        with open(disk, "r+b") as f:
            pos = base + copy * 4096 + 124
            f.seek(pos)
            original = f.read(1)[0]
            f.seek(pos)
            f.write(bytes([original ^ 1]))
        if copy == 1:
            log = run_qemu_until(disk, ["copy1=BAD", "[QNX-SLOT-A] HEALTHY BOOT COMPLETE"], 35)
            assert "Chainloading raw GPT partition IFS_B" not in log
        else:
            log = run_qemu_until(disk, ["RECOVERY REQUIRED: no valid boot metadata"], 35,
                                 hold_after_sec=1, forbid_after="Chainloading raw GPT partition")
            assert "Chainloading raw GPT partition" not in log
    print("  PASS: Recovered A from a single valid copy, refused to guess with neither valid")


def test_14_missing_watchdog() -> None:
    print("\n=== TEST 14: No watchdog means no trial ===")
    disk = os.path.join(BUILD, "test14-no-wdt.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "8"], check=True)
    proc, vars_copy = spawn_qemu(disk, watchdog=False)
    try:
        log = wait_markers(proc, ["aborting TRIAL", "Chainloading raw GPT partition IFS_A",
                                  "[QNX-SLOT-A] Mounted ROOT_A"], 35)
        assert "Chainloading raw GPT partition IFS_B" not in log
        print("  PASS: UEFI refused unprotected B and QNX mounted ROOT_A")
    finally:
        stop_qemu(proc, vars_copy)


def test_15_release_mismatch() -> None:
    print("\n=== TEST 15: Refuse mismatched IFS and ROOT before starting candidate services ===")
    disk = os.path.join(BUILD, "test15-mixed.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
    # Pair the v2 IFS with a complete v3 ROOT. Each image is healthy on its own.
    root_off, root_len = find_gpt_part_range(disk, ROOT_B_PART_GUID)
    with open(disk, "r+b") as f, open(os.path.join(BUILD, "root_v3.img"), "rb") as root:
        assert os.fstat(root.fileno()).st_size == root_len
        f.seek(root_off)
        shutil.copyfileobj(root, f)
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "6"], check=True)
    log = run_qemu_until(disk, [
        "Chainloading raw GPT partition IFS_B",
        "IFS/ROOT release mismatch (booted 2.0.0, expected 3.0.0)",
        "PREVIOUS BOOT TRIGGERED WDT RESET!",
        "AUTOMATIC ROLLBACK TO SLOT A",
        "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
    ], 45)
    assert "COMMITTED Slot B" not in log and "8080 (slot=B" not in log
    print("  PASS: Rejected mixed images and recovered A")


def test_16_invalid_update_key() -> None:
    print("\n=== TEST 16: Refuse to commit a candidate with an unusable update key ===")
    disk = os.path.join(BUILD, "test16-invalid-key.img")
    shutil.copyfile(os.path.join(BUILD, "plexor-disk-good.img"), disk)
    root_off, root_len = find_gpt_part_range(disk, ROOT_B_PART_GUID)
    with open(os.path.join(BUILD, "dev-keys", "pub.pem"), "rb") as f:
        pub = f.read()
    # Corrupt only the encoded key. A check for the PEM label alone would still pass.
    with open(disk, "r+b") as f:
        f.seek(root_off)
        root = f.read(root_len)
        assert root.count(pub) == 1
        f.seek(root_off + root.index(pub) + pub.index(b"\n") + 1)
        f.write(b"!")
    subprocess.run([META_TOOL, "trial", disk, "B", "1", "8"], check=True)
    log = run_qemu_until(disk, [
        "Chainloading raw GPT partition IFS_B",
        "CHECK system_mount: FAIL (missing/invalid /system/etc/plexor_pub.pem)",
        "PREVIOUS BOOT TRIGGERED WDT RESET!",
        "AUTOMATIC ROLLBACK TO SLOT A",
        "[QNX-SLOT-A] HEALTHY BOOT COMPLETE",
    ], 45)
    assert "COMMITTED Slot B" not in log
    print("  PASS: Rejected malformed update key and recovered A")


def main() -> int:
    try:
        test_1_healthy_slot_a()
        test_2_hanging_slot_b_wdt_rollback()
        test_3_healthy_slot_b_trial_commit()
        test_4_corrupt_raw_ifs_b_rollback()
        test_5_host_guest_networking_and_dev_ota()
        test_6_tampered_bundle_rejection()
        test_7_live_ota_a_to_b_and_downgrade_rejection()
        test_8_live_ota_boot_stall_wdt_rollback()
        test_9_mid_flash_sigkill_power_cut_recovery()
        test_10_live_ota_healthcheck_fail_wdt_rollback()
        test_11_live_ota_a_to_b_to_a_roundtrip()
        test_12_pending_trial_is_immutable()
        test_13_torn_metadata()
        test_14_missing_watchdog()
        test_15_release_mismatch()
        test_16_invalid_update_key()
        print("\nALL 16 LIVE QEMU VERIFICATION TESTS PASSED!")
        return 0
    except Exception as exc:
        print(f"\nTEST FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
