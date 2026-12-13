#!/bin/sh
# 10-core-devs - Built-in Plexor boot verification hook
# Verifies essential QNX microkernel resource managers are live before commit.
set -e

for node in /dev/pci/server_id_1 /dev/hd0 /dev/random /dev/socket /dev/ota/status; do
    if [ ! -e "${node}" ]; then
        echo "plexor-check[10-core-devs]: missing device node ${node}" >&2
        exit 1
    fi
done
exit 0
