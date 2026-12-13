# Plexor

**Power-cut and crash-resilient A/B OS updates for QNX Neutrino 8.0.**

A failed update on a remote robot, industrial controller, or edge machine shouldn't require sending a technician across the country to reflash it. Plexor keeps two complete copies of QNX 8.0 on disk, writes signed releases strictly to the spare slot, and arms a hardware watchdog in UEFI **before QNX even starts**. Once the new system boots and passes verification, the verifier commits the slot, disarms the watchdog, and **exits** — leaving no permanent health-check daemon behind.

The reference target runs **QNX Neutrino 8.0 (x86_64)** inside **QEMU Q35** with **OVMF UEFI** firmware and an emulated **Intel i6300esb PCI hardware watchdog**. The browser console controls the VM and visualizes telemetry; all slot selection, cryptographic verification, and rollback decisions run inside the target.

## What makes Plexor different

- **Protects the boot before QNX even starts.** [uefi/bootx64.c](uefi/bootx64.c) is a freestanding PE32+ C11 switcher (zero external UEFI SDK) that decrements the trial counter, verifies metadata persistence on disk, and arms the PCI watchdog *before* chainloading QNX. If the watchdog is missing or fails verification, it aborts the trial and stays on the confirmed slot.
- **Verifies health and exits.** Rather than running a permanent background health-check daemon on an RTOS, [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) runs once at boot, checks storage, `/data` fsync, networking, `/dev/ota`, HTTP `/health`, and ordered timeout-bounded hooks in `/system/etc/plexor/checks.d/`, requests commit, confirms the watchdog is disarmed, and exits cleanly.
- **Zero FAT32 ESP writes during OTA.** Both `IFS_A` and `IFS_B` live in raw GPT partitions loaded via `EFI_BLOCK_IO_PROTOCOL` + `LoadImage(SourceBuffer)`. `BOOTX64.EFI` stays untouched on a read-only ESP, eliminating FAT32 dirty-table corruption on power loss.
- **Fleet-manager agnostic & portable.** Exposes native QNX `/dev/ota/status` and `/dev/ota/ctl` plus HTTP `:8080`, isolates board watchdog silicon behind [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h), and shares a 128-byte CRC32 ping-pong metadata ABI ([include/plexor_meta.h](include/plexor_meta.h)) across firmware, QNX, and host tools.

## Run it

Use an x86_64 Linux host or Linux under WSL2 with Git, GNU Make, and Docker Engine or Docker Desktop. Install the Linux version of [QNX SDP 8.0](https://qnx.software/en/developers/get-started/qnx-everywhere) with x86_64 target support and activate your license. Default paths are `~/qnx800` and `~/.qnx` (override with `QNX_SDP_DIR` and `QNX_CFG_DIR`). Both directories are bind-mounted strictly read-only (`:ro`).

```bash
git clone https://github.com/soulis-1256/plexor.git
cd plexor
make console
```

The first run builds the pinned Docker image, generates an ephemeral local Ed25519 development keypair under `build/`, builds UEFI + QNX images, and launches the VM. Open [Mission Control](http://127.0.0.1:3000) and wait for Slot A (`v1`) to come online. Use `make console CONSOLE_PORT=3001` if port 3000 is busy; `Ctrl+C` stops the console cleanly.

### Guided scenarios in Mission Control

The console keeps its working disk between runs. **Reset** restores a fresh `v1` baseline disk. Open **Inspector** at any time to inspect live UEFI/QNX UART serial logs, both ping-pong `PLEXOR_META` copies with CRC32s, and custom `.pxb` uploads.

| Console tab | Action | What to watch |
| --- | --- | --- |
| `01 Update` | Install `v2` (and optionally `v3` back to Slot A) | Spare slot streams and verifies while running slot stays at `0 MiB`; `v2` locks in after QNX health checks pass. |
| `02 Security` | Send a forged Ed25519 signature and an older `v1` downgrade | `plexord` rejects both from the 256-byte header (`HTTP 403` / `409`) with `0 MiB` written to disk. |
| `03 Hang` | Deploy a signed image that stalls during early startup | The UEFI-armed watchdog counts down and resets the VM; UEFI automatically restores the confirmed slot. |
| `04 Self-Test` | Deploy a bootable OS with a failing `checks.d/` hook | QNX boots, `plexor-verify` vetoes commit, and the watchdog restores the confirmed slot. |
| `05 Power Cut` | Pull VM power (`SIGKILL`) mid-write, then click **Power Back On** | Incomplete write stays isolated in the spare slot; cold boot recovers the original slot and boot record intact. |

## How recovery works

```mermaid
flowchart TD
    A["QNX running the confirmed OS"] --> B["Verify Ed25519 signature, policy & epoch"]
    B --> C["Stream IFS + ROOT to spare raw GPT slot"]
    C -->|Both SHA-256 hashes match & fsync completes| D["Write TRIAL to older ping-pong record & reboot"]
    C -->|Power lost mid-write| A
    D --> E["UEFI decrements tries, verifies writeback & arms i6300esb"]
    E --> F["Chainload candidate IFS, mount RO /system & run plexor-verify"]
    F -->|All checks pass| G["Persist CONFIRMED record, disarm WDT & exit"]
    F -->|Startup stalls or a check fails| H["Hardware watchdog resets the machine"]
    H -->|Trial exhausted| A
```

### Architecture map

| Component | Path | Responsibility |
| --- | --- | --- |
| UEFI Boot Switcher | [uefi/bootx64.c](uefi/bootx64.c) | Freestanding PE32+ switcher, CRC32 ping-pong state machine, early `i6300esb` arming, raw GPT IFS loader |
| QNX Update Service | [qnx/agent/](qnx/agent/) | Native QNX `/dev/ota/status` & `/dev/ota/ctl` resource manager, HTTP `:8080`, Ed25519 + streaming SHA-256 flasher |
| One-Shot Boot Verifier | [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) | Deterministic post-boot gate (`/system` + key parse, `/data` fsync, `vtnet0`, `/dev/ota`, `/health`, `checks.d/`), commits & exits |
| Watchdog HAL & Driver | [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) · [qnx/wdt/wdt_i6300esb.c](qnx/wdt/wdt_i6300esb.c) | Pluggable watchdog interface; isolates x86 exact 8/16-bit PCI config I/O (`0xCF8`/`0xCFC`) from QNX `libpci` DWORD widening |
| Shared GPT & Metadata Lib | [include/plexor_meta.h](include/plexor_meta.h) · [qnx/libmeta/](qnx/libmeta/) | Shared 128-byte packed `PLEXOR_META` ABI, IEEE CRC32 GPT resolver, ping-pong transitions, Ed25519 crypto |
| Slot-Agnostic QNX Boot | [images/slot_init.sh](images/slot_init.sh) | Resolves `ROOT_A`/`ROOT_B`/`DATA` by GPT GUID, mounts `/system` read-only, validates paired IFS/ROOT release before exec |
| Host Build & Signing CLIs | [tools/plexor_bundle_tool.c](tools/plexor_bundle_tool.c) · [tools/plexor_meta_tool.c](tools/plexor_meta_tool.c) | Ed25519 keygen/sign/verify/inspect for `.pxb` bundles and raw GPT `PLEXOR_META` inspection |

## Verify it independently

Run the automated end-to-end suite without opening a browser:

```bash
make smoke
```

`make smoke` runs two layers of verification inside Docker:
1. **Firmware Block I/O fault injection ([tests/uefi_meta_test.c](tests/uefi_meta_test.c)):** Exercises the real `persist_transition()` code from `uefi/bootx64.c` under write, flush, read, and corrupt-readback faults.
2. **16 live QEMU + OVMF + `i6300esb` end-to-end tests ([tests/smoke_test.py](tests/smoke_test.py)):**
   - Healthy cold boot, `A → B` and `B → A` roundtrip OTA (`v1 → v2 → v3`), native `/dev/ota/status`, and zero-resident-verifier confirmation.
   - Tampered Ed25519 signature (`HTTP 403`, zero disk writes), corrupted payload SHA-256 (`HTTP 422`), monotonic anti-downgrade (`HTTP 409`), and immutable staged-trial protection (`HTTP 409` on second install before reboot).
   - Automatic hardware-watchdog rollback on early startup stall, corrupt raw IFS PE32+ header, failing `checks.d/` application hook, mismatched IFS/ROOT release versions, and malformed Ed25519 public key.
   - Real mid-flash `SIGKILL` power cut verifying byte-identical `IFS_A` and `ROOT_A` plus intact persistent `/data` marker after cold boot.
   - Single torn ping-pong metadata copy recovery, fail-closed `recovery required` halt when both copies are corrupt, and fail-closed trial abort when the watchdog device is absent.

### Other Make targets

| Command | Purpose |
| --- | --- |
| `make run-hang` / `make run-good` | Boot a disposable trial disk directly on the serial terminal (`Ctrl+A, X` to exit QEMU). |
| `make run-ota` | Boot a fresh VM with QNX HTTP forwarded to `127.0.0.1:8080` (override with `OTA_PORT`). |
| `make console-dev` | Run the SolidJS UI with Vite HMR on `127.0.0.1:5173` backed by the live server on `:3000`. |
| `make image` | Rebuild the pinned Ubuntu 24.04 + Clang/LLD + Bun + QEMU/OVMF container image. |

## Fork & extend

- **Add application health checks:** Place any executable script or binary in `/system/etc/plexor/checks.d/` (via [images/system.build.in](images/system.build.in)). `plexor-verify` runs hooks in lexicographical order with a per-hook timeout and pets the watchdog only on forward progress; any non-zero exit vetoes commit.
- **Port to another watchdog:** Implement `plexor_wdt_ops_t` from [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) and wire it into `plexor_wdt_open_default()` (plus the matching early-boot arming path in your board's bootloader).
- **Sign custom updates:** Use `build/plexor-bundle keygen`, `sign`, `verify`, and `inspect`, then upload `.pxb` bundles over `POST /update` or through the Console Inspector's **Upload** tab.

## Scope & threat model

The console and guest HTTP endpoints are designed for an isolated development machine and are published only on host loopback (`127.0.0.1`). Ed25519 signatures authorize bundle contents, while HTTP itself does not authenticate callers — production deployments must isolate control endpoints or wrap them in authenticated transport. QEMU power-cut tests prove software durability across abrupt process termination, not the write-cache behavior of a specific physical flash controller.

[Technical specification & explicit threat model](SPEC.md) · [Roadmap](ROADMAP.md) · [Apache 2.0 License](LICENSE)
