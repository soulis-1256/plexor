# Plexor

**Power-cut & crash-resilient A/B OS update engine, freestanding UEFI slot switcher, and hardware-watchdog rollback subsystem for QNX Neutrino 8.0.**

Plexor provides the missing full-OS A/B update layer for QNX 8.0 (`x86_64` UEFI + GPT): cryptographic bundle verification, dual-slot OS separation, raw ping-pong boot metadata, early-boot PCI hardware watchdog protection, and automatic rollback on kernel hang or failed boot.

- **Technical architecture, invariants & threat model:** [SPEC.md](SPEC.md)
- **Milestone progress & delivery plan:** [ROADMAP.md](ROADMAP.md)

## Key Capabilities

- **Freestanding UEFI A/B Slot Switcher (`uefi/bootx64.c`)** — 20 KB zero-dependency PE32+ `BOOTX64.EFI` built with `clang` + `lld-link` (no EDK2 or `gnu-efi`).
- **Power-Cut-Safe Ping-Pong Metadata (`include/plexor_meta.h`)** — Dedicated raw GPT partition (`PLEXOR_META`) storing dual 4 KiB blocks protected by magic header, monotonic sequence counter, and IEEE CRC32; state transitions strictly write to the older copy.
- **Early-Boot Hardware Watchdog Rollback** — Arms QEMU's Intel `i6300esb` PCI watchdog (`8086:25AB`) in UEFI **before** chainloading QNX on trial boots; QNX userspace pets, commits, and disarms the watchdog only after health checks pass.
- **Full-OS A/B Isolation** — Separate Slot A / Slot B QNX IFS boot images and QNX6 root filesystems (`ROOT_A` / `ROOT_B`), plus a persistent `DATA` partition preserved across updates and rollbacks.
- **Standalone & Fleet-Manager Agnostic** — Ships as a self-contained QNX-native A/B OTA engine exposing `/dev/ota/*` and HTTP `:8080`, plus a SolidJS Mission Control Console for live hardware-in-the-loop operations and fault injection.

## Prerequisites

All builds and live QEMU tests run exclusively inside the pinned Docker container (`Dockerfile`), eliminating host OS and toolchain drift across Linux and Windows WSL2.

1. **Docker** (Docker Engine on Linux, or Docker Desktop with WSL2 backend on Windows)
2. **QNX SDP 8.0** installed locally at `~/qnx800` with your license in `~/.qnx` (override via `QNX_SDP_DIR` / `QNX_CFG_DIR`)

Neither `~/qnx800` nor `~/.qnx` is ever copied into the Docker image — both are bind-mounted strictly read-only at runtime.

## Quickstart

Every `make` target automatically builds the container image on first run and executes inside Docker:

```bash
make smoke       # Build all artifacts and run the live QEMU verification suite
make console     # Launch the production SolidJS Mission Control Console on http://localhost:3000
make console-dev # Launch SolidJS Vite HMR (:5173) + live QEMU backend (:3000) without restarting QEMU
make run-ota    # Interactive QEMU boot ready for live TCP OTA pushes (:8080)
make run-hang   # Interactive QEMU boot (zero-root, OVMF + i6300esb; Ctrl-A X to exit)
make run-good   # Interactive QEMU boot with healthy Slot B candidate image
make shell      # Open an interactive shell inside the Plexor container
make image      # Rebuild the Docker image after Dockerfile changes
make clean      # Remove build/ artifacts
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
