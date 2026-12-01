#!/bin/sh
# slot_init.sh - Slot-agnostic QNX 8.0 boot initialization executed from IFS
#
# Detects the UEFI-booted slot dynamically from QGUARD_META, resolves the
# matching ROOT_A/ROOT_B and DATA partitions by GPT Unique GUID, brings up
# entropy, io-sock/VirtIO networking, DHCP, and qguardd (/dev/ota + HTTP :8080)
# BEFORE committing the slot and disarming the hardware watchdog.
set -e

SLOT="$(qguard-wdt booted-slot)"
ROOT_ROLE="ROOT_${SLOT}"

# Resolve QNX block device nodes dynamically from GPT Unique Partition GUIDs
ROOT_DEV="$(qguard-wdt part "${ROOT_ROLE}")"
DATA_DEV="$(qguard-wdt part DATA)"

echo "[QNX-SLOT-${SLOT}] Booted Slot ${SLOT}: GPT-resolved ${ROOT_ROLE} -> ${ROOT_DEV}, DATA -> ${DATA_DEV}"

waitfor "${ROOT_DEV}" 5
mount -t qnx6 "${ROOT_DEV}" /system
waitfor "${DATA_DEV}" 5
mount -t qnx6 "${DATA_DEV}" /data

echo "[QNX-SLOT-${SLOT}] Mounted ${ROOT_ROLE} on /system:"
cat /system/etc/slot-release

# Pet hardware watchdog after storage mount so network bring-up has a full window
qguard-wdt pet || true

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

# Start QGuard OTA resource manager (/dev/ota/* + HTTP :8080; binds BEFORE daemonizing)
qguardd -b -s "${SLOT}" -p 8080 -k /system/etc/qguard_pub.pem
waitfor /dev/ota/status 5

# Run one-shot deterministic boot verifier (exits cleanly after commit & WDT disarm)
qguard-verify -s "${SLOT}"
qguard-wdt status

echo "[QNX-SLOT-${SLOT}] HEALTHY BOOT COMPLETE"
uname -a
