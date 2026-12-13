<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/plexor-mark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/plexor-mark-light.svg" />
    <img src="assets/plexor-mark-light.svg" width="28" height="28" alt="" />
  </picture>
  &nbsp;Plexor
</h1>

**Self-recovering A/B OS updates for QNX 8.0.**

A failed update on a remote robot, industrial controller, or edge machine shouldn't require sending a technician across the country to recover it. Plexor keeps two full copies of QNX 8.0 on disk, writes signed updates only to the spare slot, and arms a hardware watchdog in UEFI **before QNX starts**. Once the new system proves healthy, the verifier confirms the slot, disarms the watchdog, and **exits** — leaving no permanent health-check process behind.

The reference target runs **QNX Neutrino 8.0 (`x86_64`)** on **QEMU Q35** with **OVMF UEFI** and an emulated **Intel `i6300esb` PCI watchdog**. The browser console triggers scenarios and displays live state; all slot selection, signature verification, and rollback decisions run inside the target.

![Plexor Mission Control console showing live A/B slot recovery on QNX 8.0](assets/console-preview.png)

## Run it

**Prerequisites:**

- `x86_64` Linux host (or Windows with WSL2)
- Git, GNU Make, and Docker
- A licensed Linux install of [QNX SDP 8.0](https://qnx.software/en/developers/get-started/qnx-everywhere) (`x86_64`)

```bash
git clone https://github.com/soulis-1256/plexor.git
cd plexor
make console
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) to walk through safe updates, signature and downgrade checks, boot stalls, failed health checks, and mid-write power cuts.

- **First run:** Builds the pinned Docker toolchain container, generates an ephemeral Ed25519 development keypair in `build/`, compiles the UEFI switcher and QNX images, and boots QNX (~2–3 minutes; later runs reuse the cached container).
- **Custom QNX paths:** Make mounts `~/qnx800` and `~/.qnx` read-only by default. Override them if your install lives elsewhere:
  ```bash
  QNX_SDP_DIR=/path/to/qnx800 QNX_CFG_DIR=/path/to/.qnx make console
  ```
- **Custom port:** Pass `CONSOLE_PORT=3001 make console` if port `3000` is already in use.
- **Virtualization:** Uses `/dev/kvm` automatically when available, and falls back to software QEMU (TCG) on environments without KVM (such as nested VMs or WSL2 without nested virtualization).
- **Other useful targets:** `make run-ota` (boot QNX directly with HTTP forwarded to `127.0.0.1:8080`), `make shell` (drop into the build container), `make clean` (wipe `build/`).

## How it works

1. **Verify and write to the spare slot.** `plexord` checks the bundle's Ed25519 signature and minimum version floor from its 256-byte header, then streams the QNX boot image (`IFS`) and root filesystem (`ROOT`) into the inactive GPT slot. If power is lost mid-write, the running slot is never touched.
2. **Arm the watchdog before QNX starts.** Once SHA-256 hashes match, `plexord` stages a one-shot trial and reboots. On boot, the standalone UEFI switcher ([uefi/bootx64.c](uefi/bootx64.c)) checks both CRC32 boot records and arms the `i6300esb` hardware watchdog before loading QNX.
3. **Verify once and exit.** When the new OS comes up, [plexor-verify](qnx/verify/plexor_verify.c) checks `/system`, `/data`, networking, `/dev/ota`, local HTTP health, and any executable hooks in `/system/etc/plexor/checks.d/`. If everything passes, it commits the slot, disarms the watchdog, and exits.
4. **Roll back automatically on failure.** If startup stalls or any health check fails, the slot is never confirmed. The hardware watchdog resets the machine, and UEFI boots straight back into the previous working slot.

## Integrating & porting

- **Custom health checks:** Drop any executable script or binary into `/system/etc/plexor/checks.d/`. A non-zero exit or timeout vetoes the commit and triggers automatic rollback.
- **Native QNX & HTTP control:** Read live JSON state from `/dev/ota/status`, send control commands via `/dev/ota/ctl`, or stream signed `.pxb` bundles to `POST /update` on `:8080`.
- **Other watchdog silicon:** Implement `plexor_wdt_ops_t` in [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) without modifying the OTA core (see porting notes in [SPEC.md](SPEC.md)).

## Codebase

| Component | Path | Role |
| --- | --- | --- |
| UEFI Boot Switcher | [uefi/bootx64.c](uefi/bootx64.c) | Standalone C11 switcher, CRC32 boot-record state machine, early watchdog arming, raw GPT IFS loader |
| QNX Update Service | [qnx/agent/](qnx/agent/) | `/dev/ota` resource manager, HTTP `:8080`, Ed25519 header verification, streaming SHA-256 writer |
| One-Shot Verifier | [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) | Runs boot and app checks once, commits the slot, disarms the watchdog, and exits |
| Watchdog Driver | [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) · [qnx/wdt/](qnx/wdt/) | Hardware abstraction layer with Intel `i6300esb` PCI driver |
| Shared Metadata & Crypto | [include/](include/) · [qnx/libmeta/](qnx/libmeta/) | 128-byte `PLEXOR_META` layout, GPT GUID lookup, ping-pong writes, Ed25519/SHA-256 helpers |
| Target Images & Tools | [images/](images/) · [tools/](tools/) | Slot-agnostic QNX buildfiles, init scripts, disk builder, and `.pxb` signing CLIs |
| Mission Control Console | [host/console/](host/console/) | Optional local web UI and QEMU scenario runner for interactive testing |
| Automated Test Suite | [tests/](tests/) | Firmware block-I/O fault injection (`uefi_meta_test.c`) and 16 live QEMU tests (`smoke_test.py`) |

## Test it

```bash
make smoke
```

Runs headless inside Docker: firmware block-I/O fault injection ([tests/uefi_meta_test.c](tests/uefi_meta_test.c)) followed by 16 live QEMU tests ([tests/smoke_test.py](tests/smoke_test.py)) covering roundtrip `A ↔ B` updates, signature/downgrade rejections, watchdog rollbacks, torn metadata, and mid-write `SIGKILL` power cuts.

## Scope

- **Local development endpoints:** The console and guest HTTP API bind only to `127.0.0.1`.
- **Bundle vs. transport auth:** Ed25519 signatures authorize bundle contents, not HTTP callers — production deployments must isolate or authenticate control endpoints.
- **Emulated storage:** QEMU power-cut tests verify software safety across abrupt process termination, not a specific physical flash controller's write cache.

For partition layouts, metadata ABI, porting notes, and the full threat model, see [SPEC.md](SPEC.md).

## License

Licensed under the [Apache License 2.0](LICENSE).
