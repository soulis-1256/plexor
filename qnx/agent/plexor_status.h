/*
 * plexor_status.h - Live JSON status serializer for Plexor (QNX 8.0)
 *
 * Shared between HTTP GET /status (plexord) and /dev/ota/status resource manager.
 */

#ifndef PLEXOR_STATUS_H
#define PLEXOR_STATUS_H

#include <stddef.h>
#include "plexor_ota.h"

/*
 * Populate `out_json` with a NUL-terminated JSON object describing:
 *   - immutable running slot + release version/build (from slot_release_path)
 *   - live OTA progress/result state
 *   - authoritative PLEXOR_META state and both ping-pong Copy 0 / Copy 1 snapshots
 *   - hardware watchdog state from plexor_wdt_hal
 *
 * Returns byte length written (excluding NUL) on success, or -1 with errno set.
 */
int plexor_status_format_json(char *out_json, size_t out_cap, plexor_ota_ctx_t *ctx);

#endif /* PLEXOR_STATUS_H */
