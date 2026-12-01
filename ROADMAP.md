# QGuard — Roadmap & Progress (`ROADMAP.md`)

Tracks implementation milestones and verification checkpoints against [SPEC.md](SPEC.md).

---

## Milestone 0 — Core Boot Switcher, Ping-Pong Metadata & Watchdog Rollback (**DONE**)

**Goal:** Prove the hard low-level core live in QEMU + OVMF before building the OTA network agent or UI.

- [x] Shared 128-byte packed ping-pong metadata ABI (`include/qguard_meta.h`, IEEE CRC32, custom GPT GUIDs)
- [x] Freestanding 20 KB PE32+ UEFI A/B slot switcher (`uefi/bootx64.c`, `uefi/efi_min.h`) with early `i6300esb` arming before `LoadImage`/`StartImage`
- [x] QNX 8.0 target watchdog & metadata CLI (`qnx/wdt/qguard_wdt.c` -> `qguard-wdt`)
- [x] Host metadata CLI (`tools/qguard_meta_tool.c` -> `qguard-meta`) & deterministic zero-root GPT disk builder (`tools/make_gpt_disk.py`)
- [x] Minimal QNX 8.0 UEFI IFS images (Slot A healthy v1.0, Slot B healthy v2.0, Slot B hang) mounting `ROOT_A`, `ROOT_B`, and persistent `DATA`
- [x] Mandatory Dockerized build + QEMU/OVMF workflow (`Dockerfile`, `tools/docker-dev.sh`, `Makefile`)
- [x] Automated live QEMU verification (`tests/smoke_test.py` — **3/3 passing**):
  1. Healthy Slot A cold boot + `ROOT_A` verification
  2. Deliberately hanging Slot B -> real `i6300esb` hardware reset -> automatic UEFI rollback to Slot A (~9.8s)
  3. Healthy Slot B trial boot -> QNX commit & hardware watchdog disarm (verified surviving past WDT window)

*Note on M0 disk layout:* M0 hosts `SLOT_A.EFI` and `SLOT_B.EFI` on the FAT32 `ESP` to validate UEFI chainloading first. Milestone 1 migrates them into dedicated raw `IFS_A` and `IFS_B` GPT partitions per [SPEC.md](SPEC.md#3-disk-layout--full-os-ab-separation) so OTA updates never write to the ESP.

---

## Milestone 1 — Modular HALs, Raw `IFS_A`/`IFS_B`, Signed Bundles & `/dev/ota` Agent (**IN PROGRESS**)

- [x] Migrate `SLOT_A.EFI` / `SLOT_B.EFI` into raw GPT `IFS_A` / `IFS_B` partitions loaded directly by `BOOTX64.EFI` via `EFI_BLOCK_IO_PROTOCOL` (zero FAT32 ESP writes during OTA; verified live including corrupt-IFS fail-closed rollback)
- [x] Extract reusable modules: `include/qguard_wdt_hal.h` (`qguard_wdt_ops_t` + `i6300esb` driver), `qnx/libmeta/` (shared CRC32-validated GPT GUID resolver + ping-pong metadata library), and unified `images/slot_healthy.build.in` + `images/slot_init.sh`
- [x] Wire `io-sock` + `devs-vtnet_pci.so` + `dhcpcd` + `random` + OpenSSL 3 in declarative A/B `/system` QNX6 images (`images/system.build.in`, `images/data.build`) and prove live bidirectional Host↔Guest TCP/HTTP reachability via `qguardd` (`GET /status`, `GET /health`) + gateway ICMP (**5/5 live QEMU tests passing**)
- [ ] Define signed bundle format (`include/qguard_bundle.h`) and host Ed25519 + SHA-256 signer (`qguard-bundle`) with anti-downgrade epoch counter
- [ ] Extend `qguardd` with QNX `/dev/ota` resource manager and `POST /update` receiver: streaming Ed25519 + SHA-256 verification, anti-downgrade check, atomic inactive-slot (`IFS` + `ROOT`) raw partition flashing, and trial staging + reboot
- [ ] Expand live QEMU test suite: tampered signature rejection, downgrade rejection, full A->B OTA over TCP, and automated mid-flash `kill -9` power-cut recovery

---

## Milestone 2 — Healthcheck Daemon & Mission Control Fleet Console

- [ ] Build `qguard-healthd` on QNX (structured boot health checks: `/system` mount, `/data` rw, `io-sock`, critical processes -> pet WDT during checks -> commit + disarm on pass)
- [ ] Build real-time Mission Control Web Console (`host/console/`):
  - Live Slot A/B status, ping-pong Copy 0/1 sequence/CRC inspector, hardware WDT state
  - One-click signed update push (healthy v2.0, tampered bundle, hanging kernel)
  - Live **Pull Power Plug** (`kill -9` QEMU mid-flash) fault-injection trigger + instant recovery view

---

## Milestone 3 — Mender v3 Adapter, Code Audit & Submission Package

- [ ] Build clean drop-in **Mender v3 Update Module** (`qnx/mender/qguard-mender-module`) forwarding Mender lifecycle states (`Download`, `ArtifactInstall`, `ArtifactReboot`, `ArtifactCommit`, `ArtifactRollback`) to QGuard
- [ ] Full code quality & security audit (`-Wall -Wextra -Werror`, zero dead code, clean comments)
- [ ] End-to-end developer quickstart, architecture diagrams, and <3-minute live demo video
