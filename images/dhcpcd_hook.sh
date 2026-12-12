#!/bin/sh
# Minimal dhcpcd hook for Plexor QNX 8.0 target.
# dhcpcd configures interface IPv4 address and default route directly via
# io-sock routing sockets; this hook persists DNS servers under /data/var/dhcpcd.

if [ -n "${new_domain_name_servers:-}" ]; then
    mkdir -p /data/var/dhcpcd
    : > /data/var/dhcpcd/resolv.conf
    for ns in ${new_domain_name_servers}; do
        echo "nameserver ${ns}" >> /data/var/dhcpcd/resolv.conf
    done
fi
exit 0
