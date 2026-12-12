#!/bin/sh
# 50-app-selftest - Fault-injection verification hook for rollback testing
# Simulates a domain application failing post-update startup self-tests even
# though the QNX kernel, storage, networking, and plexord booted cleanly.
echo "[50-app-selftest] CRITICAL: simulated application self-test FAILED -> vetoing slot $1" >&2
exit 1
