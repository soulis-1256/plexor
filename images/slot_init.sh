#!/bin/sh
# slot_init.sh - Per-slot QNX 8.0 boot initialization executed from IFS
# Usage: slot-init.sh <SLOT:A|B> <ROOT_ROLE:ROOT_A|ROOT_B>
set -e

SLOT="$1"
ROOT_ROLE="$2"

# Resolve QNX block device nodes dynamically from GPT Unique Partition GUIDs
ROOT_DEV="$(qguard-wdt part "${ROOT_ROLE}")"
DATA_DEV="$(qguard-wdt part DATA)"

echo "[QNX-SLOT-${SLOT}] GPT-resolved ${ROOT_ROLE} -> ${ROOT_DEV}, DATA -> ${DATA_DEV}"

waitfor "${ROOT_DEV}" 5
mount -t qnx6 "${ROOT_DEV}" /system
waitfor "${DATA_DEV}" 5
mount -t qnx6 "${DATA_DEV}" /data

echo "[QNX-SLOT-${SLOT}] Mounted ${ROOT_ROLE} on /system:"
cat /system/etc/slot-release

qguard-wdt status
qguard-wdt commit "${SLOT}"
qguard-wdt status

echo "[QNX-SLOT-${SLOT}] HEALTHY BOOT COMPLETE"
uname -a
