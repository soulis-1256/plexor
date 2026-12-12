# Plexor

**Signed A/B operating system updates for QNX 8.0 with automatic rollback.**

A remote machine can lose power halfway through an update, or the new OS can stall before a recovery service starts. Plexor keeps the last working OS available in both cases. It writes the update to a spare slot and arms a watchdog in UEFI **before the new QNX image starts**. Only a healthy boot makes the new release permanent.

The reference target runs QNX Neutrino 8.0 on x86_64 in QEMU Q35 with OVMF firmware and an emulated Intel i6300esb PCI watchdog. The browser console controls the VM. Boot selection and recovery run inside the target.

## Run it

Use an x86_64 Linux host or Linux under WSL2 with Git, GNU Make and Docker Engine or Docker Desktop. Install the Linux version of [QNX SDP 8.0](https://qnx.software/en/developers/get-started/qnx-everywhere) with x86_64 target support and activate your license. The default paths are `~/qnx800` and `~/.qnx`. Set `QNX_SDP_DIR` and `QNX_CFG_DIR` if yours differ. Both directories are mounted read-only.

```bash
git clone https://github.com/soulis-1256/plexor.git
cd plexor
make console
```

The first run builds the Docker image, generates a local development signing key, builds QNX and starts the VM. Open [Mission Control](http://127.0.0.1:3000) and wait for Slot A, v1.0.0, to come online. Use `make console CONSOLE_PORT=3001` if port 3000 is busy. Ctrl+C stops the console.

### Try the five scenarios

The console keeps its working disk between runs. **Reset** replaces that disk, including its data, with a fresh v1.0.0 baseline. Use it before repeating the walkthrough or after rebuilding the images.

| Console tab | Action | What to watch |
| --- | --- | --- |
| Update | Install v2.0.0 | Slot B becomes permanent after QNX health checks pass. |
| Security | Run both the forged signature and downgrade tests | The agent rejects each update before writing either slot. |
| Hang | Deploy the build that stalls during startup | The watchdog resets the VM. UEFI restores Slot B without help from the console. |
| Self-Test | Deploy the build with a failing application check | QNX starts, but the failed check prevents confirmation. Slot B returns. |
| Power Cut | Pull the plug during the write, then power back on | The VM boots the previous release with the same boot record. |

To reproduce the shorter demo, start from **Reset**, run **Hang** first and watch v1 recover on A. Then run **Update** and **Power Cut** to see v2 recover on B. Open the **Inspector** to follow serial output and the two boot records.

## How recovery works

```mermaid
flowchart TD
    A["QNX running the confirmed OS"] --> B["Verify signature and release policy"]
    B --> C["Write boot image and filesystem to spare slot"]
    C -->|Both hashes match and writes complete| D["Record a trial and reboot"]
    C -->|Power lost before staging| A
    D --> E["UEFI records the attempt and arms the watchdog"]
    E --> F["Boot candidate and verify QNX services"]
    F -->|Checks pass| G["Persist confirmation, then disarm watchdog"]
    F -->|Boot stalls or a check fails| H["Watchdog resets the machine"]
    H -->|Trial exhausted| A
```

- [QNX update service](qnx/agent/) exposes `/dev/ota/status`, `/dev/ota/ctl` and HTTP. Each signed bundle contains both a boot image and a system filesystem. A second install cannot overwrite a pending trial.
- [UEFI switcher](uefi/bootx64.c) reads two checksummed boot records and verifies each transition on disk. If neither record is trustworthy, it stops for recovery. If the watchdog cannot be armed, it skips the trial.
- [QNX startup](images/slot_init.sh) checks the paired versions before running software from the read-only system filesystem. [Boot verification](qnx/verify/plexor_verify.c) checks storage, networking, the update service and application hooks. The [PCI watchdog driver](qnx/wdt/wdt_i6300esb.c) handles the timer on QNX.

## Verify it independently

Run `make smoke` without opening the browser. The [live tests](tests/smoke_test.py) boot QNX, install in both directions, interrupt writes, damage boot records and exercise rollback. The power-cut test compares both active partitions byte for byte and reads a saved data marker after recovery. [Firmware tests](tests/uefi_meta_test.c) inject read, write and flush failures.

The [Docker build](Dockerfile) provides Clang and LLD for UEFI, OpenSSL for signing, Bun for the console, and QEMU with OVMF. QNX SDP supplies `qcc`, `mkifs` and `mkqnx6fsimg`. KVM is used when available.

| Command | Purpose |
| --- | --- |
| `make run-hang` / `make run-good` | Watch a failed or successful trial from the serial terminal. |
| `make run-ota` | Boot a fresh VM and query [its status](http://127.0.0.1:8080/status). Override the host port with `OTA_PORT`. |
| `make console-dev` | Run the development UI on port 5173 with the live backend on port 3000. |
| `make image` | Rebuild the development container after changing the Dockerfile. |

Each `make run-*` command starts from a fresh disk copy. Use Ctrl+A, then X to quit QEMU.

## Scope

Use the console and HTTP controls on a trusted development machine. They are published on loopback and do not authenticate callers. Signing protects update contents. Keep the generated development key private. The power-cut test stops QEMU abruptly and cannot establish how a particular physical storage device handles power loss.

[Technical specification and limits](SPEC.md) · [Roadmap](ROADMAP.md) · [Apache 2.0 license](LICENSE)
