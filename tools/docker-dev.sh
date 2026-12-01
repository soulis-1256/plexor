#!/usr/bin/env bash
# docker-dev.sh - Run QOTA builds and live QEMU tests inside a clean Docker container.
#
# Bind-mounts your local QNX SDP 8.0 (read-only) and ~/.qnx license directory at runtime.
# Works cleanly on CachyOS/Arch, Ubuntu, Fedora, and WSL2 (with automatic KVM passthrough).
set -euo pipefail

IMAGE="${QOTA_DOCKER_IMAGE:-qota-dev:latest}"
QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx800}"
QNX_CFG_DIR="${QNX_CFG_DIR:-$HOME/.qnx}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ ! -f "$QNX_SDP_DIR/qnxsdp-env.sh" ]; then
    echo "ERROR: QNX SDP not found at $QNX_SDP_DIR (set QNX_SDP_DIR=/path/to/qnx800)" >&2
    exit 1
fi
if [ ! -d "$QNX_CFG_DIR" ]; then
    echo "ERROR: QNX config/license dir not found at $QNX_CFG_DIR (set QNX_CFG_DIR=/path/to/.qnx)" >&2
    exit 1
fi

DOCKER_ARGS=(
    --rm
    -u "$(id -u):$(id -g)"
    -e "HOME=/tmp/qnx-home"
    -e "QNX_ENV=/opt/qnx800/qnxsdp-env.sh"
    -v "${REPO_ROOT}:/workspace"
    -v "${QNX_SDP_DIR}:/opt/qnx800:ro"
    -v "${QNX_CFG_DIR}:/opt/qnx-cfg-ro:ro"
    -w /workspace
)

if [ -t 0 ] && [ -t 1 ]; then
    DOCKER_ARGS+=(-it)
fi

if [ -e /dev/kvm ]; then
    KVM_GID="$(stat -c '%g' /dev/kvm)"
    DOCKER_ARGS+=(--device /dev/kvm --group-add "$KVM_GID")
fi

# QNX toolchain tools (qcc, mkifs) acquire a lockfile under $HOME/.qnx/license/.
# Keep the host ~/.qnx mount strictly read-only and copy it into an ephemeral
# writable container directory so host license state is never touched.
INIT_QNX_HOME='mkdir -p /tmp/qnx-home && rm -rf /tmp/qnx-home/.qnx && cp -r /opt/qnx-cfg-ro /tmp/qnx-home/.qnx && chmod -R u+w /tmp/qnx-home/.qnx && rm -f /tmp/qnx-home/.qnx/license/*.lck'

if [ $# -eq 0 ]; then
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" /bin/bash -c "${INIT_QNX_HOME} && exec /bin/bash"
else
    exec docker run "${DOCKER_ARGS[@]}" "$IMAGE" /bin/bash -c "${INIT_QNX_HOME} && exec /bin/bash -lc \"\$1\"" -- "$*"
fi
