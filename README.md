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

The reference target runs **QNX Neutrino 8.0 (x86_64)** on **QEMU Q35** with **OVMF UEFI** and an emulated **Intel i6300esb PCI watchdog**. The browser console triggers tests and displays live state; all slot selection, signature verification, and rollback decisions run inside the target.

## Run it

Requires an x86_64 Linux host (or WSL2) with Git, GNU Make, Docker, and a licensed Linux install of [QNX SDP 8.0](https://qnx.software/en/developers/get-started/qnx-everywhere) (`x86_64`). Make mounts `~/qnx800` and `~/.qnx` read-only into the container by default (override with `QNX_SDP_DIR` and `QNX_CFG_DIR`).

```bash
git clone https://github.com/soulis-1256/plexor.git
cd plexor
make console
```

The first run builds the Docker image, generates a local Ed25519 development keypair under `build/`, compiles the UEFI switcher and QNX images, and boots QNX. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) to walk through safe updates, signature and downgrade checks, boot stalls, failed health checks, and mid-write power cuts. Pass `CONSOLE_PORT=3001` if port 3000 is busy.

## How it works

1. **Verify and write to the spare slot.** `plexord` checks the bundle's Ed25519 signature and minimum version floor from its 256-byte header, then streams the QNX boot image (`IFS`) and root filesystem (`ROOT`) into the inactive GPT slot. If power is lost mid-write, the running slot is never touched.
2. **Arm the watchdog before QNX starts.** Once SHA-256 hashes match, `plexord` stages a one-shot trial and reboots. On boot, the standalone UEFI switcher ([uefi/bootx64.c](uefi/bootx64.c)) checks both CRC32 boot records and arms the `i6300esb` hardware watchdog before loading QNX.
3. **Verify once and exit.** When the new OS comes up, [plexor-verify](qnx/verify/plexor_verify.c) checks `/system`, `/data`, networking, `/dev/ota`, local HTTP health, and any executable hooks in `/system/etc/plexor/checks.d/`. If everything passes, it commits the slot, disarms the watchdog, and exits.
4. **Roll back automatically on failure.** If startup stalls or any health check fails, the slot is never confirmed. The hardware watchdog resets the machine, and UEFI boots straight back into the previous working slot.

## Codebase

| Component | Path | Role |
| --- | --- | --- |
| UEFI Boot Switcher | [uefi/bootx64.c](uefi/bootx64.c) | Standalone C11 switcher, CRC32 boot-record state machine, early watchdog arming, raw GPT IFS loader |
| QNX Update Service | [qnx/agent/](qnx/agent/) | `/dev/ota` resource manager, HTTP `:8080`, Ed25519 header verification, streaming SHA-256 writer |
| One-Shot Verifier | [qnx/verify/plexor_verify.c](qnx/verify/plexor_verify.c) | Runs boot and app checks once, commits the slot, disarms the watchdog, and exits |
| Watchdog Driver | [include/plexor_wdt_hal.h](include/plexor_wdt_hal.h) · [qnx/wdt/](qnx/wdt/) | Hardware abstraction layer with Intel `i6300esb` PCI driver |
| Shared Metadata & Crypto | [include/](include/) · [qnx/libmeta/](qnx/libmeta/) | 128-byte `PLEXOR_META` layout, GPT GUID lookup, ping-pong writes, Ed25519/SHA-256 helpers |
| Target Images & Tools | [images/](images/) · [tools/](tools/) | Slot-agnostic QNX buildfiles, init scripts, disk builder, and `.pxb` signing CLIs |

## Test it

```bash
make smoke
```

Runs headless inside Docker: firmware block-I/O fault injection ([tests/uefi_meta_test.c](tests/uefi_meta_test.c)) followed by 16 live QEMU tests ([tests/smoke_test.py](tests/smoke_test.py)) covering roundtrip `A ↔ B` updates, signature/downgrade rejections, watchdog rollbacks, torn metadata, and mid-write `SIGKILL` power cuts.

## Scope

The console and guest HTTP endpoints are for local development and bind only to `127.0.0.1`. Ed25519 signatures authorize bundle contents, while HTTP itself does not authenticate callers — production deployments must isolate or authenticate control endpoints. QEMU power-cut tests verify software safety across abrupt process termination, not a specific physical flash controller's write cache.

For partition layouts, metadata ABI, porting notes, and the full threat model, see [SPEC.md](SPEC.md) · [Apache 2.0 License](LICENSE).
