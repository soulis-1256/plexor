#!/usr/bin/env bash
# Live HMR dev launcher: runs QEMU/OTA backend (:3000) + Vite SolidJS HMR (:5173).
# Editing host/console/src/* hot-reloads in milliseconds without restarting QEMU.
set -euo pipefail

if [ "${QGUARD_IN_DOCKER:-0}" != "1" ]; then
    echo "ERROR: host/console/dev.sh must run inside Docker (use 'make console-dev')." >&2
    exit 1
fi

CONSOLE_PORT="${CONSOLE_PORT:-3000}"
VITE_PORT="${VITE_PORT:-5173}"
export CONSOLE_PORT VITE_PORT

python3 host/console/server.py --host 0.0.0.0 --port "$CONSOLE_PORT" &
SRV_PID=$!

cleanup() {
    kill "$SRV_PID" 2>/dev/null || true
    wait "$SRV_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[qguard-console-dev] SolidJS HMR live at http://localhost:${VITE_PORT}/ (API/QEMU on :${CONSOLE_PORT})"
cd host/console
exec npx vite --host 0.0.0.0 --port "$VITE_PORT"
