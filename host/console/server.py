#!/usr/bin/env python3
"""
Plexor Mission Control Backend Server (stdlib Python 3)

Serves the compiled SolidJS Mission Control UI (build/console-dist/) and manages
a live QEMU Q35 + OVMF + Intel i6300esb + VirtIO QNX 8.0 target VM over zero-root
user-mode networking with real-time SSE telemetry and fault injection.
"""

from __future__ import annotations

import argparse
import atexit
from datetime import datetime
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
import queue
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from typing import Any
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUILD = os.path.join(ROOT, "build")
DIST_DIR = os.path.join(BUILD, "console-dist")
META_TOOL = os.path.join(BUILD, "plexor-meta")
BASE_DISK = os.path.join(BUILD, "plexor-disk-ota.img")
WORK_DISK = os.path.join(BUILD, "console-work.img")
WORK_VARS = WORK_DISK + ".ovmf_vars.fd"

OVMF_CODE = os.environ.get("OVMF_CODE", "/usr/share/OVMF/OVMF_CODE_4M.fd")
OVMF_VARS_SRC = os.environ.get("OVMF_VARS_SRC", "/usr/share/OVMF/OVMF_VARS_4M.fd")

# Strip ANSI CSI/OSC escape sequences emitted by OVMF firmware over serial
ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07|[PX^_].*?\x1b\\|[@-Z\\-_])")
WDT_ARM_RE = re.compile(r"plexor-uefi: armed i6300esb watchdog \((\d+)s\)")
BOOT_SLOT_RE = re.compile(r"plexor-uefi: state=(TRIAL|CONFIRMED|ROLLBACK), booting slot ([AB])")
ROLLBACK_SLOT_RE = re.compile(r"plexor-uefi: trial exhausted, rolling back to slot ([AB])")
VERIFY_CHECK_RE = re.compile(r"plexor-verify: (system_mount|data_rw|net_iface|ota_resmgr|ota_http|hook:\S+|hooks) (pass|fail)(?:$|\s)")
BOOT_VER_RE = re.compile(r"qnx: booting Neutrino 8\.0 \((v[^)]+)\)")

BUNDLE_SPECS = [
    {
        "id": "v2.0.0",
        "filename": "update-v2.0.0.pxb",
        "label": "QNX Release v2",
        "description": "Signed IFS + ROOT update (v2.0.0). Raises the minimum version floor to epoch 2 on commit.",
        "category": "release",
    },
    {
        "id": "v3.0.0",
        "filename": "update-v3.0.0.pxb",
        "label": "QNX Release v3",
        "description": "Signed IFS + ROOT update (v3.0.0) testing B -> A updates and raising the floor to epoch 3.",
        "category": "release",
    },
    {
        "id": "v1-downgrade",
        "filename": "update-v1-downgrade.pxb",
        "label": "Older v1 Release",
        "description": "Validly signed epoch 1 bundle. Rejected with HTTP 409 once the version floor reaches 2 or higher.",
        "category": "release",
    },
    {
        "id": "v2-hang",
        "filename": "update-v2-hang.pxb",
        "label": "Boot Stall Test (v2)",
        "description": "Signed QNX image (epoch 2) that stalls during startup so the hardware watchdog resets and rolls back.",
        "category": "fault",
    },
    {
        "id": "v3-hang",
        "filename": "update-v3-hang.pxb",
        "label": "Boot Stall Test (v3)",
        "description": "Signed QNX image (epoch 3) that stalls during startup so the hardware watchdog resets and rolls back.",
        "category": "fault",
    },
    {
        "id": "v2-badcheck",
        "filename": "update-v2-badcheck.pxb",
        "label": "Failing Health Check (v2)",
        "description": "Bootable QNX image (epoch 2) whose 50-app-selftest hook fails, causing plexor-verify to skip commit.",
        "category": "fault",
    },
    {
        "id": "v3-badcheck",
        "filename": "update-v3-badcheck.pxb",
        "label": "Failing Health Check (v3)",
        "description": "Bootable QNX image (epoch 3) whose 50-app-selftest hook fails, causing plexor-verify to skip commit.",
        "category": "fault",
    },
]


def now_hms() -> str:
    return datetime.now().strftime("%H:%M:%S")


def format_short_ver(raw: str | None) -> str:
    txt = (raw or "").strip()
    m = re.match(r"^v?(\d+)(?:\.0\.0)?(?:-.*)?$", txt, re.IGNORECASE)
    if m:
        return f"v{m.group(1)}"
    return txt if txt.startswith("v") else (f"v{txt}" if txt else "?")


def alloc_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def classify_serial_line(text: str) -> str:
    lower = text.lower()
    if text.startswith("console:"):
        return "console"
    if (
        "rolling back to slot" in lower
        or "state=rollback" in lower
        or "reset by watchdog" in lower
        or " fail" in lower
        or "failed" in lower
        or "error:" in lower
        or "stalled" in lower
        or "sigkill" in lower
        or "recovery required" in lower
    ):
        return "fault"
    if text.startswith("plexor-uefi:"):
        return "uefi"
    if text.startswith(("plexor-verify:", "plexord:", "plexor-wdt:", "plexor-check[")):
        return "verify"
    if text.startswith("qnx"):
        return "qnx"
    return "plain"


def parse_bundle_header(path: str) -> dict[str, Any] | None:
    if not os.path.isfile(path):
        return None
    try:
        file_size = os.path.getsize(path)
        with open(path, "rb") as f:
            raw = f.read(256)
        if len(raw) != 256:
            return None
        magic, fmt_ver, _flags, epoch, wdt_sec, tries = struct.unpack_from("<IHHIIB", raw, 0)
        if magic != 0x42584C50 or fmt_ver != 1:
            return None
        version = raw[20:52].split(b"\x00", 1)[0].decode("ascii", errors="replace")
        ifs_size, root_size = struct.unpack_from("<II", raw, 52)
        ifs_sha = raw[60:92].hex()
        return {
            "version": version,
            "epoch": epoch,
            "tries": tries,
            "wdt_sec": wdt_sec,
            "ifs_size": ifs_size,
            "root_size": root_size,
            "total_size": file_size,
            "ifs_sha256": ifs_sha,
        }
    except OSError:
        return None


def inspect_disk_meta(disk_path: str) -> dict[str, Any] | None:
    if not os.path.isfile(disk_path) or not os.path.isfile(META_TOOL):
        return None
    try:
        out = subprocess.check_output([META_TOOL, "dump-json", disk_path], text=True, timeout=5.0)
        return json.loads(out)
    except Exception:
        return None


def target_http_get(port: int, path: str, timeout: float = 1.5) -> tuple[int, dict[str, Any]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path, headers={"Connection": "close"})
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="replace")
        return resp.status, json.loads(body)
    finally:
        conn.close()


class MissionControlController:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._serial_thread: threading.Thread | None = None
        self._vm_state: str = "off"  # off | booting | running | power_cut
        self._vm_port: int | None = None
        self._boot_count = 0
        self._power_cut_count = 0
        self._last_transition_ts: str | None = None
        self._agent_reachable = False

        self._target_status: dict[str, Any] | None = None
        self._disk_meta: dict[str, Any] | None = None
        self._ota_pushing = False
        self._reboot_epoch = 0
        self._awaiting_uefi_banner = False
        self._poll_wake = threading.Event()
        self._write_event_logged = False
        self._hang_event_logged = False
        self._meta_recovery_logged = False
        self._trial_committed = False
        self._self_test_event_id: int | None = None
        self._last_boot_reason = "cold"

        self._transfer: dict[str, Any] = {
            "active": False,
            "label": "",
            "bundle_id": "",
            "target_slot": "",
            "phase": "idle",
            "bytes_sent": 0,
            "bytes_written": 0,
            "total_bytes": 0,
            "ifs_size": 0,
            "root_size": 0,
            "cut_power_at_mb": None,
            "last_http_status": None,
            "last_message": "",
        }

        self._boot_pipeline: dict[str, Any] = self._fresh_boot_pipeline("idle")
        self._disk_stain: dict[str, Any] = {
            "slot": None,
            "bytes_written": 0,
            "total_bytes": 0,
            "ifs_size": 0,
            "root_size": 0,
            "ts": None,
        }

        self._serial_seq = 0
        self._serial_buf: list[dict[str, Any]] = []
        self._event_seq = 0
        self._events: list[dict[str, Any]] = []

        self._sse_lock = threading.Lock()
        self._sse_clients: set[queue.Queue[tuple[str, str]]] = set()

        self._stop_flag = threading.Event()
        self._ensure_working_disk(reset=False)
        self._refresh_disk_meta()

        self._poll_thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._poll_thread.start()

    @staticmethod
    def _fresh_boot_pipeline(stage: str = "idle") -> dict[str, Any]:
        return {
            "stage": stage,
            "booting_slot": None,
            "boot_mode": None,
            "wdt_armed": False,
            "wdt_window_sec": 0,
            "wdt_armed_at_ms": None,
            "wdt_reset_seen": False,
            "rollback_triggered": False,
            "checks": [],
        }

    def _ensure_working_disk(self, reset: bool = False) -> None:
        if not os.path.isfile(BASE_DISK):
            raise FileNotFoundError(f"Base OTA disk not found: {BASE_DISK} (run 'make disk-ota')")
        if reset or not os.path.isfile(WORK_DISK):
            shutil.copyfile(BASE_DISK, WORK_DISK)
        if reset or not os.path.isfile(WORK_VARS):
            shutil.copyfile(OVMF_VARS_SRC, WORK_VARS)

    def _refresh_disk_meta(self) -> None:
        meta = inspect_disk_meta(WORK_DISK)
        with self._lock:
            self._disk_meta = meta

    def _record_event(self, level: str, title: str, detail: str) -> int:
        with self._lock:
            self._event_seq += 1
            ev = {
                "id": self._event_seq,
                "ts": now_hms(),
                "level": level,
                "title": title,
                "detail": detail,
            }
            self._events.insert(0, ev)
            if len(self._events) > 80:
                self._events = self._events[:80]
            return self._event_seq

    def _update_event_detail(self, event_id: int, detail: str) -> None:
        with self._lock:
            for idx, ev in enumerate(self._events):
                if ev["id"] == event_id:
                    self._events[idx] = {**ev, "detail": detail}
                    return

    def _append_serial(self, text: str) -> dict[str, Any]:
        cleaned = ANSI_RE.sub("", text).replace("\r", "")
        with self._lock:
            self._serial_seq += 1
            entry = {
                "id": self._serial_seq,
                "ts": now_hms(),
                "tag": classify_serial_line(cleaned),
                "text": cleaned,
            }
            self._serial_buf.append(entry)
            if len(self._serial_buf) > 1500:
                self._serial_buf = self._serial_buf[-1500:]
            return entry

    def _broadcast(self, event_name: str, payload: Any) -> None:
        data = json.dumps(payload, separators=(",", ":"))
        with self._sse_lock:
            for q in list(self._sse_clients):
                if q.full():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        pass
                try:
                    q.put_nowait((event_name, data))
                except queue.Full:
                    pass

    def broadcast_state(self) -> None:
        self._broadcast("state", self.snapshot())

    def subscribe_sse(self) -> tuple[queue.Queue[tuple[str, str]], dict[str, Any], list[dict[str, Any]]]:
        q: queue.Queue[tuple[str, str]] = queue.Queue(maxsize=256)
        with self._lock:
            snap = self.snapshot()
            serial_history = list(self._serial_buf[-500:])
        with self._sse_lock:
            self._sse_clients.add(q)
        return q, snap, serial_history

    def unsubscribe_sse(self, q: queue.Queue[tuple[str, str]]) -> None:
        with self._sse_lock:
            self._sse_clients.discard(q)

    def _list_bundles(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for spec in BUNDLE_SPECS:
            path = os.path.join(BUILD, spec["filename"])
            hdr = parse_bundle_header(path)
            item = {
                "id": spec["id"],
                "filename": spec["filename"],
                "label": spec["label"],
                "description": spec["description"],
                "category": spec["category"],
                "version": hdr["version"] if hdr else "missing",
                "epoch": hdr["epoch"] if hdr else 0,
                "tries": hdr["tries"] if hdr else 1,
                "wdt_sec": hdr["wdt_sec"] if hdr else 0,
                "ifs_size": hdr["ifs_size"] if hdr else 0,
                "root_size": hdr["root_size"] if hdr else 0,
                "total_size": hdr["total_size"] if hdr else 0,
                "ifs_sha256": hdr["ifs_sha256"] if hdr else "",
                "exists": hdr is not None,
            }
            out.append(item)
        return out

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            pid = self._proc.pid if (self._proc and self._proc.poll() is None) else None
            return {
                "vm": {
                    "state": self._vm_state,
                    "pid": pid,
                    "port": self._vm_port,
                    "disk_path": WORK_DISK,
                    "boot_count": self._boot_count,
                    "power_cut_count": self._power_cut_count,
                    "last_transition_ts": self._last_transition_ts,
                    "agent_reachable": self._agent_reachable,
                },
                "target": self._target_status,
                "disk_meta": self._disk_meta,
                "transfer": dict(self._transfer),
                "boot_pipeline": {
                    **self._boot_pipeline,
                    "checks": list(self._boot_pipeline["checks"]),
                },
                "disk_stain": dict(self._disk_stain),
                "bundles": self._list_bundles(),
                "events": list(self._events[:60]),
                "server_now_ms": int(time.time() * 1000),
            }

    def boot_vm(self) -> dict[str, Any]:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return {"ok": False, "error": "QEMU VM is already running"}
            self._ensure_working_disk(reset=False)
            shutil.copyfile(OVMF_VARS_SRC, WORK_VARS)
            port = alloc_free_port()

            cmd = [
                "qemu-system-x86_64",
                "-machine", "q35",
                "-smp", "2",
                "-m", "512M",
                "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF_CODE}",
                "-drive", f"if=pflash,format=raw,file={WORK_VARS}",
                "-drive", f"file={WORK_DISK},format=raw,if=none,id=disk0",
                "-device", "ide-hd,drive=disk0,bus=ide.0",
                "-netdev", f"user,id=net0,hostfwd=tcp:127.0.0.1:{port}-:8080",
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
            was_power_cut = self._vm_state == "power_cut"
            self._proc = proc
            self._vm_port = port
            self._reboot_epoch += 1
            self._awaiting_uefi_banner = True
            self._vm_state = "booting"
            self._agent_reachable = False
            self._target_status = None
            self._boot_pipeline = self._fresh_boot_pipeline("ovmf")
            self._boot_count += 1
            self._last_transition_ts = now_hms()
            self._hang_event_logged = False
            self._meta_recovery_logged = False
            self._trial_committed = False
            self._self_test_event_id = None
            self._last_boot_reason = "power_cut_recovery" if was_power_cut else "cold"

            line = self._append_serial(
                f"console: cold-booting QEMU Q35 + OVMF + i6300esb (pid={proc.pid}, hostfwd=:{port} -> QNX :8080)"
            )
            if was_power_cut:
                self._record_event(
                    "info",
                    "Cold boot",
                    "Power restored · checking both slots",
                )
            else:
                self._record_event(
                    "info",
                    "Cold boot",
                    "Machine starting · checking boot slot",
                )

            t = threading.Thread(target=self._serial_reader, args=(proc,), daemon=True)
            self._serial_thread = t
            t.start()

        self._broadcast("serial", {"line": line})
        self.broadcast_state()
        return {"ok": True, "message": f"QEMU booting on forwarded TCP port {port}"}

    def power_cut(
        self,
        reason: str = "Manual power plug pull",
        event_title: str | None = None,
        event_detail: str | None = None,
        disk_stain: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                return {"ok": False, "error": "QEMU VM is not running"}
            pid = proc.pid
            running_slot = (self._target_status or {}).get("running_slot") or (self._disk_meta or {}).get("active_slot", "A")
            proc.kill()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            self._proc = None
            self._ota_pushing = False
            self._reboot_epoch += 1
            self._awaiting_uefi_banner = False
            self._vm_state = "power_cut"
            self._agent_reachable = False
            self._target_status = None
            self._boot_pipeline["stage"] = "power_cut"
            self._boot_pipeline["wdt_armed"] = False
            if disk_stain is not None:
                self._disk_stain = disk_stain
                self._transfer["active"] = False
                self._transfer["phase"] = "power_cut"
            self._power_cut_count += 1
            self._last_transition_ts = now_hms()
            line = self._append_serial(f"console: power cut (SIGKILL pid={pid}, {reason})")
            self._record_event(
                "error",
                event_title or "Power cut (SIGKILL)",
                event_detail or f"VM killed abruptly · last running Slot {running_slot}",
            )

        self._refresh_disk_meta()
        self._broadcast("serial", {"line": line})
        self.broadcast_state()

        meta = self._disk_meta or {}
        active_slot = meta.get("active_slot", "?")
        state_name = meta.get("state", "UNKNOWN")
        seq = meta.get("seq", "?")
        return {
            "ok": True,
            "message": (
                f"Instant SIGKILL executed ({reason}). Boot metadata: "
                f"active=Slot {active_slot}, state={state_name}, seq={seq}. Click Boot VM to recover."
            ),
        }

    def reset_disk(self) -> dict[str, Any]:
        with self._lock:
            if self._transfer["active"] or self._ota_pushing:
                return {"ok": False, "error": "Wait for active OTA transfer to finish (or pull power plug first)"}
            proc = self._proc
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            self._proc = None
            self._ota_pushing = False
            self._reboot_epoch += 1
            self._awaiting_uefi_banner = False
            self._vm_state = "off"
            self._agent_reachable = False
            self._target_status = None
            self._boot_pipeline = self._fresh_boot_pipeline("idle")
            self._disk_stain = {
                "slot": None,
                "bytes_written": 0,
                "total_bytes": 0,
                "ifs_size": 0,
                "root_size": 0,
                "ts": None,
            }
            self._serial_buf = []
            self._events = []
            self._write_event_logged = False
            self._hang_event_logged = False
            self._meta_recovery_logged = False
            self._trial_committed = False
            self._self_test_event_id = None
            self._last_boot_reason = "cold"
            self._ensure_working_disk(reset=True)

        self._refresh_disk_meta()
        self._broadcast("serial_reset", {})
        return self.boot_vm()

    def trigger_clean_reboot(self) -> dict[str, Any]:
        with self._lock:
            port = self._vm_port
            if self._vm_state != "running" or port is None:
                return {"ok": False, "error": "Target QNX agent is not reachable"}
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            try:
                conn.request("POST", "/reboot", headers={"Connection": "close"})
                resp = conn.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
                body = json.loads(raw) if raw else {}
            finally:
                conn.close()
        except Exception as exc:
            return {"ok": False, "error": f"POST /reboot failed: {exc}"}

        with self._lock:
            self._reboot_epoch += 1
            self._awaiting_uefi_banner = True
            self._vm_state = "booting"
            self._agent_reachable = False
            self._target_status = None
            self._boot_pipeline = self._fresh_boot_pipeline("ovmf")
            self._hang_event_logged = False
            self._meta_recovery_logged = False
            self._trial_committed = False
            self._self_test_event_id = None
            self._last_boot_reason = "reboot"
            line = self._append_serial("console: triggered clean QNX reboot via POST /reboot")
            self._record_event("info", "Clean reboot", "Rebooting into the new update")
        self._broadcast("serial", {"line": line})
        self.broadcast_state()
        return {"ok": resp.status == 200, "http_status": resp.status, "response": body}

    def push_bundle(
        self,
        bundle_id: str | None = None,
        raw_bytes: bytes | None = None,
        custom_name: str | None = None,
        reboot: bool = True,
        tamper: str = "none",
        cut_power_at_mb: int | None = None,
        pace: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            if self._vm_state != "running" or self._vm_port is None or not self._agent_reachable:
                return {"ok": False, "error": "Target QNX plexord is not reachable yet"}
            if self._transfer["active"] or self._ota_pushing:
                return {"ok": False, "error": "An OTA transfer is already in progress"}

            port = self._vm_port
            running_slot = (self._target_status or {}).get("running_slot", "A")
            target_slot = "B" if running_slot == "A" else "A"

            if raw_bytes is not None:
                data = bytearray(raw_bytes)
                label = custom_name or "custom.pxb"
                resolved_id = "custom"
            else:
                spec = next((s for s in BUNDLE_SPECS if s["id"] == bundle_id), None)
                if not spec:
                    return {"ok": False, "error": f"Unknown bundle id: {bundle_id}"}
                path = os.path.join(BUILD, spec["filename"])
                if not os.path.isfile(path):
                    return {"ok": False, "error": f"Bundle file not built: {spec['filename']}"}
                with open(path, "rb") as f:
                    data = bytearray(f.read())
                label = spec["label"]
                resolved_id = spec["id"]

            if tamper == "signature":
                if len(data) < 256:
                    return {"ok": False, "error": "Bundle too small to tamper signature"}
                data[200] ^= 0xFF
                label = f"{label} [Tampered Ed25519 Sig]"
            elif tamper == "payload":
                if len(data) < 1024:
                    return {"ok": False, "error": "Bundle too small to tamper payload"}
                data[512] ^= 0xFF
                label = f"{label} [Tampered IFS Payload]"

            if cut_power_at_mb is not None:
                label = f"{label} [Power Cut @ {cut_power_at_mb} MiB]"

            ifs_size = 0
            root_size = 0
            hdr_version = ""
            if len(data) >= 256:
                magic, fmt_ver = struct.unpack_from("<IH", data, 0)
                if magic == 0x42584C50 and fmt_ver == 1:
                    hdr_version = bytes(data[20:52]).split(b"\x00", 1)[0].decode("ascii", errors="replace")
                    ifs_size, root_size = struct.unpack_from("<II", data, 52)

            payload_total = (ifs_size + root_size) if (ifs_size + root_size) > 0 else len(data)
            self._ota_pushing = True
            self._write_event_logged = False
            self._transfer = {
                "active": False,
                "label": label,
                "bundle_id": resolved_id,
                "target_slot": target_slot,
                "phase": "verifying_header",
                "bytes_sent": 0,
                "bytes_written": 0,
                "total_bytes": payload_total,
                "ifs_size": ifs_size,
                "root_size": root_size,
                "cut_power_at_mb": cut_power_at_mb,
                "last_http_status": None,
                "last_message": "",
            }
            line = self._append_serial(
                f"console: pushing '{label}' ({len(data)} bytes) to slot {target_slot} (reboot={int(reboot)})"
            )
            size_mib = payload_total / (1024 * 1024)
            ver_tag = format_short_ver(hdr_version) if hdr_version else label
            if tamper == "signature":
                self._record_event(
                    "info",
                    "Tampered update sent",
                    f"Signed {ver_tag} update with 1 byte flipped in its Ed25519 signature",
                )
            elif tamper == "payload":
                self._record_event(
                    "info",
                    "Corrupted payload sent",
                    f"Payload altered after signing · offered for Slot {target_slot}",
                )
            elif resolved_id == "v1-downgrade":
                self._record_event(
                    "info",
                    "Older v1 release sent",
                    "Validly signed v1 bundle (epoch 1) offered while on a newer release",
                )
            else:
                self._record_event(
                    "info",
                    "Update offered",
                    f"{ver_tag} · {size_mib:.1f} MiB signed image for spare Slot {target_slot}",
                )

        self._poll_wake.set()
        self._broadcast("serial", {"line": line})
        self.broadcast_state()

        if cut_power_at_mb is not None:
            return self._execute_mid_flash_power_cut(port, bytes(data), label, target_slot, cut_power_at_mb, pace=pace)

        return self._execute_standard_push(port, bytes(data), label, target_slot, reboot, pace=pace)

    def _execute_mid_flash_power_cut(
        self,
        port: int,
        data: bytes,
        label: str,
        target_slot: str,
        cut_mb: int,
        pace: bool = True,
    ) -> dict[str, Any]:
        cut_bytes = min(len(data) - 4096, 256 + max(1, cut_mb) * 1024 * 1024)
        sock: socket.socket | None = None
        try:
            sock = socket.create_connection(("127.0.0.1", port), timeout=10.0)
            hdr = (
                f"POST /update HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{port}\r\n"
                f"Content-Length: {len(data)}\r\n"
                f"Content-Type: application/octet-stream\r\n"
                f"Connection: close\r\n\r\n"
            ).encode("ascii")
            sock.sendall(hdr)

            # Pace real TCP writes in interactive console mode (~1.6s) so users can watch
            # live QNX bytes_written progress across IFS and ROOT before the SIGKILL power cut.
            sent = 0
            chunk_sz = 65536
            pace_sec = 1.6 if pace else 0.0
            t_start = time.monotonic()
            while sent < cut_bytes:
                end = min(sent + chunk_sz, cut_bytes)
                sock.sendall(data[sent:end])
                sent = end
                with self._lock:
                    self._transfer["bytes_sent"] = sent
                if pace_sec > 0.0 and sent < cut_bytes:
                    target_t = t_start + pace_sec * (sent / cut_bytes)
                    rem = target_t - time.monotonic()
                    if rem > 0.0:
                        time.sleep(min(rem, 0.04))

            # Wait until QNX plexord confirms sectors are actively written to raw partitions
            target_confirm = max(1024 * 1024, cut_bytes - (768 * 1024))
            observed = 0
            phase = "flashing"
            deadline = time.monotonic() + 20.0
            while time.monotonic() < deadline:
                try:
                    code, st = target_http_get(port, "/status", timeout=2.0)
                    if code == 200 and st.get("ota", {}).get("in_progress"):
                        observed = int(st["ota"].get("bytes_written", 0))
                        phase = str(st["ota"].get("last_result", "flashing"))
                        if observed > 0:
                            with self._lock:
                                self._target_status = st
                                self._transfer["active"] = True
                                self._transfer["bytes_written"] = max(int(self._transfer["bytes_written"]), observed)
                                self._transfer["phase"] = phase
                                if not self._write_event_logged:
                                    self._write_event_logged = True
                                    run_slot = st.get("running_slot", "A" if target_slot == "B" else "B")
                                    self._record_event(
                                        "accent",
                                        f"Writing to Slot {target_slot}",
                                        f"Signature verified · running Slot {run_slot} is never touched",
                                    )
                            self.broadcast_state()
                        if observed >= target_confirm:
                            break
                except (OSError, http.client.HTTPException, ValueError):
                    pass
                time.sleep(0.08)

            if observed < target_confirm:
                raise RuntimeError("Write progress unconfirmed. VM left running.")
            cut_mib = observed / (1024 * 1024)
            run_slot = "A" if target_slot == "B" else "B"
            cut_res = self.power_cut(
                reason=f"Mid-flash SIGKILL while {phase} ({cut_mib:.2f} MiB written to Slot {target_slot})",
                event_title=f"Power cut at {cut_mib:.1f} MiB",
                event_detail=f"Power lost mid-write · running Slot {run_slot} untouched",
                disk_stain={
                    "slot": target_slot,
                    "bytes_written": observed,
                    "total_bytes": int(self._transfer["total_bytes"]) or len(data),
                    "ifs_size": self._transfer["ifs_size"],
                    "root_size": self._transfer["root_size"],
                    "ts": now_hms(),
                },
            )
            if not cut_res["ok"]:
                raise RuntimeError(cut_res["error"])
            with self._lock:
                self._ota_pushing = False
                self._transfer["active"] = False
                self._transfer["phase"] = "power_cut"
                self._transfer["last_message"] = cut_res.get("message", "")
            self.broadcast_state()
            return cut_res
        except Exception as exc:
            with self._lock:
                self._ota_pushing = False
                self._transfer["active"] = False
                self._transfer["phase"] = "error"
                self._transfer["last_message"] = str(exc)
            self.broadcast_state()
            return {"ok": False, "error": f"Mid-flash power-cut test failed: {exc}"}
        finally:
            with self._lock:
                self._ota_pushing = False
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    def _execute_standard_push(
        self,
        port: int,
        data: bytes,
        label: str,
        target_slot: str,
        reboot: bool,
        pace: bool = True,
    ) -> dict[str, Any]:
        # When pacing interactive console updates with reboot, stage first so the UI
        # visibly holds "Write complete / ready to reboot" briefly before POST /reboot.
        deferred_reboot = bool(pace and reboot)
        req_path = "/update" if deferred_reboot else ("/update?reboot=1" if reboot else "/update")
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60.0)
        http_status: int | None = None
        resp_body: dict[str, Any] = {}
        try:
            conn.putrequest("POST", req_path)
            conn.putheader("Connection", "close")
            conn.putheader("Content-Length", str(len(data)))
            conn.putheader("Content-Type", "application/octet-stream")
            conn.endheaders()

            mv = memoryview(data)
            off = 0
            chunk_sz = 65536
            # Pace real TCP chunks (~2.4s for ~37 MiB) so interactive users can observe
            # genuine QNX bytes_written progress; early 403/409 header rejections return immediately.
            pace_sec = 2.4 if (pace and len(data) > 256 * 1024) else 0.0
            t_start = time.monotonic()
            try:
                while off < len(mv):
                    end = min(off + chunk_sz, len(mv))
                    conn.send(mv[off:end])
                    off = end
                    with self._lock:
                        self._transfer["bytes_sent"] = off
                    if pace_sec > 0.0 and off < len(mv):
                        if conn.sock is not None:
                            rready, _, _ = select.select([conn.sock], [], [], 0.0)
                            if rready:
                                # Target already sent an early HTTP 400/403/409 error after the 256B header
                                break
                        target_t = t_start + pace_sec * (off / len(mv))
                        rem = target_t - time.monotonic()
                        if rem > 0.0:
                            time.sleep(min(rem, 0.04))
            except (BrokenPipeError, ConnectionResetError):
                # Expected when plexord rejects early (403/409) after reading 256-byte header
                pass

            resp = conn.getresponse()
            http_status = resp.status
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                resp_body = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                resp_body = {"raw": raw}
        except Exception as exc:
            with self._lock:
                self._ota_pushing = False
                self._transfer["active"] = False
                self._transfer["phase"] = "interrupted"
                self._transfer["last_message"] = str(exc)
                self._record_event("warn", "OTA Interrupted", f"{label}: {exc}")
            self._refresh_disk_meta()
            self.broadcast_state()
            return {"ok": False, "error": f"Transfer interrupted: {exc}"}
        finally:
            with self._lock:
                self._ota_pushing = False
            conn.close()

        ok = http_status == 200 and resp_body.get("ok") is True
        staged_slot = str(resp_body.get("staged_slot", target_slot))
        if ok:
            msg = (
                f"HTTP 200 OK — Staged v{resp_body.get('version', '?')} (epoch {resp_body.get('epoch', '?')}) "
                f"to Slot {staged_slot} "
                f"(ping-pong copy {resp_body.get('copy', '?')}, seq={resp_body.get('seq', '?')})."
            )
            if reboot:
                msg += " Rebooting into TRIAL with hardware watchdog armed."
            level = "ok"
            ev_title = "Write complete"
            total_mib = (int(self._transfer["total_bytes"]) or len(data)) / (1024 * 1024)
            ev_detail = f"{total_mib:.1f} MiB written to Slot {staged_slot} · ready to reboot"
        else:
            err_detail = str(resp_body.get("error", f"HTTP {http_status}"))
            msg = f"Rejected with HTTP {http_status}: {err_detail}"
            level = "error"
            if http_status == 403:
                ev_title = "Rejected tampered update (HTTP 403)"
                ev_detail = "Header failed Ed25519 check against /system/etc/plexor_pub.pem · 0 bytes written"
            elif http_status == 409 and err_detail.startswith("downgrade_rejected("):
                ev_title = "Blocked v1 downgrade (HTTP 409)"
                m_ep = re.search(r"bundle_epoch=(\d+)\s*<\s*min_epoch=(\d+)", err_detail)
                if m_ep:
                    ev_detail = (
                        f"Bundle epoch {m_ep.group(1)} is below the confirmed epoch {m_ep.group(2)} floor · 0 bytes written"
                    )
                else:
                    ev_detail = "Older release blocked by confirmed version floor · 0 bytes written"
            else:
                ev_title = f"Refused with HTTP {http_status}"
                ev_detail = err_detail

        fresh_meta = inspect_disk_meta(WORK_DISK) if ok else None

        with self._lock:
            self._ota_pushing = False
            self._transfer["active"] = False
            if ok:
                self._transfer["bytes_written"] = int(self._transfer["total_bytes"])
            self._transfer["phase"] = "staged" if ok else "rejected"
            self._transfer["last_http_status"] = http_status
            self._transfer["last_message"] = msg
            if fresh_meta is not None:
                self._disk_meta = fresh_meta
                if self._target_status is not None:
                    self._target_status = {**self._target_status, "meta": dict(fresh_meta)}
            if ok:
                # Successful full flash clears any prior interrupted-write stain on target_slot
                if self._disk_stain["slot"] == target_slot:
                    self._disk_stain = {
                        "slot": None,
                        "bytes_written": 0,
                        "total_bytes": 0,
                        "ifs_size": 0,
                        "root_size": 0,
                        "ts": None,
                    }
            line = self._append_serial(f"console: {msg}")
            self._record_event(level, ev_title, ev_detail)
            if ok and reboot and not deferred_reboot:
                self._reboot_epoch += 1
                self._awaiting_uefi_banner = True
                self._vm_state = "booting"
                self._agent_reachable = False
                self._target_status = None
                self._hang_event_logged = False
                self._meta_recovery_logged = False
                self._trial_committed = False
                self._self_test_event_id = None
                self._last_boot_reason = "ota_trial"
                bp_fresh = self._fresh_boot_pipeline("ovmf")
                bp_fresh["booting_slot"] = staged_slot
                bp_fresh["boot_mode"] = "TRIAL"
                self._boot_pipeline = bp_fresh
                self._record_event(
                    "info",
                    f"Rebooting into Slot {staged_slot}",
                    f"Bootloader tries Slot {staged_slot} once under hardware watchdog",
                )

        if fresh_meta is None:
            self._refresh_disk_meta()
        self._broadcast("serial", {"line": line})
        self.broadcast_state()

        if ok and deferred_reboot:
            time.sleep(0.85)
            try:
                rconn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                try:
                    rconn.request("POST", "/reboot", headers={"Connection": "close"})
                    rresp = rconn.getresponse()
                    rresp.read()
                finally:
                    rconn.close()
            except Exception as exc:
                return {"ok": False, "error": f"Staged Slot {staged_slot}, but reboot failed: {exc}"}

            with self._lock:
                self._reboot_epoch += 1
                self._awaiting_uefi_banner = True
                self._vm_state = "booting"
                self._agent_reachable = False
                self._target_status = None
                self._hang_event_logged = False
                self._meta_recovery_logged = False
                self._trial_committed = False
                self._self_test_event_id = None
                self._last_boot_reason = "ota_trial"
                bp_fresh = self._fresh_boot_pipeline("ovmf")
                bp_fresh["booting_slot"] = staged_slot
                bp_fresh["boot_mode"] = "TRIAL"
                self._boot_pipeline = bp_fresh
                rline = self._append_serial(f"console: rebooting into staged slot {staged_slot} via POST /reboot")
                self._record_event(
                    "info",
                    f"Rebooting into Slot {staged_slot}",
                    f"Bootloader tries Slot {staged_slot} once under hardware watchdog",
                )
            self._broadcast("serial", {"line": rline})
            self.broadcast_state()

        return {
            "ok": ok,
            "http_status": http_status,
            "message": msg if ok else None,
            "error": None if ok else msg,
            "response": resp_body,
        }

    def _update_boot_pipeline_from_line(self, proc: subprocess.Popen[bytes], text: str) -> bool:
        """Parse real UEFI/QNX serial lines into live hardware pipeline telemetry."""
        changed = False
        with self._lock:
            if self._proc is not proc:
                return False
            bp = self._boot_pipeline

            if "plexor-uefi: QNX 8.0 A/B boot switcher" in text:
                prev_slot = bp["booting_slot"] if bp["stage"] == "ovmf" else None
                prev_mode = bp["boot_mode"] if bp["stage"] == "ovmf" else None
                self._reboot_epoch += 1
                self._awaiting_uefi_banner = True
                self._vm_state = "booting"
                self._agent_reachable = False
                self._target_status = None
                self._hang_event_logged = False
                self._trial_committed = False
                self._self_test_event_id = None
                fresh = self._fresh_boot_pipeline("uefi")
                fresh["booting_slot"] = prev_slot
                fresh["boot_mode"] = prev_mode
                self._boot_pipeline = fresh
                return True

            if "previous boot reset by watchdog" in text:
                bp["wdt_reset_seen"] = True
                self._record_event(
                    "error",
                    "Watchdog fired",
                    "Hardware watchdog forced a reset",
                )
                changed = True

            if "plexor-uefi: recovery required:" in text:
                self._record_event("error", "Recovery required", text.split("recovery required:", 1)[1].strip())
                return True

            if (
                "plexor-uefi: metadata copy0=" in text
                and self._last_boot_reason == "power_cut_recovery"
                and not self._meta_recovery_logged
            ):
                self._meta_recovery_logged = True
                self._record_event(
                    "info",
                    "Reading boot records",
                    "UEFI is selecting a slot after the power cut",
                )
                changed = True

            m_slot = BOOT_SLOT_RE.search(text)
            if m_slot:
                bp["boot_mode"] = m_slot.group(1)
                bp["booting_slot"] = m_slot.group(2)
                if not bp["rollback_triggered"]:
                    bp["stage"] = "uefi"
                changed = True

            m_rb = ROLLBACK_SLOT_RE.search(text)
            if m_rb:
                restored_slot = m_rb.group(1)
                failed_slot = "B" if restored_slot == "A" else "A"
                bp["boot_mode"] = "ROLLBACK"
                bp["booting_slot"] = restored_slot
                bp["rollback_triggered"] = True
                bp["stage"] = "rollback"
                self._last_boot_reason = "rollback"
                self._record_event(
                    "warn",
                    "Rolled back automatically",
                    f"Slot {failed_slot} was never confirmed · bootloader restoring Slot {restored_slot}",
                )
                changed = True

            m_wdt = WDT_ARM_RE.search(text)
            if m_wdt:
                wdt_sec = int(m_wdt.group(1))
                bp["wdt_armed"] = True
                bp["wdt_window_sec"] = wdt_sec
                bp["wdt_armed_at_ms"] = int(time.time() * 1000)
                bp["stage"] = "wdt_armed"
                self._record_event(
                    "warn",
                    "Watchdog armed",
                    f"Hardware timer running ({wdt_sec}s) before OS starts",
                )
                changed = True

            if "qnx: booting Neutrino 8.0 (v" in text:
                m_ver = BOOT_VER_RE.search(text)
                ver_txt = format_short_ver(m_ver.group(1)) if m_ver else ""
                slot_hint = bp["booting_slot"] or (self._disk_meta or {}).get("active_slot", "A")
                # Keep rollback banner visible until the recovered slot comes online
                if not bp["rollback_triggered"]:
                    bp["stage"] = "kernel"
                self._record_event(
                    "info",
                    "Kernel starts",
                    f"QNX 8.0 {ver_txt} starting on Slot {slot_hint}".replace("  ", " "),
                )
                changed = True
            elif "qnx: startup stalled" in text:
                bp["stage"] = "hang_or_fail"
                if not self._hang_event_logged:
                    self._hang_event_logged = True
                    self._record_event(
                        "error",
                        "Boot stalls",
                        "Startup paused · awaiting hardware watchdog reset",
                    )
                changed = True
            elif "plexord: listening on" in text:
                self._awaiting_uefi_banner = False
                if not bp["rollback_triggered"] and bp["stage"] != "hang_or_fail":
                    bp["stage"] = "network"
                self._poll_wake.set()
                changed = True
            elif "plexor-verify: verifying slot" in text:
                bp["stage"] = "verify"
                bp["checks"] = []
                self._self_test_event_id = None
                if bp["boot_mode"] == "TRIAL":
                    self._self_test_event_id = self._record_event(
                        "info",
                        "Health checks",
                        "Running boot health checks on the new OS",
                    )
                changed = True
            elif "plexor-verify: verification failed" in text:
                bp["stage"] = "hang_or_fail"
                self._record_event(
                    "error",
                    "Commit vetoed",
                    "Update stays unconfirmed · hardware watchdog stays armed",
                )
                changed = True
            elif "plexor-verify: slot " in text and ("committed," in text or "confirmed," in text):
                bp["stage"] = "committed"
                bp["wdt_armed"] = False
                if "committed," in text:
                    self._trial_committed = True
                self._awaiting_uefi_banner = False
                self._poll_wake.set()
                changed = True
            else:
                m_chk = VERIFY_CHECK_RE.search(text)
                if m_chk:
                    chk_name = m_chk.group(1).strip()
                    chk_ok = m_chk.group(2) == "pass"
                    bp["checks"].append({
                        "name": chk_name,
                        "status": "pass" if chk_ok else "fail",
                    })
                    if bp["wdt_armed"] and chk_ok and (chk_name == "ota_http" or chk_name.startswith("hook:")):
                        # plexor-verify pets i6300esb right before each checks.d hook, reloading the hardware window
                        bp["wdt_armed_at_ms"] = int(time.time() * 1000)
                    if self._self_test_event_id is not None:
                        passed = sum(1 for c in bp["checks"] if c["status"] == "pass")
                        total = len(bp["checks"])
                        self._update_event_detail(
                            self._self_test_event_id,
                            f"{passed} of {total} health checks passed",
                        )
                    if not chk_ok:
                        self._record_event(
                            "error",
                            "Health check failed",
                            f"Check '{chk_name}' failed · OS booted, app is unhealthy",
                        )
                    changed = True
        return changed

    def _serial_reader(self, proc: subprocess.Popen[bytes]) -> None:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        buf = b""
        batch: list[dict[str, Any]] = []
        last_flush = time.monotonic()

        while not self._stop_flag.is_set():
            rlist, _, _ = select.select([fd], [], [], 0.05)
            now = time.monotonic()
            if not rlist:
                if batch:
                    self._broadcast("serial", {"lines": batch})
                    batch = []
                    last_flush = now
                if proc.poll() is not None:
                    break
                continue
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            parts = buf.split(b"\n")
            buf = parts[-1]
            state_dirty = False
            for raw_line in parts[:-1]:
                text = raw_line.decode("utf-8", errors="replace")
                if text.strip() == "":
                    continue
                entry = self._append_serial(text)
                batch.append(entry)
                if self._update_boot_pipeline_from_line(proc, entry["text"]):
                    state_dirty = True

            if state_dirty:
                self._refresh_disk_meta()
                self.broadcast_state()

            if batch and (now - last_flush >= 0.05 or len(batch) >= 12):
                self._broadcast("serial", {"lines": batch})
                batch = []
                last_flush = now

        if buf:
            text = buf.decode("utf-8", errors="replace").strip()
            if text:
                batch.append(self._append_serial(text))
        if batch:
            self._broadcast("serial", {"lines": batch})

        rc = proc.wait()
        with self._lock:
            if self._proc is proc:
                self._proc = None
                was_cut = self._vm_state == "power_cut"
                if not was_cut:
                    self._vm_state = "off"
                self._agent_reachable = False
                self._target_status = None
                line = self._append_serial(f"console: QEMU exited (rc={rc})")
                if not was_cut and rc != 0:
                    self._record_event(
                        "error",
                        f"VM failed to start (rc={rc})",
                        "Check Inspector → Serial (disk image may be locked by another QEMU process)",
                    )
                self._broadcast("serial", {"line": line})
        self._refresh_disk_meta()
        self.broadcast_state()

    def _poll_loop(self) -> None:
        last_disk_poll = 0.0
        last_broadcast_sig = ""
        while not self._stop_flag.is_set():
            with self._lock:
                proc = self._proc
                port = self._vm_port
                ota_pushing = self._ota_pushing
                awaiting_uefi = self._awaiting_uefi_banner
                req_epoch = self._reboot_epoch
                vm_state_before = self._vm_state

            alive = proc is not None and proc.poll() is None
            if alive and port is not None and not awaiting_uefi:
                try:
                    code, st = target_http_get(port, "/status", timeout=1.2)
                    if code == 200:
                        with self._lock:
                            if self._proc is proc and self._reboot_epoch == req_epoch:
                                cur_seq = int((self._disk_meta or {}).get("seq", 0))
                                new_seq = int(st.get("meta", {}).get("seq", 0))
                                if new_seq < cur_seq:
                                    continue
                                meta_state = str(st.get("meta", {}).get("state", "UNKNOWN"))
                                # The HTTP listener starts before health checks, even on a cold boot.
                                if self._vm_state == "booting" and (
                                    meta_state != "CONFIRMED" or self._boot_pipeline["stage"] != "committed"
                                ):
                                    self._disk_meta = st.get("meta", self._disk_meta)
                                else:
                                    self._target_status = st
                                    self._disk_meta = st.get("meta", self._disk_meta)
                                    self._agent_reachable = True
                                    if self._vm_state != "running":
                                        was_committed = self._trial_committed
                                        was_rollback = (
                                            self._boot_pipeline["rollback_triggered"]
                                            or self._last_boot_reason == "rollback"
                                        )
                                        was_cut_recovery = self._last_boot_reason == "power_cut_recovery"
                                        self._vm_state = "running"
                                        self._last_transition_ts = now_hms()
                                        # Atomically settle boot pipeline when confirmed OS comes online
                                        self._boot_pipeline["stage"] = "idle"
                                        self._boot_pipeline["booting_slot"] = None
                                        self._boot_pipeline["boot_mode"] = None
                                        self._boot_pipeline["wdt_armed"] = False
                                        self._boot_pipeline["wdt_reset_seen"] = False
                                        self._boot_pipeline["rollback_triggered"] = False
                                        self._trial_committed = False
                                        if self._transfer["phase"] == "staged":
                                            self._transfer["phase"] = "idle"
                                        self._last_boot_reason = "online"
                                        run_slot = str(st.get("running_slot", "A"))
                                        run_ver = format_short_ver(str(st.get("version", "?")))
                                        if was_committed:
                                            self._record_event(
                                                "ok",
                                                "Update committed",
                                                f"Slot {run_slot} is now running {run_ver} · watchdog disarmed",
                                            )
                                        elif was_rollback:
                                            self._record_event(
                                                "ok",
                                                f"Slot {run_slot} running again",
                                                f"{run_ver} restored automatically · health checks passed",
                                            )
                                        elif was_cut_recovery:
                                            self._record_event(
                                                "ok",
                                                "Cold boot complete",
                                                f"Slot {run_slot} running {run_ver} · health checks passed",
                                            )
                                        else:
                                            self._record_event(
                                                "ok",
                                                f"Slot {run_slot} running",
                                                f"{run_ver} confirmed · /data mounted · ready for updates",
                                            )
                                    ota = st.get("ota", {})
                                    if self._ota_pushing and ota.get("in_progress"):
                                        bw = int(ota.get("bytes_written", 0))
                                        if bw > 0:
                                            self._transfer["active"] = True
                                            self._transfer["bytes_written"] = max(
                                                int(self._transfer["bytes_written"]), bw
                                            )
                                            self._transfer["phase"] = str(ota.get("last_result", "flashing"))
                                            if not self._write_event_logged:
                                                self._write_event_logged = True
                                                t_slot = str(self._transfer.get("target_slot") or "B")
                                                r_slot = str(st.get("running_slot", "A" if t_slot == "B" else "B"))
                                                self._record_event(
                                                    "accent",
                                                    f"Writing to Slot {t_slot}",
                                                    f"Signature verified · running Slot {r_slot} is never touched",
                                                )
                except Exception:
                    with self._lock:
                        # Never drop agent_reachable mid-upload (heavy raw disk fsync can briefly stall /status)
                        if (
                            self._proc is proc
                            and self._reboot_epoch == req_epoch
                            and self._vm_state == "running"
                            and not self._ota_pushing
                        ):
                            self._agent_reachable = False

            now = time.monotonic()
            if (not alive or not self._agent_reachable) and (now - last_disk_poll >= 1.0):
                self._refresh_disk_meta()
                last_disk_poll = now

            snap = self.snapshot()
            sig = json.dumps(
                {
                    "vm": snap["vm"],
                    "target": snap["target"],
                    "disk_meta": snap["disk_meta"],
                    "transfer": snap["transfer"],
                    "boot_pipeline": snap["boot_pipeline"],
                    "disk_stain": snap["disk_stain"],
                    "events_top": snap["events"][0]["id"] if snap["events"] else 0,
                },
                sort_keys=True,
                separators=(",", ":"),
            )
            if sig != last_broadcast_sig:
                last_broadcast_sig = sig
                self._broadcast("state", snap)

            interval = 0.05 if ota_pushing else (0.12 if vm_state_before == "booting" else 0.45)
            self._poll_wake.wait(timeout=interval)
            self._poll_wake.clear()

    def shutdown(self) -> None:
        self._stop_flag.set()
        self._poll_wake.set()
        with self._lock:
            proc = self._proc
            self._proc = None
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def make_handler(ctrl: MissionControlController) -> type[BaseHTTPRequestHandler]:
    dist_real = os.path.realpath(DIST_DIR)

    class ConsoleHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Keep stdout clean for console startup & error messages
            return

        def _send_json(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any]:
            clen = int(self.headers.get("Content-Length", "0"))
            if clen <= 0:
                return {}
            if clen > 1024 * 1024:
                raise ValueError("JSON body too large")
            raw = self.rfile.read(clen)
            return json.loads(raw.decode("utf-8"))

        def _handle_sse(self) -> None:
            q, initial_snap, serial_hist = ctrl.subscribe_sse()
            self.close_connection = True
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            try:
                self._write_sse("state", json.dumps(initial_snap, separators=(",", ":")))
                if serial_hist:
                    self._write_sse("serial", json.dumps({"lines": serial_hist}, separators=(",", ":")))

                while True:
                    try:
                        ev_name, data = q.get(timeout=5.0)
                        self._write_sse(ev_name, data)
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                ctrl.unsubscribe_sse(q)

        def _write_sse(self, event_name: str, data: str) -> None:
            frame = f"event: {event_name}\ndata: {data}\n\n".encode("utf-8")
            self.wfile.write(frame)
            self.wfile.flush()

        def _serve_static(self, url_path: str) -> None:
            rel = url_path.lstrip("/")
            if not rel:
                rel = "index.html"
            candidate = os.path.realpath(os.path.join(dist_real, rel))
            if not (candidate == dist_real or candidate.startswith(dist_real + os.sep)):
                self._send_json(403, {"ok": False, "error": "forbidden"})
                return
            if not os.path.isfile(candidate):
                candidate = os.path.join(dist_real, "index.html")
            if not os.path.isfile(candidate):
                self._send_json(503, {"ok": False, "error": "SolidJS console UI not built (run 'make console-ui')"})
                return

            ctype, _ = mimetypes.guess_type(candidate)
            if not ctype:
                ctype = "application/octet-stream"
            with open(candidate, "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache" if candidate.endswith(".html") else "public, max-age=3600")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/api/state":
                self._send_json(200, ctrl.snapshot())
                return
            if parsed.path == "/api/events":
                self._handle_sse()
                return
            if parsed.path == "/api/health":
                self._send_json(200, {"ok": True})
                return
            self._serve_static(parsed.path)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            try:
                if parsed.path == "/api/vm/boot":
                    res = ctrl.boot_vm()
                    self._send_json(200 if res["ok"] else 409, res)
                    return
                if parsed.path == "/api/vm/power-cut":
                    res = ctrl.power_cut()
                    self._send_json(200 if res["ok"] else 409, res)
                    return
                if parsed.path == "/api/vm/reset-disk":
                    res = ctrl.reset_disk()
                    self._send_json(200 if res["ok"] else 409, res)
                    return
                if parsed.path == "/api/ota/reboot":
                    res = ctrl.trigger_clean_reboot()
                    self._send_json(200 if res["ok"] else 502, res)
                    return
                if parsed.path == "/api/ota/push":
                    body = self._read_json_body()
                    res = ctrl.push_bundle(
                        bundle_id=str(body.get("bundle_id", "")),
                        reboot=bool(body.get("reboot", True)),
                        tamper=str(body.get("tamper", "none")),
                        cut_power_at_mb=(
                            int(body["cut_power_at_mb"])
                            if body.get("cut_power_at_mb") is not None
                            else None
                        ),
                        pace=bool(body.get("pace", True)),
                    )
                    self._send_json(200, res)
                    return
                if parsed.path == "/api/ota/upload":
                    qs = parse_qs(parsed.query)
                    reboot = qs.get("reboot", ["1"])[0] == "1"
                    name = qs.get("name", ["upload.pxb"])[0]
                    clen = int(self.headers.get("Content-Length", "0"))
                    if clen <= 0 or clen > 50 * 1024 * 1024:
                        self._send_json(400, {"ok": False, "error": "Invalid upload size (max 50 MiB)"})
                        return
                    raw = self.rfile.read(clen)
                    res = ctrl.push_bundle(raw_bytes=raw, custom_name=name, reboot=reboot)
                    self._send_json(200, res)
                    return
                self._send_json(404, {"ok": False, "error": "not_found"})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})

    return ConsoleHandler


def main() -> int:
    if os.environ.get("PLEXOR_IN_DOCKER") != "1":
        sys.exit("ERROR: host/console/server.py must run inside the Plexor Docker container (use 'make console').")

    ap = argparse.ArgumentParser(description="Plexor Mission Control Server")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=3000)
    ap.add_argument("--no-autostart", action="store_true", help="Do not auto-boot QEMU on server start")
    args = ap.parse_args()

    global WORK_DISK, WORK_VARS
    if args.port != 3000:
        WORK_DISK = os.path.join(BUILD, f"console-work-{args.port}.img")
        WORK_VARS = WORK_DISK + ".ovmf_vars.fd"

    ctrl = MissionControlController()
    atexit.register(ctrl.shutdown)

    def _sig_handler(_signum: int, _frame: Any) -> None:
        ctrl.shutdown()
        os._exit(0)

    signal.signal(signal.SIGINT, _sig_handler)
    signal.signal(signal.SIGTERM, _sig_handler)

    if not args.no_autostart:
        ctrl.boot_vm()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(ctrl))
    server.daemon_threads = True
    print(f"[plexor-console] Mission Control live at http://localhost:{args.port}/ (Ctrl-C to stop)", flush=True)
    try:
        server.serve_forever()
    finally:
        ctrl.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
