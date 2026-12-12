#!/usr/bin/env bash
# docker-dev.sh - Mandatory Docker runner for all Plexor builds and live QEMU tests.
#
# Bind-mounts your local QNX SDP 8.0 (~/qnx800) and license config (~/.qnx) strictly
# read-only at runtime. Works identically on Linux (Arch/CachyOS, Ubuntu, Fedora) and WSL2.
set -euo pipefail

IMAGE="${PLEXOR_DOCKER_IMAGE:-plexor-dev:latest}"
QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx800}"
QNX_CFG_DIR="${QNX_CFG_DIR:-$HOME/.qnx}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! command -v docker >/dev/null 2>&1; then
    echo "ERROR: Docker is required to build and test Plexor (install Docker Engine or Docker Desktop + WSL2)." >&2
    exit 1
fi
if [ ! -f "$QNX_SDP_DIR/qnxsdp-env.sh" ]; then
    echo "ERROR: QNX SDP not found at $QNX_SDP_DIR (set QNX_SDP_DIR=/path/to/qnx800)" >&2
    exit 1
fi
if [ ! -d "$QNX_CFG_DIR" ]; then
    echo "ERROR: QNX config/license dir not found at $QNX_CFG_DIR (set QNX_CFG_DIR=/path/to/.qnx)" >&2
    exit 1
fi

# Auto-build the pinned container image on first run
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "[plexor] Docker image '$IMAGE' not found — building once from Dockerfile..."
    docker build --network=host -t "$IMAGE" "$REPO_ROOT"
fi

DOCKER_ARGS=(
    --rm
    --init
    -u "$(id -u):$(id -g)"
    -e "HOME=/tmp/qnx-home"
    -e "QNX_ENV=/opt/qnx800/qnxsdp-env.sh"
    -v "${REPO_ROOT}:/workspace"
    -v "${QNX_SDP_DIR}:/opt/qnx800:ro"
    -v "${QNX_CFG_DIR}:/opt/qnx-cfg-ro:ro"
    -w /workspace
)

# Optional container name to isolate concurrent sessions (e.g. console vs smoke)
if [ -n "${PLEXOR_DOCKER_NAME:-}" ]; then
    DOCKER_ARGS+=(--name "$PLEXOR_DOCKER_NAME")
fi

# Optional port forwarding (e.g. PLEXOR_DOCKER_PORTS="8000:8000 8080:8080")
if [ -n "${PLEXOR_DOCKER_PORTS:-}" ]; then
    for mapping in $PLEXOR_DOCKER_PORTS; do
        DOCKER_ARGS+=(-p "$mapping")
    done
fi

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
