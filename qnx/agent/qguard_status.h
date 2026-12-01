/*
 * qguard_status.h - Live JSON status serializer for QGuard (QNX 8.0)
 *
 * Shared between HTTP GET /status (qguardd) and /dev/ota/status resource manager.
 */

#ifndef QGUARD_STATUS_H
#define QGUARD_STATUS_H

#include <stddef.h>
#include "qguard_ota.h"

/*
 * Populate `out_json` with a NUL-terminated JSON object describing:
 *   - immutable running slot + release version/build (from slot_release_path)
 *   - live OTA progress/result state
 *   - authoritative QGUARD_META state and both ping-pong Copy 0 / Copy 1 snapshots
 *   - hardware watchdog state from qguard_wdt_hal
 *
 * Returns byte length written (excluding NUL) on success, or -1 with errno set.
 */
int qguard_status_format_json(char *out_json, size_t out_cap, qguard_ota_ctx_t *ctx);

#endif /* QGUARD_STATUS_H */
