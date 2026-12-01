# QOTA — Power-Cut & Crash-Resilient A/B OS OTA for QNX 8.0

A clean-room, QNX-native A/B operating-system updater, freestanding UEFI slot switcher, and hardware-watchdog rollback engine for **QNX Neutrino 8.0** (`x86_64` UEFI + GPT).

> **Architecture, invariants, threat model, and code standards:** see [SPEC.md](SPEC.md).

## Current Status — Milestone 0 Verified Live
- Freestanding 20 KB PE32+ UEFI A/B slot switcher (`uefi/bootx64.c`, zero EDK2/gnu-efi dependencies)
- Raw GPT ping-pong metadata partition (`OTA_META`) with monotonic sequence numbers and IEEE CRC32
- Full A/B separation (`SLOT_A.EFI` + `ROOT_A`, `SLOT_B.EFI` + `ROOT_B`, persistent `DATA`)
- Early-boot Intel `i6300esb` PCI hardware watchdog armed in UEFI **before** chainloading QNX on trial boots, with QNX userspace pet/commit/disarm (`qnx/wdt/qota_wdt.c`)
- Automated live QEMU + OVMF verification (`make smoke` / `make docker-smoke`):
  1. Healthy Slot A cold boot + `ROOT_A` mount
  2. Deliberately hanging Slot B -> real `i6300esb` hardware reset -> automatic UEFI rollback to Slot A (~10s)
  3. Healthy Slot B trial boot -> QNX commit & hardware watchdog disarm (verified surviving past WDT window)

## Quickstart (Recommended: Docker — Linux & WSL2)

Your QNX SDP 8.0 (`~/qnx800`) and license (`~/.qnx`) are bind-mounted at runtime and **never** baked into the Docker image.

```bash
# 1. Build the reproducible host toolchain + QEMU/OVMF container (once)
make docker-build

# 2. Build all artifacts (UEFI, QNX IFSs, GPT disks) and run all live QEMU tests inside Docker
make docker-smoke
```

## Quickstart (Native Linux Host)

Requires `clang`, `lld`, `mtools`, `dosfstools`, `parted`, `python3`, `qemu-system-x86_64`, `ovmf`, and QNX SDP 8.0.6 in `~/qnx800`.

```bash
make smoke          # Build everything + run all 3 live QEMU verification tests
make run-hang       # Interactive QEMU boot (zero-root, OVMF + i6300esb)
```
