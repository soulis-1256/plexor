# QOTA — Power-Cut & Crash-Resilient A/B OS OTA for QNX 8.0

A clean-room, QNX-native A/B operating-system updater, freestanding UEFI slot switcher, and hardware-watchdog rollback engine for **QNX Neutrino 8.0** (`x86_64` UEFI + GPT).

> **Architecture, invariants, threat model, and code standards:** see [SPEC.md](SPEC.md).

## Current Status — Milestone 0 Verified Live
- Freestanding 20 KB PE32+ UEFI A/B slot switcher (`uefi/bootx64.c`, zero EDK2/gnu-efi dependencies)
- Raw GPT ping-pong metadata partition (`OTA_META`) with monotonic sequence numbers and IEEE CRC32
- Full A/B separation (`SLOT_A.EFI` + `ROOT_A`, `SLOT_B.EFI` + `ROOT_B`, persistent `DATA`)
- Early-boot Intel `i6300esb` PCI hardware watchdog armed in UEFI **before** chainloading QNX on trial boots, with QNX userspace pet/commit/disarm (`qnx/wdt/qota_wdt.c`)
- Automated live QEMU + OVMF verification (`make smoke`):
  1. Healthy Slot A cold boot + `ROOT_A` mount
  2. Deliberately hanging Slot B -> real `i6300esb` hardware reset -> automatic UEFI rollback to Slot A (~10s)
  3. Healthy Slot B trial boot -> QNX commit & hardware watchdog disarm (verified surviving past WDT window)

## Prerequisites (Docker Required)

All builds and live QEMU tests run exclusively inside the pinned QOTA Docker container (`Dockerfile`), eliminating host OS and package-version drift across Linux and Windows WSL2.

1. **Docker** (Docker Engine on Linux, or Docker Desktop with WSL2 backend on Windows)
2. **QNX SDP 8.0** installed locally at `~/qnx800` with your license in `~/.qnx` (override via `QNX_SDP_DIR` / `QNX_CFG_DIR`)

Neither `~/qnx800` nor `~/.qnx` is ever copied into the Docker image — both are bind-mounted strictly read-only at runtime.

## Quickstart

Every `make` target automatically builds the container image on first run and executes inside Docker:

```bash
make smoke      # Build all artifacts + run all 3 live QEMU verification tests
make run-hang   # Interactive QEMU boot (zero-root, OVMF + i6300esb, Ctrl-A X to exit)
make run-good   # Interactive QEMU boot with healthy Slot B image
make shell      # Open an interactive shell inside the pinned QOTA container
make image      # Rebuild the Docker image after Dockerfile changes
make clean      # Remove build/ artifacts
```
