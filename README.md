# Plexor

**Power-cut and crash-resilient A/B OS updates for QNX Neutrino 8.0.**

A failed update on a remote robot, industrial controller, or edge machine shouldn't require sending a technician across the country to reflash it. Plexor keeps two full copies of QNX 8.0 on disk, writes signed releases only to the spare slot, and arms a hardware watchdog in UEFI **before QNX starts**. Once the new system boots and passes checks, the verifier confirms the slot, disarms the watchdog, and **exits** — leaving no permanent health-check process behind.

The reference setup runs **QNX Neutrino 8.0 (x86_64)** on **QEMU Q35** with **OVMF UEFI** and an emulated **Intel i6300esb PCI watchdog**. The browser console triggers tests and shows live telemetry; all slot selection, signature checks, and rollback decisions run inside the target.

## Design highlights

- **Protects the boot before QNX starts.** [uefi/bootx64.c](uefi/bootx64.c) is a freestanding PE32+ C11 bootloader with no external UEFI SDK. Before loading QNX on a trial boot, it decrements the attempt counter, verifies the metadata writeback on disk, and arms the PCI watchdog. If the watchdog is missing or fails to arm, it cancels the trial and boots the confirmed slot instead.
- **Verifies health once and exits.** Instead of leaving a background polling daemon running on an RTOS, [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) runs once during startup. It checks `/system` and parses the Ed25519 public key, writes and reads back a synced probe on `/data`, checks `vtnet0` IPv4 networking, reads `/dev/ota/status`, queries local HTTP `/health`, and runs executable hooks in `/system/etc/plexor/checks.d/` with per-hook timeouts. If everything passes, it commits the slot, confirms the watchdog is disarmed, and exits.
- **No FAT32 writes during updates.** Both `IFS_A` and `IFS_B` live in raw GPT partitions loaded via `EFI_BLOCK_IO_PROTOCOL` and `LoadImage(SourceBuffer)`. `BOOTX64.EFI` stays on an untouched read-only EFI System Partition, avoiding FAT32 corruption on power loss.
- **Fleet-manager agnostic.** Exposes native QNX `/dev/ota/status` and `/dev/ota/ctl` alongside HTTP `:8080`, keeps watchdog hardware behind [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h), and shares one 128-byte CRC32 boot-record layout ([include/plexor_meta.h](include/plexor_meta.h)) across UEFI, QNX, and host tools.

## Run it

You need an x86_64 Linux host (or WSL2) with Git, GNU Make, and Docker. Install the Linux build of [QNX SDP 8.0](https://qnx.software/en/developers/get-started/qnx-everywhere) with x86_64 target support and activate your license. By default, Make mounts `~/qnx800` and `~/.qnx` read-only into the container (override with `QNX_SDP_DIR` and `QNX_CFG_DIR`).

```bash
git clone https://github.com/soulis-1256/plexor.git
cd plexor
make console
```

The first run builds the Docker image, generates a local Ed25519 development keypair under `build/`, builds the UEFI switcher and QNX images, and boots the VM. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and wait for Slot A (`v1`) to come online. Pass `CONSOLE_PORT=3001` if port 3000 is in use; press `Ctrl+C` to stop.

### Guided scenarios in the console

The console keeps its working disk between restarts; click **Reset** in the top bar to restore a fresh `v1` baseline. Open **Inspector** at any time for raw UEFI/QNX serial output, both `PLEXOR_META` copies with CRC32s, and custom `.pxb` uploads.

| Tab | Action | Expected behavior |
| --- | --- | --- |
| `01 Update` | Install `v2` (and optionally `v3` back to Slot A) | Writes only to the spare slot while the running slot stays at `0 MiB`; boots under watchdog, verifies, and commits. |
| `02 Security` | Send a forged Ed25519 signature and an older `v1` release | `plexord` rejects both from the 256-byte header (`HTTP 403` / `409`) with `0 MiB` written. |
| `03 Hang` | Install a signed image that stalls during startup | The UEFI-armed watchdog expires, resets the VM, and UEFI boots back into the confirmed slot. |
| `04 Self-Test` | Install a bootable OS with a failing `checks.d/` hook | QNX boots, `plexor-verify` skips commit, and the watchdog restores the confirmed slot. |
| `05 Power Cut` | Cut VM power (`SIGKILL`) mid-write, then click **Power Back On** | Incomplete write stays isolated in the spare slot; cold boot recovers the untouched slot and boot record. |

## How recovery works

```mermaid
flowchart TD
    A["QNX running confirmed slot"] --> B["Verify Ed25519 signature, policy & epoch"]
    B --> C["Stream IFS + ROOT to spare raw GPT slot"]
    C -->|SHA-256 hashes match & fsync completes| D["Write TRIAL to older metadata copy & reboot"]
    C -->|Power lost mid-write| A
    D --> E["UEFI decrements tries, reads back record & arms i6300esb"]
    E --> F["Load candidate IFS, mount RO /system & run plexor-verify"]
    F -->|All checks pass| G["Write CONFIRMED record, disarm watchdog & exit"]
    F -->|Startup stalls or a check fails| H["Hardware watchdog resets machine"]
    H -->|Trial attempts exhausted| A
```

### Codebase map

| Component | Path | What it does |
| --- | --- | --- |
| UEFI Boot Switcher | [uefi/bootx64.c](uefi/bootx64.c) | Freestanding PE32+ switcher, CRC32 ping-pong state machine, early `i6300esb` arming, raw GPT IFS loader |
| QNX Update Service | [qnx/agent/](qnx/agent/) | `/dev/ota/status` & `/dev/ota/ctl` resource manager, HTTP `:8080`, Ed25519 check, streaming SHA-256 flasher |
| One-Shot Verifier | [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) | Runs once at boot (`/system` + key check, `/data` fsync, `vtnet0`, `/dev/ota`, `/health`, `checks.d/`), commits & exits |
| Watchdog HAL | [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) · [qnx/wdt/wdt_i6300esb.c](qnx/wdt/wdt_i6300esb.c) | Pluggable watchdog ops; handles exact 8/16-bit PCI config I/O (`0xCF8`/`0xCFC`) around QNX `libpci` DWORD widening |
| GPT & Metadata Lib | [include/plexor_meta.h](include/plexor_meta.h) · [qnx/libmeta/](qnx/libmeta/) | Shared 128-byte `PLEXOR_META` struct, CRC32 GPT lookup, ping-pong writes, Ed25519/SHA-256 helpers |
| Slot-Agnostic Boot | [images/slot_init.sh](images/slot_init.sh) | Resolves `ROOT_A`/`ROOT_B`/`DATA` by GPT GUID, mounts `/system` read-only, checks IFS/ROOT release match before exec |
| Host CLIs | [tools/plexor_bundle_tool.c](tools/plexor_bundle_tool.c) · [tools/plexor_meta_tool.c](tools/plexor_meta_tool.c) | Ed25519 keygen/sign/verify/inspect for `.pxb` bundles and GPT `PLEXOR_META` inspection |

## Verify it independently

Run the automated test suite headless inside Docker:

```bash
make smoke
```

`make smoke` runs two test layers:
1. **Firmware Block I/O fault injection ([tests/uefi_meta_test.c](tests/uefi_meta_test.c)):** Exercises `persist_transition()` from `uefi/bootx64.c` under write, flush, read, and corrupt-readback failures.
2. **16 live QEMU + OVMF + `i6300esb` tests ([tests/smoke_test.py](tests/smoke_test.py)):**
   - Healthy cold boot, `A → B` and `B → A` roundtrip updates (`v1 → v2 → v3`), `/dev/ota/status`, and checking that `plexor-verify` exited.
   - Tampered Ed25519 signature (`HTTP 403`, zero disk writes), corrupted payload SHA-256 (`HTTP 422`), downgrade rejection (`HTTP 409`), and blocking a second install while a trial is staged (`HTTP 409`).
   - Automatic watchdog rollback on early boot stall, corrupt raw IFS PE32+ header, failing `checks.d/` hook, mismatched IFS/ROOT release versions, and malformed Ed25519 public key.
   - Mid-flash `SIGKILL` power cut verifying byte-identical `IFS_A` and `ROOT_A` partitions plus an intact `/data` marker after cold boot.
   - Recovery from one torn metadata copy, `recovery required` halt when both copies are invalid, and trial abort when the watchdog device is absent.

### Other Make targets

| Command | Purpose |
| --- | --- |
| `make run-hang` / `make run-good` | Boot a disposable trial disk on the serial terminal (`Ctrl+A, X` to exit QEMU). |
| `make run-ota` | Boot a fresh VM with QNX HTTP forwarded to `127.0.0.1:8080` (override with `OTA_PORT`). |
| `make console-dev` | Run the SolidJS UI with Vite HMR on `127.0.0.1:5173` backed by the server on `:3000`. |
| `make image` | Rebuild the Ubuntu 24.04 + Clang/LLD + Bun + QEMU/OVMF container image. |

## Fork & extend

- **Add application health checks:** Drop any executable script or binary into `/system/etc/plexor/checks.d/` (via [images/system.build.in](images/system.build.in)). `plexor-verify` runs hooks in sorted order with per-hook timeouts and pets the watchdog only between hooks; any non-zero exit skips commit.
- **Port to another watchdog:** Implement `plexor_wdt_ops_t` in [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h), wire it into `plexor_wdt_open_default()`, and add matching early-boot arming in your board's bootloader.
- **Sign custom bundles:** Use `build/plexor-bundle keygen`, `sign`, `verify`, and `inspect`, then push `.pxb` files to `POST /update` or through the Console Inspector's **Upload & Events** tab.

## Scope & threat model

The console and guest HTTP endpoints are meant for a local development machine and bind only to host loopback (`127.0.0.1`). Ed25519 signatures authorize bundle contents, while HTTP itself does not authenticate callers — production deployments must isolate control endpoints or wrap them in authenticated transport. QEMU power-cut tests prove software safety across abrupt process termination, not the write-cache behavior of a particular physical flash controller.

[Technical specification & threat model](SPEC.md) · [Roadmap](ROADMAP.md) · [Apache 2.0 License](LICENSE)
