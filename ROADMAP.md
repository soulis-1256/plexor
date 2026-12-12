# Plexor — Roadmap & Progress (`ROADMAP.md`)

Tracks implementation milestones and verification checkpoints against [SPEC.md](SPEC.md).

---

## Milestone 0 — Core Boot Switcher, Ping-Pong Metadata & Watchdog Rollback (**DONE**)

**Goal:** Prove the hard low-level core live in QEMU + OVMF before building the OTA network agent or UI.

- [x] Shared 128-byte packed ping-pong metadata ABI (`include/plexor_meta.h`, IEEE CRC32, custom GPT GUIDs)
- [x] Freestanding 20 KB PE32+ UEFI A/B slot switcher (`uefi/bootx64.c`, `uefi/efi_min.h`) with early `i6300esb` arming before `LoadImage`/`StartImage`
- [x] QNX 8.0 target watchdog & metadata CLI (`qnx/wdt/plexor_wdt_cli.c`, `qnx/wdt/wdt_i6300esb.c` -> `plexor-wdt`)
- [x] Host metadata CLI (`tools/plexor_meta_tool.c` -> `plexor-meta`) & deterministic zero-root GPT disk builder (`tools/make_gpt_disk.py`)
- [x] Minimal QNX 8.0 UEFI IFS images (Slot A healthy v1.0, Slot B healthy v2.0, Slot B hang) mounting `ROOT_A`, `ROOT_B`, and persistent `DATA`
- [x] Mandatory Dockerized build + QEMU/OVMF workflow (`Dockerfile`, `tools/docker-dev.sh`, `Makefile`)
- [x] Automated live QEMU verification (`tests/smoke_test.py` — **3/3 passing**):
  1. Healthy Slot A cold boot + `ROOT_A` verification
  2. Deliberately hanging Slot B -> real `i6300esb` hardware reset -> automatic UEFI rollback to Slot A (~9.8s)
  3. Healthy Slot B trial boot -> QNX commit & hardware watchdog disarm (verified surviving past WDT window)

*Note on M0 disk layout:* M0 hosts `SLOT_A.EFI` and `SLOT_B.EFI` on the FAT32 `ESP` to validate UEFI chainloading first. Milestone 1 migrates them into dedicated raw `IFS_A` and `IFS_B` GPT partitions per [SPEC.md](SPEC.md#3-disk-layout--full-os-ab-separation) so OTA updates never write to the ESP.

---

## Milestone 1 — Modular HALs, Raw `IFS_A`/`IFS_B`, Signed Bundles & `/dev/ota` Agent (**DONE**)

- [x] Migrate `SLOT_A.EFI` / `SLOT_B.EFI` into raw GPT `IFS_A` / `IFS_B` partitions loaded directly by `BOOTX64.EFI` via `EFI_BLOCK_IO_PROTOCOL` (zero FAT32 ESP writes during OTA; verified live including corrupt-IFS fail-closed rollback)
- [x] Extract reusable modules: `include/plexor_wdt_hal.h` (`plexor_wdt_ops_t` + `i6300esb` driver), `qnx/libmeta/` (shared CRC32-validated GPT GUID resolver, ping-pong metadata library & OpenSSL 3 bundle crypto), and unified slot-agnostic `images/slot_healthy.build.in`, `images/system.build.in`, `images/data.build`, `images/slot_init.sh`
- [x] Wire `io-sock` + `devs-vtnet_pci.so` + `dhcpcd` + `random` + OpenSSL 3 in declarative A/B `/system` QNX6 images and prove live bidirectional Host↔Guest TCP/HTTP reachability + gateway ICMP
- [x] Define 256-byte packed signed bundle ABI (`include/plexor_bundle.h`) and host Ed25519 + SHA-256 CLI (`plexor-bundle`: `keygen`, `sign`, `verify`, `inspect`) with monotonic anti-downgrade epoch
- [x] Build QNX `/dev/ota` resource manager (`/dev/ota/status`, `/dev/ota/ctl`) + HTTP `:8080` OTA engine (`plexord`): pre-write Ed25519 + anti-downgrade gate, streaming SHA-256 inactive-slot (`IFS` + `ROOT`) raw partition flasher, atomic ping-pong `TRIAL` transition, and `sysmgr_reboot()`
- [x] Automated live QEMU verification (`tests/smoke_test.py` — **9/9 passing**):
  1. Healthy Slot A cold boot (raw `IFS_A`, GPT `ROOT_A`, DHCP `10.0.2.15`, live TCP `GET /status`)
  2. Hanging Slot B -> real `i6300esb` WDT reset -> automatic rollback to Slot A
  3. Healthy Slot B trial -> QNX commit & WDT disarm -> live TCP `GET /status` (`v2.0.0`)
  4. Corrupt raw `IFS_B` -> UEFI PE32+ check fails closed -> WDT reset -> rollback to Slot A
  5. Bidirectional Host↔Guest HTTP contract (`200`/`404`/`405`), native `/dev/ota/status` & gateway `ping`
  6. Tampered Ed25519 signature rejected (`403`, zero disk writes) & tampered payload rejected (`422`, `PLEXOR_META` untouched)
  7. Live full-OS A→B OTA over TCP (`38.9 MiB` `IFS+ROOT` `v2.0.0`) -> `sysmgr_reboot()` -> commit (`min_epoch=2`, `9.2s`) -> signed `epoch=1` downgrade rejected (`409`)
  8. Live TCP OTA of signed hanging kernel -> `sysmgr_reboot()` -> real `i6300esb` WDT reset -> automatic rollback to Slot A
  9. Real mid-flash `SIGKILL` power-cut survival (`6.2 MiB` written, `IFS_B` partially overwritten, `PLEXOR_META` intact) -> clean Slot A recovery on cold boot

---

## Milestone 2 — One-Shot Boot Verifier & Mission Control Fleet Console (**DONE**)

- [x] Build one-shot deterministic C boot verifier (`qnx/verify/plexor_verify.c` -> `plexor-verify`) replacing a resident health daemon: validates `/system` mount & Ed25519 pubkey, `/data` rw `fsync()`, `io-sock`/`vtnet0` IPv4 lease, native `/dev/ota/status` IPC, local HTTP `/health`, and sorted timeout-bounded `/system/etc/plexor/checks.d/` hooks -> commits via `/dev/ota/ctl` (strictly persisting `PLEXOR_META` before disarming `i6300esb`) and exits cleanly (zero idle daemon footprint; verified live in QEMU Tests 1–10 including failing-hook WDT rollback)
- [x] Build real-time SolidJS Mission Control Web Console (`host/console/`, `make console`):
  - Light Swiss Industrial SolidJS + TypeScript workbench (bundled `IBM Plex Sans` + `IBM Plex Mono`, `lucide-solid` icons, live SSE telemetry) fitting cleanly above a `1920x1080` fold: monumental slot hero readout, live 5-stage boot pipeline + 60fps `i6300esb` countdown meter, interactive 7-partition GPT disk block map (showing live `IFS`/`ROOT` fills and mid-flash interrupted-write staining), dual-copy ping-pong `PLEXOR_META` field-diff inspector (live via `plexord` and raw GPT offline via `plexor-meta dump-json`), and filterable live UEFI/QNX serial bus
  - Tactile release & fault-injection switchboard (`v2.0.0`, `v3.0.0`, `v1.0.0` downgrade test, hanging kernel, failing app hook, forged Ed25519 signature, corrupted payload, custom `.pxb` upload)
  - Live **Pull Power** (`SIGKILL` QEMU immediately or deterministically mid-flash at 6 MiB) + one-click cold-boot recovery & baseline disk reset (visually & functionally verified live against QEMU)

---

## Milestone 3 — Roundtrip Verification, Code Audit & Submission Package

- [x] Add live full-OS **A → B → A** bidirectional roundtrip OTA + anti-downgrade escalation test (`v1.0.0 -> v2.0.0 -> v3.0.0`, `min_epoch` 1 → 2 → 3, signed `v2.0.0` rejected `409`) in `tests/smoke_test.py` (**11/11 passing**)
- [x] Full code quality & security audit (`-Wall -Wextra -Werror`, zero dead code, fail-closed active-slot overwrite protection, fail-closed unguarded-trial WDT rollback in UEFI, thread-safe `i6300esb` `libpci`/CF8-CFC serialization, fail-closed corrupt-metadata guards in `libmeta`, anti-request-smuggling duplicate `Content-Length` / `Transfer-Encoding` rejection, strict JSON-safe bundle version charset, validated CLI parsing)
- [x] Full project rename to **Plexor** across UEFI bootloader, QNX 8.0 target stack, host CLIs, Mission Control Console, docs, and demo pipeline
- [ ] Architecture diagrams, developer quickstart polish, and <3-minute live demo video
