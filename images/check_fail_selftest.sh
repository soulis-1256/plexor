#!/bin/sh
# 50-app-selftest - Verification hook that returns failure for rollback testing
# Exercises post-boot commit veto after the kernel, storage, network, and plexord are up.
echo "plexor-check[50-app-selftest]: application self-test failed on slot $1" >&2
exit 1
