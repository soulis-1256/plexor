#!/bin/sh
# slot_init.sh - Slot-agnostic QNX 8.0 boot initialization executed from IFS
#
# Detects the UEFI-booted slot dynamically from PLEXOR_META, resolves the
# matching ROOT_A/ROOT_B and DATA partitions by GPT Unique GUID, brings up
# entropy, io-sock/VirtIO networking, DHCP, and plexord (/dev/ota + HTTP :8080)
# BEFORE committing the slot and disarming the hardware watchdog.
set -e

SLOT="$(plexor-wdt booted-slot)"
ROOT_ROLE="ROOT_${SLOT}"

# Resolve QNX block device nodes dynamically from GPT Unique Partition GUIDs
ROOT_DEV="$(plexor-wdt part "${ROOT_ROLE}")"
DATA_DEV="$(plexor-wdt part DATA)"

echo "[QNX-SLOT-${SLOT}] Booted Slot ${SLOT}: GPT-resolved ${ROOT_ROLE} -> ${ROOT_DEV}, DATA -> ${DATA_DEV}"

waitfor "${ROOT_DEV}" 5
# Keep the signed filesystem byte-for-byte intact. Writable state lives on DATA.
mount -r -t qnx6 "${ROOT_DEV}" /system
# Check compatibility using only IFS tools, before executing any /system program.
expected_ifs="$(cat /system/etc/ifs-version)"
if [ -z "$expected_ifs" ] || [ "$expected_ifs" != "$1" ]; then
    echo "[QNX-SLOT-${SLOT}] IFS/ROOT release mismatch (booted $1, expected $expected_ifs)"
    exit 1
fi

waitfor "${DATA_DEV}" 5
mount -t qnx6 "${DATA_DEV}" /data

echo "[QNX-SLOT-${SLOT}] Mounted ${ROOT_ROLE} on /system:"
cat /system/etc/slot-release

# Pet hardware watchdog after storage mount so network bring-up has a full window
plexor-wdt pet || true

# Start /dev/random (required by io-sock and OpenSSL 3)
random -s /data/var/random/rnd-seed
waitfor /dev/random 5

# Bring up QNX 8.0 io-sock networking stack with VirtIO PCI NIC driver
io-sock -m phy -m pci -d vtnet_pci
waitfor /dev/socket 5
if_up -p -r 20 -m 250 vtnet0
ifconfig vtnet0 up

# Acquire IPv4 lease via DHCP (-4 IPv4-only, -A skip ARP DAD delay, -L no IPv4LL, -w wait for IP)
dhcpcd -4 -A -L -t 10 -w -f /system/etc/dhcpcd.conf -c /system/etc/dhcpcd-hook.sh vtnet0
echo "[QNX-SLOT-${SLOT}] Network interface vtnet0 configured:"
ifconfig vtnet0

# Start Plexor OTA resource manager (/dev/ota/* + HTTP :8080; binds BEFORE daemonizing)
plexord -b -s "${SLOT}" -p 8080 -k /system/etc/plexor_pub.pem
waitfor /dev/ota/status 5

# Run one-shot deterministic boot verifier (exits cleanly after commit & WDT disarm)
plexor-verify -s "${SLOT}"
plexor-wdt status

echo "[QNX-SLOT-${SLOT}] HEALTHY BOOT COMPLETE"
uname -a
