<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/plexor-mark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/plexor-mark-light.svg" />
    <img src="assets/plexor-mark-light.svg" width="28" height="28" alt="" />
  </picture>
  &nbsp;Plexor — Technical Specification (<code>SPEC.md</code>)
</h1>

**System:** Plexor — Self-recovering A/B OS updates for QNX 8.0
**Reference Platform:** QEMU Q35 (x86_64), OVMF UEFI, GPT, and emulated Intel 6300ESB PCI watchdog
**License:** Apache-2.0 (C11)

---

## 1. Purpose & Positioning

Plexor updates the QNX boot image and system filesystem as a pair. It keeps the confirmed OS intact while installing a new release, and rolls back a broken trial before any application or userspace supervisor starts. The target makes every slot and rollback decision independently of the host console.

A QNX resource manager exposes `/dev/ota/status` and `/dev/ota/ctl`. A separate HTTP interface on port 8080 accepts signed bundles and provides status, health, and reboot endpoints. [Section 6](#6-explicit-threat-model) defines the exact guarantees and deployment assumptions.

---

## 2. System Architecture & Modularity

The update service and verifier share the boot-record format with the UEFI switcher. The watchdog HAL separates QNX services from the Intel PCI driver. Porting to another board requires a matching bootloader path, disk layout, and target images.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Host Control Plane (SolidJS + TypeScript UI / Python / CLI)             │
│  - Signed bundle builder (plexor-bundle: Ed25519 + SHA-256)             │
│  - Console (Slot A/B telemetry, metadata inspector, fault scenarios)    │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP/TCP (QEMU user-net, no root)
┌───────────────────────────────────▼─────────────────────────────────────┐
│ QNX Neutrino 8.0 Target (Platform-Independent Core)                     │
│  - /dev/ota Resource Manager (plexord): Ed25519 + SHA-256 checks,       │
│    streaming inactive-slot flasher, state transitions, JSON status API  │
│  - One-Shot Boot Verifier & CLI (plexor-verify / plexor-wdt)            │
│  - Watchdog HAL (plexor_wdt_ops_t -> i6300esb driver)                   │
│  - Boot Metadata Library (libmeta -> raw GPT PLEXOR_META)               │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ Raw GPT PLEXOR_META + i6300esb PCI
┌───────────────────────────────────▼─────────────────────────────────────┐
│ Early-Boot Firmware Layer (Hardware-Specific Adapter)                   │
│  - Standalone PE32+ UEFI Switcher (uefi/bootx64.c)                      │
│    1. Reads and clears i6300esb previous_reboot_flag                    │
│    2. Validates both ping-pong PLEXOR_META copies (CRC32)               │
│    3. Decrements trial attempts or rolls back to confirmed slot         │
│    4. Arms i6300esb watchdog before LoadImage/StartImage                │
│    5. Loads target QNX 8.0 UEFI IFS (Slot A or Slot B)                  │
└─────────────────────────────────────────────────────────────────────────┘
```

### Repository Layout

```text
.
├── Dockerfile                  # Pinned Ubuntu 24.04 build + QEMU/OVMF container
├── Makefile                    # Docker-only build and live QEMU verification targets
├── README.md                   # Project overview and quickstart
├── SPEC.md                     # Technical specification and invariants
├── include/
│   ├── plexor_meta.h           # Shared 128-byte boot-record ABI, GUIDs, CRC32, i6300esb defs
│   ├── plexor_gpt.h            # CRC32-validated GPT Unique Partition GUID lookup API
│   ├── plexor_meta_io.h        # Shared POSIX ping-pong PLEXOR_META read/write API
│   ├── plexor_wdt_hal.h        # Watchdog hardware abstraction interface (plexor_wdt_ops_t)
│   └── plexor_bundle.h         # Signed .pxb bundle header ABI (Ed25519 + SHA-256)
├── uefi/
│   ├── efi_min.h               # Minimal UEFI 2.x x86_64 ABI definitions (no external SDK)
│   └── bootx64.c               # Standalone UEFI slot switcher, raw IFS loader & early WDT arming
├── qnx/
│   ├── libmeta/                # Shared GPT, metadata, and bundle crypto library (host & QNX)
│   ├── wdt/                    # Hardware watchdog drivers (i6300esb) & plexor-wdt CLI
│   ├── agent/                  # QNX /dev/ota resource manager, Ed25519 verify, streaming flasher
│   └── verify/                 # One-shot boot verifier (plexor-verify -> commits & exits)
├── images/                     # Slot-agnostic QNX 8.0 UEFI IFS, /system & /data buildfiles, init & fault image
├── host/
│   └── console/                # Web Console (SolidJS + TypeScript UI & Python QEMU controller)
├── tools/
│   ├── docker-dev.sh           # Non-root Docker runner (Linux + WSL2 + KVM passthrough)
│   ├── plexor_meta_tool.c      # Host CLI (plexor-meta) for boot-record files & GPT disks
│   ├── plexor_bundle_tool.c    # Host CLI (plexor-bundle) for Ed25519 keygen, sign, verify, inspect
│   ├── make_gpt_disk.py        # Deterministic, rootless GPT disk builder (1 MiB aligned)
│   └── run_qemu.sh             # Rootless QEMU Q35 + OVMF + i6300esb launcher
└── tests/
    ├── uefi_meta_test.c        # Firmware write, flush, read, and corrupt-readback fault tests
    └── smoke_test.py           # Automated live QEMU verification suite (16 tests)
```

---

## 3. Disk Layout & Full-OS A/B Separation

All partitions are 1 MiB aligned on a standard GPT disk (512-byte sectors) with fixed Unique Partition GUIDs so UEFI and QNX resolve partitions directly without relying on probe-order device numbering.

| GPT Name | Type GUID | Size | Role |
|---|---|---|---|
| `ESP` | `C12A7328-F81F-11D2-BA4B-00A0C93EC93B` (EFI) | 64 MiB | Holds `\EFI\BOOT\BOOTX64.EFI` (never written during updates) |
| `PLEXOR_META` | `504C5852-4D45-5441-0000-000000000001` | 1 MiB | Raw ping-pong A/B records (Copy 0 @ `0x0000`, Copy 1 @ `0x1000`) |
| `IFS_A` | `504C5852-4946-5341-0000-000000000001` | 16 MiB | Raw Slot A QNX 8.0 UEFI boot image (kernel, PCI, storage, `plexor-wdt`) |
| `IFS_B` | `504C5852-4946-5342-0000-000000000002` | 16 MiB | Raw Slot B QNX 8.0 UEFI boot image |
| `ROOT_A` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot A `/system` root (`io-sock`, VirtIO NIC, `dhcpcd`, `random`, OpenSSL 3, `plexord`, `plexor-verify`) |
| `ROOT_B` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Slot B `/system` root |
| `DATA` | `CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1` (QNX6) | 32 MiB | Shared writable `/data` (`/var`, `/tmp`, random seed, DHCP leases) |

**No FAT32 writes during updates:** Placing `IFS_A` and `IFS_B` in raw GPT partitions loaded via `EFI_BLOCK_IO_PROTOCOL` and `LoadImage(SourceBuffer)` means the update service never mounts or writes the FAT32 ESP. `BOOTX64.EFI` stays untouched on a read-only ESP, avoiding FAT32 metadata corruption on power loss.

**Slot-agnostic images & signed `.pxb` bundles (`include/plexor_bundle.h`):** OS images contain no hardcoded slot indices (`slot_init.sh` reads `PLEXOR_META` at boot and looks up `ROOT_A`/`ROOT_B`/`DATA` by GPT GUID), so one Ed25519-signed `.pxb` bundle (`256`-byte header: `192`-byte signed metadata + `64`-byte signature, followed by mandatory `IFS` and `ROOT` payloads) updates either `A -> B` or `B -> A`. From the initial 256 bytes, `plexord` checks the Ed25519 signature, anti-downgrade epoch, and confirmed-slot state (requiring `CONFIRMED` and `running_slot == active_slot`, returning HTTP 409 during a staged or running trial or unconfirmed rollback) before writing any disk sector. Payloads stream directly to the inactive raw GPT partitions with streaming SHA-256 and `fsync()`.

**Read-only `/system` and paired releases:** `slot_init.sh` mounts the selected QNX6 root filesystem read-only on `/system`; writable state lives on `/data`. Before running binaries from `/system`, it compares the release string embedded in the IFS with `/system/etc/ifs-version`. A mismatch stops startup and leaves the trial watchdog armed.

**One-shot boot verification:** `slot_init.sh` invokes `plexor-verify` once per boot. It checks the `/system` mount and parses the Ed25519 public key, writes and reads back a synced probe on `/data`, checks for a non-loopback IPv4 lease, reads `/dev/ota/status`, queries local HTTP `/health`, and runs executable hooks in `/system/etc/plexor/checks.d/` in sorted order with per-hook timeouts. Only after all checks pass does it write `commit` to `/dev/ota/ctl`, confirm the watchdog is disarmed, and exit — leaving no background health-check process running. The agent persists the confirmed record before disarming the watchdog. Failed checks leave the watchdog running so the next boot rolls back.

---

## 4. Ping-Pong Metadata & Boot State Machine

### On-Disk Invariants (`include/plexor_meta.h`)
- Fixed **128-byte packed struct** (`_Static_assert(sizeof(plexor_meta_t) == 128)`), zero-padded into 4 KiB blocks on disk.
- Stored twice in `PLEXOR_META`: **Copy 0 at offset `0x0000` (LBA 0)** and **Copy 1 at offset `0x1000` (LBA 8)**.
- Records slot state (`active_slot`, `pending_slot`, `state`, `tries_left`), watchdog timeout and reset flags (`wdt_timeout_sec`, `rollback_count`, `last_boot_flags`), per-slot SHA-256 digests, anti-downgrade epochs (`min_epoch`, `slot_a_epoch`, `slot_b_epoch`), and raw IFS lengths (`slot_a_ifs_size`, `slot_b_ifs_size`).
- Validated by `magic == 0x52584C50` (`"PLXR"`), `version == 1`, field bounds (`slot <= 1`, `state <= 2`), monotonic `uint64_t seq`, and IEEE 802.3 `crc32`.
- **Read rule:** Validate both copies. If both pass CRC32, select the copy with the higher `seq`. If one copy is corrupt (for example, after a mid-write power loss), fall back to the surviving valid copy.
- **Write rule:** Increment `seq = current.seq + 1`, recompute `crc32`, and write only to the older copy (`target_copy = 1 - current_copy`), followed by `FlushBlocks()` (UEFI) or `fsync()` (QNX). The previously authoritative copy is never overwritten in place. UEFI reads back each transition after flushing and requires an exact byte match before booting. If either copy cannot be read, neither validates, or persistence fails, the switcher stops for recovery.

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
        │                          Health OK    │         │ Stall / Check fail / WDT reset
        │                         (disarm WDT)  ▼         └───────► (next boot)
        └─────── CONFIRMED (B) ◄────────────────┘
```

---

## 5. Hardware Watchdog & Platform Notes

1. **Early-Boot Arming (Fail-Closed):** `BOOTX64.EFI` arms the Intel `i6300esb` PCI watchdog (`VID=0x8086, DID=0x25AB`) before calling `LoadImage`/`StartImage` on every `TRIAL` boot, then reads back the enable, lock, and reset bits to verify configuration. `plexor-verify` also requires an active reset-capable watchdog during a trial. If arming fails or the watchdog is absent on a trial boot, `BOOTX64.EFI` fails closed and rolls back to `active_slot` rather than booting an unguarded candidate.
2. **Hardware Reset Attribution:** On boot, `BOOTX64.EFI` checks `ESB_RELOAD_REG` (`0x0C`) bits 9/12 (`previous_reboot_flag`), clears the latch, and sets `PLEXOR_LBF_WDT_RESET_SEEN` in `PLEXOR_META` so QNX records hardware-watchdog rollbacks explicitly.
3. **Platform Mechanics:**
   - **QNX UEFI Fixed `ImageBase`:** `mkifsf_uefi` outputs `IMAGE_FILE_RELOCS_STRIPPED` PE32+ binaries at the `[image=...]` base address. `[image=64m]` (`0x4000000`) avoids collisions with OVMF low-memory allocations, and `bootx64.c` checks staging buffers for overlap before calling `LoadImage`.
   - **Q35 AHCI PCIe MSI:** Under QEMU `-machine q35`, `devb-ahci` needs `/lib/dll/pci` resolving to `pci_cap-0x05.so` so AHCI uses PCIe MSI interrupts instead of stalled legacy INTx.
   - **QNX `libpci` vs. `i6300esb` Config Widths:** QNX's `pci_hw-Intel_x86.so` widens `pci_device_cfg_rd8`/`wr8`/`rd16` to 32-bit DWORD cycles, which QEMU's `wdt_i6300esb.c` ignores because it checks exact widths (`len == 2` on `0x60`, `len == 1` on `0x68`). Plexor uses `libpci` for PCI BDF lookup and BAR0 MMIO mapping, paired with exact 8/16-bit x86 PCI Configuration Mechanism #1 I/O (`<hw/inout.h>`) inside the `i6300esb` driver.

---

## 6. Explicit Threat Model

### Protected Failure Modes

- **Interrupted update:** Until both inactive images verify and the trial record is durable, the previous boot selection remains authoritative. The QEMU power-cut test terminates the VM mid-write, compares both full active partitions before and after, and checks a pre-existing file on `/data` after cold boot.
- **Interrupted metadata write:** The previous record stays usable when a torn write damages only the other copy, assuming independent blocks and storage that honors flushes. If neither copy validates, firmware stops with `recovery required`.
- **Tampered bundle:** Invalid Ed25519 headers are rejected before any disk write. Payload SHA-256 mismatches may leave bytes in the inactive slot modified, but never stage the failed transfer.
- **Failed trial:** A stalled startup or failed health check leaves the watchdog armed. Once trial attempts reach zero, the switcher restores the last confirmed OS.
- **Downgrades:** `plexord` rejects signed releases whose epoch is below `min_epoch` in `PLEXOR_META`, assuming a trusted signing key and boot records protected from unauthorized modification.

### Network & Deployment Boundary

The console and guest HTTP endpoints are built for an isolated development machine and bind only to host loopback. Bundle signatures authorize image content; HTTP itself does not authenticate callers, including reboot and fault-injection requests. Production deployments must isolate these controls or place them behind authenticated transport. Each `make run-*` session starts from a fresh copy of the baseline disk; reboots inside that session keep their changes.

### Out of Scope (Not Claimed)
- Physical replacement or corruption of host UEFI firmware (`OVMF` / SPI flash) or `BOOTX64.EFI` on the ESP.
- Underlying flash/disk hardware death or physical JTAG/DMA attacks.
- Non-x86_64 bootloaders (ARM64/U-Boot) in the reference binaries — supported architecturally via `PLEXOR_META` and `plexor_wdt_ops_t`, without shipped board binaries yet.

---

## 7. Build Environment & Docker Boundary

- **Containerized Toolchain:** All builds, console UI bundling, and QEMU tests run inside the pinned **`Dockerfile`** (Ubuntu 24.04 with `clang`, `lld`, `mtools`, `dosfstools`, `parted`, `openssl`, `python3`, `bun` 1.4.5, `qemu-system-x86`, `ovmf`). Running `make` on the host dispatches into Docker via `tools/docker-dev.sh`.
- **Host vs. Target Split:** QNX SDP 8.0 (`qcc`, `mkifs`, `mkqnx6fsimg`) compiles all QNX target artifacts inside the container from the host's read-only SDP mount.
- **License / EULA Compliance:** Neither `~/qnx800` nor `~/.qnx` is copied into Docker images or committed to Git. `tools/docker-dev.sh` mounts both read-only at runtime, copies `~/.qnx` into an ephemeral container-local `/tmp/qnx-home/.qnx` so QNX lockfiles never touch host files, maps the caller's UID/GID, and passes `/dev/kvm` when available.
- **Rootless QEMU:** Uses `-netdev user,hostfwd=...` — never requires `sudo` or host bridge interfaces.

---

## 8. Code Quality Standards

1. **Strict compilation:** `-std=c11` (host/UEFI) or `-std=gnu11` (QNX) with `-Wall -Wextra -Werror`. Zero warnings across `clang`, `qcc`, and `mkifs`.
2. **Explicit ABI contracts:** On-disk and wire structs are `packed`, fixed-width (`stdint.h`), versioned, CRC/hash-protected, and guarded by `_Static_assert` size checks.
3. **Fail-closed error handling:** Check every I/O, allocation, PCI, crypto, and syscall return value; halt or roll back on ambiguous state or corrupt metadata.
4. **Clear, focused modules:** Small, single-responsibility files with concise comments explaining *invariants and why*, not obvious syntax.
5. **Hardware-in-the-loop verification:** Exercise slot switching, watchdog rollback, interrupted writes, and signature rejection in live QEMU + OVMF tests.
