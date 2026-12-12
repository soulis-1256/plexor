#!/usr/bin/env bash
# Live HMR dev launcher: runs QEMU/OTA backend (:3000) + Vite SolidJS HMR (:5173).
# Editing host/console/src/* hot-reloads in milliseconds without restarting QEMU.
set -euo pipefail

if [ "${PLEXOR_IN_DOCKER:-0}" != "1" ]; then
    echo "ERROR: host/console/dev.sh must run inside Docker (use 'make console-dev')." >&2
    exit 1
fi

CONSOLE_PORT="${CONSOLE_PORT:-3000}"
VITE_PORT="${VITE_PORT:-5173}"
export CONSOLE_PORT VITE_PORT

SRV_PID=""
VITE_PID=""
CLEANED=0

cleanup() {
    if [ "$CLEANED" -eq 1 ]; then
        return
    fi
    CLEANED=1
    # Restore clean exit on Ctrl+C / SIGTERM by shutting down both Vite and server.py (+ QEMU)
    if [ -n "$VITE_PID" ] && kill -0 "$VITE_PID" 2>/dev/null; then
        kill -TERM "$VITE_PID" 2>/dev/null || true
    fi
    if [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null; then
        kill -TERM "$SRV_PID" 2>/dev/null || true
    fi
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
        alive=0
        [ -n "$VITE_PID" ] && kill -0 "$VITE_PID" 2>/dev/null && alive=1
        [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null && alive=1
        [ "$alive" -eq 0 ] && break
        sleep 0.1
    done
    [ -n "$VITE_PID" ] && kill -KILL "$VITE_PID" 2>/dev/null || true
    [ -n "$SRV_PID" ] && kill -KILL "$SRV_PID" 2>/dev/null || true
    wait "$VITE_PID" 2>/dev/null || true
    wait "$SRV_PID" 2>/dev/null || true
}
trap 'cleanup; exit 0' INT TERM
trap cleanup EXIT

python3 host/console/server.py --host 0.0.0.0 --port "$CONSOLE_PORT" &
SRV_PID=$!

echo "[plexor-console-dev] SolidJS HMR live at http://localhost:${VITE_PORT}/ (API/QEMU on :${CONSOLE_PORT}, Ctrl+C to stop)"
(
    cd host/console
    exec bun --bun ./node_modules/.bin/vite --host 0.0.0.0 --port "$VITE_PORT"
) &
VITE_PID=$!

# Wait for either child to exit, then cleanly tear down the other
wait -n "$VITE_PID" "$SRV_PID" 2>/dev/null || true
cleanup
