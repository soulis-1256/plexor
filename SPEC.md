# QOTA — Technical Specification & Architecture (`SPEC.md`)

**Project:** QOTA — Power-Cut & Crash-Resilient A/B OS OTA Engine for QNX Neutrino 8.0
**Target Reference Platform:** x86_64 UEFI + GPT + Intel 6300ESB PCI Hardware Watchdog (QEMU Q35 + OVMF & x86_64 UEFI hardware)
**License:** MIT (open-source, clean-room C11)

---

## 1. Purpose & Positioning

QNX SDP 8.0 ships `mkqnximage --update`, which overwrites the single live partition in place via `dd` with no signature checks and no rollback. In November 2026, Northern.tech ported Mender Client 5.2.0 to QNX 8.0 (`qnx-ports/aports/extra/mender`), delivering **single-file and directory deployments only** — with no rootfs A/B update module, no bootloader slot switching, and no hardware-watchdog rollback.

**QOTA** fills that missing full-OS layer:
- **Primary identity:** A standalone, clean-room, QNX-native A/B OS update engine + freestanding UEFI slot switcher + hardware-watchdog rollback subsystem (*the RAUC / efibootguard equivalent for QNX 8.0*).
- **Secondary interoperability:** Exposes a clean **Mender v3 Update Module adapter** (`qota-mender-module`) so teams already using Mender 5.2.0 on QNX 8.0 can drop QOTA straight into `/usr/share/mender/modules/v3/`.
- **Terminology rule:** Never claim "unbrickable" in technical documentation. State exact guarantees and explicit threat-model boundaries (Section 6).

---

## 2. System Architecture & Modularity

QOTA strictly separates **platform-independent QNX OTA logic (~80%)** from **hardware-specific boot and watchdog adapters (~20%)** so new boards (ARM64 UEFI, U-Boot, Intel TCO, AMD SP5100, BCM2712) can be added without touching the OTA core.

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Host / Fleet Control Plane (Python / Web UI / CLI)                      │
│  - Ed25519 bundle signer (qota-bundle)                                  │
│  - Mission Control Fleet Console (live Slot A/B, WDT countdown, faults) │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP/TCP (QEMU user-net, zero root)
┌───────────────────────────────────▼─────────────────────────────────────┐
│ QNX Neutrino 8.0 Target (Platform-Independent Core)                     │
│  - /dev/ota Resource Manager (qotad): Ed25519 + SHA-256 verify,         │
│    streaming inactive-slot flasher, state transitions, JSON status API  │
│  - Boot Healthcheck & Watchdog Service (qota-healthd / qota_wdt)        │
│  - Pluggable Watchdog HAL (qota_wdt_ops_t -> i6300esb reference driver) │
│  - Ping-Pong Metadata Library (libqotameta -> raw GPT OTA_META)         │
│  - Optional Mender v3 Update Module adapter                             │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ Raw GPT OTA_META + i6300esb PCI
┌───────────────────────────────────▼─────────────────────────────────────┐
│ Early-Boot Firmware Layer (Hardware-Specific Adapter)                   │
│  - Freestanding PE32+ UEFI Switcher (uefi/bootx64.c, 20 KB)             │
│    1. Detects & clears i6300esb previous_reboot_flag                    │
│    2. Reads dual ping-pong OTA_META copies, verifies CRC32              │
│    3. Decrements trial counter OR triggers automatic rollback           │
│    4. Arms i6300esb hardware watchdog BEFORE LoadImage/StartImage       │
│    5. Chainloads target QNX 8.0 UEFI IFS (Slot A or Slot B)             │
└─────────────────────────────────────────────────────────────────────────┘
```

### Repository Structure

```text
.
├── Dockerfile                  # Reproducible Ubuntu 24.04 host build + QEMU/OVMF env (bind-mounts QNX SDP)
├── Makefile                    # Docker-only single-command build and QEMU test targets
├── SPEC.md                     # Architectural decisions, invariants, threat model, code standards
├── README.md                   # Quickstart and project overview
├── include/
│   ├── qota_meta.h             # Shared 128-byte ping-pong metadata ABI, GUIDs, CRC32, i6300esb defs
│   ├── qota_wdt_hal.h          # (M1) Pluggable hardware watchdog interface (qota_wdt_ops_t)
│   └── qota_bundle.h           # (M1) Signed update bundle binary format (Ed25519 + SHA-256)
├── uefi/
│   ├── efi_min.h               # Minimal exact UEFI 2.x x86_64 ABI definitions (zero EDK2/gnu-efi deps)
│   └── bootx64.c               # Freestanding UEFI slot switcher + early i6300esb arming
├── qnx/
│   ├── wdt/                    # Hardware watchdog drivers (i6300esb) & qota_wdt CLI
│   ├── libmeta/                # (M1) Shared QNX/host raw GPT ping-pong metadata library
│   ├── agent/                  # (M1) QNX /dev/ota resource manager, Ed25519 verify, streaming flasher
│   ├── healthd/                # (M2) Boot verification daemon & WDT petter/committer
│   └── mender/                 # (M3) Drop-in Mender v3 Update Module adapter
├── images/                     # Minimal QNX 8.0 UEFI IFS buildfiles (Slot A, Slot B good, Slot B hang)
├── host/
│   └── console/                # (M2) Fleet Control Web UI & HTTP server
├── tools/
│   ├── docker-dev.sh           # Non-root Docker runner (Linux + WSL2 + KVM passthrough)
│   ├── qota_meta_tool.c        # Host CLI to init/dump/trial/commit OTA_META on raw files or GPT disks
│   ├── make_gpt_disk.py        # Deterministic, zero-root GPT disk assembler (1 MiB aligned)
│   └── run_qemu.sh             # Zero-root QEMU Q35 + OVMF + i6300esb launcher
└── tests/
    └── m0_smoke_test.py        # Automated live QEMU end-to-end verification suite
```

---

## 3. Disk Layout & Full-OS A/B Separation

### Current (Milestone 0 — Proven Live)

| Part # | GPT Name | Type GUID | Size | Role |
|---|---|---|---|---|
| 1 | `ESP` | `C12A7328-F81F-11D2-BA4B-00A0C93EC93B` (EFI) | 64 MiB | `\EFI\BOOT\BOOTX64.EFI`, `\EFI\QNX\SLOT_A.EFI`, `\EFI\QNX\SLOT_B.EFI` |
| 2 | `OTA_META` | `514E584F-5441-4D45-5441-000000000001` | 1 MiB | Raw ping-pong A/B state (Copy 0 @ `0x0000`, Copy 1 @ `0x1000`) |
| 3 | `ROOT_A` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot A `/system` (`/dev/hd0.qnx6.2`) |
| 4 | `ROOT_B` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot B `/system` (`/dev/hd0.qnx6.3`) |
| 5 | `DATA` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Persistent `/data` shared across updates/rollbacks (`/dev/hd0.qnx6.4`) |

### Milestone 1 Upgrade — Eliminating FAT32 Writes During OTA
In Milestone 1, `SLOT_A.EFI` and `SLOT_B.EFI` move out of the FAT32 `ESP` into **two dedicated raw GPT partitions (`IFS_A`, `IFS_B`, 16 MiB each)** loaded directly by `BOOTX64.EFI` via `EFI_BLOCK_IO_PROTOCOL` + `LoadImage(SourceBuffer)` (using `[image=64m]` to avoid OVMF low-memory collisions).

**Why:** Once `IFS_A` and `IFS_B` are raw partitions, an OTA update **never mounts or writes to the FAT32 ESP at all**. `BOOTX64.EFI` stays completely untouched on a read-only ESP, closing the FAT32 dirty-table power-loss vector entirely.

---

## 4. Ping-Pong Metadata & Boot State Machine

### On-Disk Invariants (`include/qota_meta.h`)
- Fixed **128-byte packed struct** (`_Static_assert(sizeof(qota_meta_t) == 128)`), padded to 4 KiB blocks on disk.
- Stored twice on raw `OTA_META`: **Copy 0 at offset `0x0000` (LBA 0)** and **Copy 1 at offset `0x1000` (LBA 8)**.
- Protected by `magic == 0x41544F51` (`"QOTA"`), `version == 1`, bounds checks (`slot <= 1`, `state <= 2`), monotonic `uint64_t seq`, and IEEE 802.3 `crc32`.
- **Read rule:** Validate both copies. If both are valid, select the higher `seq`. If one is corrupt (e.g., mid-write power loss), seamlessly use the surviving valid copy.
- **Write rule:** Increment `seq = current.seq + 1`, recompute `crc32`, and write **strictly to the older/inactive copy** (`target_copy = 1 - current_copy`), followed by `FlushBlocks()` (UEFI) or `fsync()` (QNX). The previously authoritative copy is never overwritten in place.

### State Transitions

```
                  [Stage verified inactive slot]
  CONFIRMED (A) ──────────────────────────────────► TRIAL (active=A, pending=B, tries=N)
        ▲                                              │              │
        │                                              │ UEFI boot    │ UEFI boot
        │                                              │ (tries > 0)  │ (tries == 0)
        │                                              ▼              ▼
        │                                     [tries--, arm WDT,   ROLLBACK (active=A,
        │                                      boot Slot B]        rollback_count++,
        │                                       │         │        boot Slot A)
        │                          Health OK    │         │ Crash / Hang / WDT reset
        │                         (disarm WDT)  ▼         └───────► (next boot)
        └─────── CONFIRMED (B) ◄────────────────┘
```

---

## 5. Hardware Watchdog & Low-Level Notes

1. **Early-Boot Arming:** `BOOTX64.EFI` arms QEMU's Intel `i6300esb` PCI watchdog (`VID=0x8086, DID=0x25AB`) **before** calling `LoadImage`/`StartImage` on every `TRIAL` boot. Even a dead-on-arrival IFS or early kernel hang cannot bypass rollback.
2. **Watchdog Reset Detection:** On the next boot, `BOOTX64.EFI` reads `ESB_RELOAD_REG` (`0x0C`) bits 9/12 (`previous_reboot_flag`), logs the hardware reset, clears the flag, and records `QOTA_LBF_WDT_RESET_SEEN` in `OTA_META`.
3. **Documented Platform Traps Solved in M0:**
   - **QNX UEFI fixed `ImageBase`:** `mkifsf_uefi` outputs `IMAGE_FILE_RELOCS_STRIPPED` images. `[image=20m]` collided with OVMF low RAM (`EFI_NOT_FOUND`); `[image=64m]` loads cleanly above OVMF allocations.
   - **Q35 AHCI PCIe MSI:** QEMU `-machine q35` + `devb-ahci` requires `/lib/dll/pci` resolving to `pci_cap-0x05.so` so AHCI enables MSI interrupts instead of stalled legacy INTx.
   - **QNX `libpci` vs. QEMU `i6300esb` config widths:** QNX's `pci_hw-Intel_x86.so` widens `pci_device_cfg_rd8`/`wr8`/`rd16` to 32-bit DWORD cycles, which QEMU's `wdt_i6300esb.c` ignores (strict `len == 1` on `0x68`, `len == 2` on `0x60`). QOTA uses `libpci` for PCI discovery and BAR0 MMIO mapping, paired with exact 8/16-bit x86 config I/O (`<hw/inout.h>`) inside the isolated `i6300esb` HAL driver.

---

## 6. Explicit Threat Model

### Protected Failure Modes
- **Mid-flash power loss** (`kill -9` QEMU during raw inactive-slot write): Active slot and authoritative `OTA_META` copy remain untouched; system boots prior OS cleanly.
- **Mid-metadata-write power loss:** Ping-pong copy semantics guarantee at least one valid CRC32-checked copy survives.
- **Tampered or unsigned update bundles:** Rejected via OpenSSL 3 Ed25519 signature + streaming SHA-256 verification before any disk sector is written or slot state changes.
- **Dead-on-arrival IFS / kernel panic / boot hang / broken services:** Hardware `i6300esb` watchdog armed in UEFI hard-resets the machine; UEFI exhausts `tries_left` and automatically boots the previous confirmed slot.
- **Rollback attack (downgrade prevention — M1):** Monotonic minimum build/epoch version enforced inside `OTA_META` before accepting bundles.

### Explicitly Out of Scope (Not Claimed)
- Physical corruption or replacement of host UEFI firmware (`OVMF` / SPI flash) or `BOOTX64.EFI` on the ESP (QOTA never writes to the ESP during updates).
- Hardware failure of the underlying storage medium (SSD/eMMC death) or physical JTAG/DMA hardware attacks.
- Non-x86_64 bootloaders (ARM64/U-Boot) in the initial release — supported architecturally via the shared `OTA_META` ABI, not shipped in binary form yet.

---

## 7. Build Environment & Docker Strategy

- **Mandatory Containerized Toolchain:** All builds and QEMU verification tests run **exclusively** inside the version-pinned **`Dockerfile`** (Ubuntu 24.04 with `clang`, `lld`, `mtools`, `dosfstools`, `parted`, `openssl`, `python3`, `qemu-system-x86`, `ovmf`). Running `make` on the host transparently dispatches into Docker via `tools/docker-dev.sh`, eliminating distro-specific toolchain and OVMF path drift across Linux and WSL2.
- **Host vs. Target Split:** QNX SDP 8.0.6 (`qcc`, `mkifs`, `mkqnx6fsimg`) compiles all QNX target artifacts inside the container using the host's read-only SDP mount.
- **License / EULA Compliance:** Neither `~/qnx800` nor `~/.qnx` is ever copied into a Docker image or committed to Git. `tools/docker-dev.sh` bind-mounts both `~/qnx800` (`/opt/qnx800:ro`) and `~/.qnx` (`/opt/qnx-cfg-ro:ro`) strictly read-only at runtime, copies `~/.qnx` into an ephemeral container-local `/tmp/qnx-home/.qnx` so QNX license lockfiles never modify host state, maps the caller's UID/GID (zero root-owned artifacts), and passes `/dev/kvm` automatically when available (Linux and WSL2).
- **Zero-Root QEMU:** Uses `-netdev user,hostfwd=...` — never requires `sudo`, `brctl`, `virbr0`, or host bridge configuration.

---

## 8. Code Quality & Review Standards

Every file committed to this repository must adhere to:
1. **Strict compilation:** `-std=c11` (or `-std=gnu11` on QNX) with `-Wall -Wextra -Werror`. Zero warnings across `clang`, `qcc`, and `mkifs`.
2. **Explicit ABI contracts:** All on-disk and wire structs are `packed`, fixed-width (`stdint.h`), versioned, CRC/hash-protected, and guarded by `_Static_assert` size checks.
3. **Bounded failure handling:** Every I/O, allocation, PCI, crypto, and syscall return value is checked; fail closed on any ambiguity (never guess a slot or ignore a bad CRC).
4. **No hidden magic:** Modules stay small, single-responsibility, and clearly commented — comments explain *invariants and why* (e.g., PCI config access widths, ping-pong write ordering), not obvious syntax.
5. **Automated hardware-in-the-loop verification:** Every milestone adds live QEMU fault-injection tests (never unit-tests-only) proving actual boot, crash, power-cut, and rollback behavior.

---

## 9. Milestone Plan

- **Milestone 0 (DONE):** Freestanding UEFI `BOOTX64.EFI`, raw GPT ping-pong `OTA_META`, dual QNX 8.0 UEFI slots + `ROOT_A`/`ROOT_B`/`DATA`, `i6300esb` early-boot arming + QNX userspace commit/disarm, 3/3 live QEMU tests passing, Dockerized build/test env.
- **Milestone 1:** Upgrade `IFS_A`/`IFS_B` to raw GPT partitions (zero ESP writes), modularize `qota_wdt_hal` + `libqotameta`, wire `io-sock` + `devs-vtnet_pci.so` networking, build Ed25519 bundle signer + QNX `/dev/ota` resource manager + streaming inactive-slot flasher + automated mid-flash `kill -9` power-cut tests.
- **Milestone 2:** Boot healthcheck daemon (`qota-healthd`), real-time Mission Control Web Fleet Console (live Slot A/B, ping-pong copy viewer, WDT countdown, tamper & power-kill triggers).
- **Milestone 3:** Drop-in Mender v3 Update Module adapter, clean-room code audit & refactor, end-to-end documentation/codelab, and <3-minute demo video.
