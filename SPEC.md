# Plexor — Technical Specification (`SPEC.md`)

**System:** Plexor — Power-Cut & Crash-Resilient A/B OS OTA Engine for QNX Neutrino 8.0
**Reference Platform:** x86_64 UEFI + GPT + Intel 6300ESB PCI Hardware Watchdog (QEMU Q35 + OVMF & x86_64 UEFI hardware)
**License:** Apache-2.0 (clean-room C11)

---

## 1. Purpose & Positioning

QNX SDP 8.0 provides `mkqnximage --update`, which overwrites the live partition in place via `dd` without signature checks or rollback. Northern.tech's Mender Client 5.2.0 port for QNX 8.0 (`qnx-ports/aports/extra/mender`) delivers **single-file and directory deployments only**, with no rootfs-image A/B update module, no bootloader slot switching, and no hardware-watchdog rollback.

**Plexor** supplies that full-OS resilience layer:
- **Primary identity:** A standalone, clean-room, QNX-native A/B OS update engine, freestanding UEFI slot switcher, and hardware-watchdog rollback subsystem (*the RAUC / efibootguard equivalent for QNX 8.0*).
- **Fleet-manager agnostic boundary:** Exposes native QNX `/dev/ota/status`, `/dev/ota/ctl`, and a bounded HTTP `:8080` API so any fleet orchestration backend (Mender, Eclipse hawkBit, Uptane, or an OEM cloud agent) can drive full-OS A/B updates without coupling into Plexor's core.
- **Terminology discipline:** Plexor does not claim to be "unbrickable." Guarantees are defined precisely against the failure modes in Section 6.

---

## 2. System Architecture & Modularity

Plexor strictly separates **platform-independent QNX OTA logic (~80%)** from **hardware-specific boot and watchdog adapters (~20%)** so additional boards (ARM64 UEFI, U-Boot, Intel TCO, AMD SP5100, BCM2712) can be integrated without modifying the OTA core.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Host / Mission Control Plane (SolidJS + TypeScript UI / Python / CLI)   │
│  - Signed bundle builder (plexor-bundle: Ed25519 + SHA-256)             │
│  - Mission Control Console (live Slot A/B, ping-pong meta, fault tests) │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP/TCP (QEMU user-net, zero root)
┌───────────────────────────────────▼─────────────────────────────────────┐
│ QNX Neutrino 8.0 Target (Platform-Independent Core)                     │
│  - /dev/ota Resource Manager (plexord): Ed25519 + SHA-256 verify,       │
│    streaming inactive-slot flasher, state transitions, JSON status API  │
│  - One-Shot Boot Verifier & CLI (plexor-verify / plexor-wdt)            │
│  - Pluggable Watchdog HAL (plexor_wdt_ops_t -> i6300esb reference)      │
│  - Ping-Pong Metadata Library (libplexormeta -> raw GPT PLEXOR_META)    │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ Raw GPT PLEXOR_META + i6300esb PCI
┌───────────────────────────────────▼─────────────────────────────────────┐
│ Early-Boot Firmware Layer (Hardware-Specific Adapter)                   │
│  - Freestanding PE32+ UEFI Switcher (uefi/bootx64.c, ~20 KB)            │
│    1. Detects & clears i6300esb previous_reboot_flag                    │
│    2. Reads dual ping-pong PLEXOR_META copies, verifies CRC32           │
│    3. Decrements trial counter OR triggers automatic rollback           │
│    4. Arms i6300esb hardware watchdog BEFORE LoadImage/StartImage       │
│    5. Chainloads target QNX 8.0 UEFI IFS (Slot A or Slot B)             │
└─────────────────────────────────────────────────────────────────────────┘
```

### Repository Layout

```text
.
├── Dockerfile                  # Pinned Ubuntu 24.04 build + QEMU/OVMF container
├── GEMINI.md                   # Engineering discipline & working agreements for contributors/agents
├── Makefile                    # Docker-only build and live QEMU verification targets
├── README.md                   # Project overview and quickstart
├── SPEC.md                     # Technical specification, invariants, and standards
├── ROADMAP.md                  # Milestone tracking and implementation progress
├── include/
│   ├── plexor_meta.h           # Shared 128-byte ping-pong metadata ABI, GUIDs, CRC32, i6300esb defs
│   ├── plexor_gpt.h            # Strict CRC32-validated GPT Unique Partition GUID resolver API
│   ├── plexor_meta_io.h        # Shared POSIX ping-pong PLEXOR_META read/write/transition API
│   ├── plexor_wdt_hal.h        # Pluggable hardware watchdog interface (plexor_wdt_ops_t)
│   └── plexor_bundle.h         # Signed update bundle format (Ed25519 + SHA-256)
├── uefi/
│   ├── efi_min.h               # Minimal UEFI 2.x x86_64 ABI definitions (zero external SDK)
│   └── bootx64.c               # Freestanding UEFI slot switcher + raw IFS loader + early WDT arming
├── qnx/
│   ├── libmeta/                # Shared raw GPT + ping-pong metadata library (host & QNX)
│   ├── wdt/                    # Hardware watchdog drivers (i6300esb) & plexor-wdt CLI
│   ├── agent/                  # QNX /dev/ota resource manager, Ed25519 verify, streaming flasher
│   └── verify/                 # One-shot deterministic boot verifier (plexor-verify -> commits & exits)
├── images/                     # Unified QNX 8.0 UEFI IFS, /system & /data buildfiles, init scripts & fault image
├── host/
│   └── console/                # Mission Control Web Console (SolidJS + TypeScript UI & Python QEMU orchestrator)
├── tools/
│   ├── docker-dev.sh           # Non-root Docker runner (Linux + WSL2 + KVM passthrough)
│   ├── plexor_meta_tool.c      # Host CLI (plexor-meta) for PLEXOR_META raw files & GPT disks
│   ├── plexor_bundle_tool.c    # Host CLI (plexor-bundle) for Ed25519 keygen, signing & verification
│   ├── make_gpt_disk.py        # Deterministic, zero-root GPT disk assembler (1 MiB aligned)
│   └── run_qemu.sh             # Zero-root QEMU Q35 + OVMF + i6300esb launcher
└── tests/
    └── smoke_test.py           # Automated live QEMU end-to-end verification suite
```

---

## 3. Disk Layout & Full-OS A/B Separation

All partitions are 1 MiB aligned on a standard GPT disk (512-byte sectors) with deterministic custom GUIDs so UEFI firmware and QNX userspace locate partitions unambiguously without relying on volatile device numbering.

| GPT Name | Type GUID | Size | Role |
|---|---|---|---|
| `ESP` | `C12A7328-F81F-11D2-BA4B-00A0C93EC93B` (EFI) | 64 MiB | Hosts immutable `\EFI\BOOT\BOOTX64.EFI` (read-only during OTA) |
| `PLEXOR_META` | `504C5852-4D45-5441-0000-000000000001` | 1 MiB | Raw ping-pong A/B state (Copy 0 @ `0x0000`, Copy 1 @ `0x1000`) |
| `IFS_A` | `504C5852-4946-5341-0000-000000000001` | 16 MiB | Raw Slot A QNX 8.0 early-boot UEFI IFS (microkernel, PCI, storage, `plexor-wdt`) |
| `IFS_B` | `504C5852-4946-5342-0000-000000000002` | 16 MiB | Raw Slot B QNX 8.0 early-boot UEFI IFS |
| `ROOT_A` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot A `/system` rootfs (`io-sock`, VirtIO NIC, `dhcpcd`, `random`, OpenSSL 3, `plexord`, `plexor-verify`) |
| `ROOT_B` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot B `/system` rootfs (updated atomically alongside `IFS_B`) |
| `DATA` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Persistent `/data` (`/var`, `/tmp`, random seed, DHCP leases) shared across updates |

**Design invariant — Zero FAT32 ESP Writes During OTA:** Placing `IFS_A` and `IFS_B` in raw GPT partitions loaded via `EFI_BLOCK_IO_PROTOCOL` + `LoadImage(SourceBuffer)` ensures the OTA agent **never mounts or modifies the FAT32 ESP**. `BOOTX64.EFI` stays untouched on a read-only ESP, eliminating the FAT32 dirty-table power-loss vector entirely.

**Design invariant — Slot-Agnostic OS Images & Signed `.pxb` Bundles (`include/plexor_bundle.h`):** OS images contain zero hardcoded slot or partition indices (`slot_init.sh` queries `PLEXOR_META` at boot and resolves `ROOT_A`/`ROOT_B`/`DATA` by GPT Unique GUID), so a single Ed25519-signed `.pxb` bundle (`256`-byte packed header: `192`-byte signed metadata + `64`-byte Ed25519 signature, followed by mandatory `IFS` and `ROOT` payloads) upgrades either `A -> B` or `B -> A`. `plexord` verifies the Ed25519 signature, monotonic anti-downgrade epoch, and confirmed-fallback protection (require `CONFIRMED` and the running slot equal to `active_slot`, returning HTTP 409 before writing during a staged or running trial or unconfirmed rollback) from the initial 256 bytes **before** writing any disk sector, streams payloads directly to the inactive raw GPT partitions with streaming SHA-256 + `fsync()`, and exposes native QNX `/dev/ota/status`, `/dev/ota/ctl`, and HTTP `:8080` (`GET /status`, `GET /health`, `POST /update`, `POST /reboot`).

**Read-only system and paired releases**

The startup script in the boot image mounts the selected QNX6 filesystem read-only on `/system`. Writable state lives on `/data`. Before running software from `/system`, the script compares its embedded release with `/system/etc/ifs-version`. A mismatch stops startup and leaves the trial watchdog armed. This is a compatibility check. Bundle signatures and hashes protect the update during installation.

**One-shot boot verification**

`slot_init.sh` invokes `plexor-verify` once per boot. It checks the system mount and parses the Ed25519 public key, writes and reads back a synced probe on `/data`, checks for an IPv4 address, reads `/dev/ota/status`, queries local HTTP `/health` and runs the executable hooks in `/system/etc/plexor/checks.d/` in order with a timeout. Only after these checks pass does it request a commit through `/dev/ota/ctl`. The agent persists the boot record before disarming the trial watchdog. Failed checks leave the timer running so that the next boot can roll back.

---

## 4. Ping-Pong Metadata & Boot State Machine

### On-Disk Invariants (`include/plexor_meta.h`)
- Fixed **128-byte packed struct** (`_Static_assert(sizeof(plexor_meta_t) == 128)`), zero-padded into 4 KiB blocks on disk.
- Stored twice inside raw `PLEXOR_META`: **Copy 0 at offset `0x0000` (LBA 0)** and **Copy 1 at offset `0x1000` (LBA 8)**.
- Carries slot state (`active_slot`, `pending_slot`, `state`, `tries_left`), hardware watchdog timeout & attribution (`wdt_timeout_sec`, `rollback_count`, `last_boot_flags`), per-slot SHA-256 digests, anti-downgrade epochs (`min_epoch`, `slot_a_epoch`, `slot_b_epoch`), and exact raw IFS payload lengths (`slot_a_ifs_size`, `slot_b_ifs_size`).
- Validated by `magic == 0x52584C50` (`"PLXR"`), `version == 1`, strict bounds (`slot <= 1`, `state <= 2`), monotonic `uint64_t seq`, and IEEE 802.3 `crc32`.
- **Read rule:** Validate both copies. If both pass CRC32, select the copy with the higher `seq`. If one copy is corrupt (e.g., mid-write power loss), seamlessly fall back to the surviving valid copy.
- **Write rule:** Increment `seq = current.seq + 1`, recompute `crc32`, and write **strictly to the older/inactive copy** (`target_copy = 1 - current_copy`), followed by `FlushBlocks()` (UEFI) or `fsync()` (QNX). The previously authoritative copy is never overwritten in place. UEFI reads back each transition after flushing and requires an exact match before booting. If either record cannot be read, neither passes validation, or persistence fails, the switcher stops and returns to firmware for recovery. A readable record with a bad CRC can still be discarded safely.

### State Transitions

```text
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

## 5. Hardware Watchdog & Platform Engineering Notes

1. **Early-Boot Arming (Fail-Closed):** `BOOTX64.EFI` arms the Intel `i6300esb` PCI watchdog (`VID=0x8086, DID=0x25AB`) **before** calling `LoadImage`/`StartImage` on every `TRIAL` boot. UEFI reads back the enable, lock and reset configuration. The QNX verifier also requires an enabled reset timer during trial. If arming fails or the hardware watchdog is absent on a `TRIAL` boot, `BOOTX64.EFI` fails closed and immediately rolls back to `active_slot` rather than booting an unguarded candidate. Even a dead-on-arrival IFS or early kernel hang triggers a hardware reset and rollback.
2. **Hardware Reset Attribution:** On boot, `BOOTX64.EFI` inspects `ESB_RELOAD_REG` (`0x0C`) bits 9/12 (`previous_reboot_flag`), clears the latch, and sets `PLEXOR_LBF_WDT_RESET_SEEN` in `PLEXOR_META` so QNX telemetry records hardware-watchdog rollbacks explicitly.
3. **Key Low-Level Platform Mechanics:**
   - **QNX UEFI Fixed `ImageBase`:** `mkifsf_uefi` outputs `IMAGE_FILE_RELOCS_STRIPPED` PE32+ executables at the `[image=...]` address. `[image=64m]` (`0x4000000`) avoids collisions with OVMF low-memory allocations.
   - **Q35 AHCI PCIe MSI:** Under QEMU `-machine q35`, `devb-ahci` requires `/lib/dll/pci` resolving to `pci_cap-0x05.so` so AHCI operates with PCIe MSI interrupts instead of stalled legacy INTx.
   - **QNX `libpci` vs. `i6300esb` Config Access Widths:** QNX's `pci_hw-Intel_x86.so` widens `pci_device_cfg_rd8`/`wr8`/`rd16` to 32-bit DWORD cycles, whereas QEMU's `wdt_i6300esb.c` enforces strict `len == 1` (`0x68`) and `len == 2` (`0x60`) config accesses. Plexor uses `libpci` for PCI BDF discovery and BAR0 MMIO mapping, paired with exact 8/16-bit x86 PCI Configuration Mechanism #1 I/O (`<hw/inout.h>`) encapsulated inside the `i6300esb` HAL driver.

---

## 6. Explicit Threat Model

### Protected Failure Modes
- **Mid-flash power loss** (`kill -9` QEMU during raw inactive-slot write): Active slot and authoritative `PLEXOR_META` copy remain untouched; system boots the prior OS cleanly.
- **Mid-metadata-write power loss:** Dual ping-pong copy semantics guarantee at least one valid CRC32-checked copy survives.
- **Tampered or unsigned update bundles:** Invalid Ed25519 headers are rejected before disk writes. Payload SHA-256 mismatches can leave inactive bytes modified, but never stage the failed transfer.
- **Dead-on-arrival IFS / kernel panic / boot hang / broken services:** Hardware `i6300esb` watchdog armed in UEFI hard-resets the machine; UEFI exhausts `tries_left` and automatically boots the previous confirmed slot.
- **Downgrade (rollback) attacks:** Monotonic minimum build/epoch version enforced inside `PLEXOR_META` before staging any bundle.

### Network and deployment boundary

The console and guest HTTP controls are for an isolated development machine. Docker publishes them only on host loopback. A bundle signature authorizes image content. HTTP itself does not authenticate callers, including reboot and fault-injection requests. Deployments must isolate these controls or put them behind authenticated transport. Each interactive `make run-*` launch starts from a copy of the factory disk. A reboot within that session preserves its changes.

### Explicitly Out of Scope (Not Claimed)
- Physical corruption or replacement of host UEFI firmware (`OVMF` / SPI flash) or `BOOTX64.EFI` on the ESP (Plexor never writes to the ESP during updates).
- Hardware failure of the underlying storage medium (SSD/eMMC death) or physical JTAG/DMA attacks.
- Non-x86_64 bootloaders (ARM64/U-Boot) in the reference binary distribution — supported architecturally via the shared `PLEXOR_META` ABI and HAL interfaces, without shipped board binaries yet.

---

## 7. Build Environment & Docker Strategy

- **Mandatory Containerized Toolchain:** All builds, Mission Control UI bundling, and QEMU verification tests run **exclusively** inside the version-pinned **`Dockerfile`** (Ubuntu 24.04 with `clang`, `lld`, `mtools`, `dosfstools`, `parted`, `openssl`, `python3`, `bun` 1.4.5 with pre-baked Mission Control Console dependencies, `qemu-system-x86`, `ovmf`). Running `make` on the host transparently dispatches into Docker via `tools/docker-dev.sh`, eliminating distro-specific toolchain and OVMF path drift across Linux and WSL2.
- **Host vs. Target Split:** QNX SDP 8.0 (`qcc`, `mkifs`, `mkqnx6fsimg`) compiles all QNX target artifacts inside the container using the host's read-only SDP mount.
- **License / EULA Compliance:** Neither `~/qnx800` nor `~/.qnx` is ever copied into a Docker image or committed to Git. `tools/docker-dev.sh` bind-mounts both `~/qnx800` (`/opt/qnx800:ro`) and `~/.qnx` (`/opt/qnx-cfg-ro:ro`) strictly read-only at runtime, copies `~/.qnx` into an ephemeral container-local `/tmp/qnx-home/.qnx` so QNX license lockfiles never modify host state, maps the caller's UID/GID (zero root-owned artifacts), and passes `/dev/kvm` automatically when available.
- **Zero-Root QEMU:** Uses `-netdev user,hostfwd=...` — never requires `sudo`, `brctl`, `virbr0`, or host bridge configuration.

---

## 8. Code Quality Standards

Every file committed to this repository must adhere to:
1. **Strict compilation:** `-std=c11` (or `-std=gnu11` on QNX) with `-Wall -Wextra -Werror`. Zero warnings across `clang`, `qcc`, and `mkifs`.
2. **Explicit ABI contracts:** All on-disk and wire structs are `packed`, fixed-width (`stdint.h`), versioned, CRC/hash-protected, and guarded by `_Static_assert` size checks.
3. **Bounded failure handling:** Every I/O, allocation, PCI, crypto, and syscall return value is checked; fail closed on any ambiguity (never guess a slot or accept a bad CRC).
4. **Clear, focused modules:** Small, single-responsibility files with comments explaining *invariants and rationale* (e.g., PCI config access widths, ping-pong write ordering), not obvious syntax.
5. **Hardware-in-the-loop verification:** Core behaviors (boot switching, WDT reset rollback, power-cut survival, signature rejection) are verified in live QEMU + OVMF tests, not unit-test mocks alone.
