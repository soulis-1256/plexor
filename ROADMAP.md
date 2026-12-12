# Plexor roadmap

The [specification](SPEC.md) describes the design. The [quickstart](README.md#run-it) covers setup and the guided demo.

## Boot and recovery

- [x] Build a freestanding UEFI switcher for QEMU Q35 and OVMF.
- [x] Select between two QNX boot images and system filesystems using redundant boot records.
- [x] Arm the emulated i6300esb watchdog before booting a trial and restore the previous slot if the trial stalls.
- [x] Verify metadata writes and stop for recovery when boot records cannot be trusted.
- [x] Refuse an unprotected trial if the watchdog is absent or cannot be armed.

## QNX update service

- [x] Verify Ed25519 signatures and enforce the minimum release epoch before writing.
- [x] Stream both images into the inactive slot, check their SHA-256 hashes and persist a trial record.
- [x] Protect a pending trial from a second installation.
- [x] Mount the signed system read-only, check release compatibility and validate the update key.
- [x] Check storage, networking, the QNX resource manager, HTTP health and application hooks before confirmation.

## Reproducible demonstration

- [x] Provide a Docker build, a setup guide, an architecture diagram and a five-scenario browser console.
- [x] Exercise both update directions, downgrade rejection, altered bundles and failed health checks.
- [x] Cut VM power while writing the inactive filesystem. Verify the active images are byte-identical and read a saved data marker after recovery.
- [x] Exercise a second install, damaged boot records, an absent watchdog, mismatched images and a malformed key in [live QEMU tests](tests/smoke_test.py).
- [x] Inject write, flush and readback failures in [firmware tests](tests/uefi_meta_test.c).
- [ ] Publish a short walkthrough showing QNX boot and recovery.

## Beyond the reference demo

- [ ] Validate watchdog timing and storage durability on a physical target.
- [ ] Add authenticated remote management and a deployment-specific key provisioning process.
