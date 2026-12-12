#!/usr/bin/env bash
# Zero-root, reproducible QEMU launcher for Plexor (QNX 8.0 UEFI A/B + i6300esb hardware watchdog).
# Runs inside the pinned Plexor Docker container (OVMF paths guaranteed by Dockerfile).
set -euo pipefail

if [ "${PLEXOR_IN_DOCKER:-0}" != "1" ]; then
    echo "ERROR: run_qemu.sh must be executed inside the Plexor Docker container (use 'make run-hang' / 'make smoke')." >&2
    exit 1
fi

DISK="${1:-build/plexor-disk-hang.img}"
OVMF_CODE="${OVMF_CODE:-/usr/share/OVMF/OVMF_CODE_4M.fd}"
OVMF_VARS_SRC="${OVMF_VARS_SRC:-/usr/share/OVMF/OVMF_VARS_4M.fd}"
OVMF_VARS_LOCAL="${OVMF_VARS_LOCAL:-build/OVMF_VARS.fd}"

if [ ! -f "$DISK" ]; then
    echo "ERROR: Disk image not found: $DISK (run 'make disk-hang' first)" >&2
    exit 1
fi

if [ ! -f "$OVMF_CODE" ]; then
    echo "ERROR: OVMF_CODE not found at $OVMF_CODE" >&2
    exit 1
fi

# Always use a fresh writable copy of OVMF_VARS so UEFI NVRAM changes stay local
if [ ! -f "$OVMF_VARS_LOCAL" ]; then
    cp "$OVMF_VARS_SRC" "$OVMF_VARS_LOCAL"
fi

KVM_ARGS=()
if [ -w /dev/kvm ]; then
    KVM_ARGS=(-enable-kvm -cpu host)
else
    KVM_ARGS=(-cpu max)
fi

exec qemu-system-x86_64 \
    -machine q35 \
    "${KVM_ARGS[@]}" \
    -smp 2 \
    -m 512M \
    -drive "if=pflash,format=raw,readonly=on,file=${OVMF_CODE}" \
    -drive "if=pflash,format=raw,file=${OVMF_VARS_LOCAL}" \
    -drive "file=${DISK},format=raw,if=none,id=disk0" \
    -device "ide-hd,drive=disk0,bus=ide.0" \
    -netdev "user,id=net0,hostfwd=tcp::2222-:22,hostfwd=tcp::8080-:8080" \
    -device "virtio-net-pci,netdev=net0" \
    -object "rng-random,filename=/dev/urandom,id=rng0" \
    -device "virtio-rng-pci,rng=rng0" \
    -device "i6300esb" \
    -action "watchdog=reset" \
    -nographic \
    -serial mon:stdio
