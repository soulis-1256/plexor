/*
 * plexor_resmgr.h - QNX Neutrino 8.0 /dev/ota Resource Manager
 *
 * Exposes native QNX pathname nodes inside plexord:
 *   /dev/ota/status (0444) - Read-only live JSON status snapshot
 *   /dev/ota/ctl    (0200) - Control channel ("commit", "pet", "reboot")
 */

#ifndef PLEXOR_RESMGR_H
#define PLEXOR_RESMGR_H

#include "plexor_ota.h"

typedef struct plexor_resmgr plexor_resmgr_t;

/*
 * Initialize dispatch and attach /dev/ota/status + /dev/ota/ctl, then start
 * a dedicated QNX dispatch worker thread. Must be called AFTER any fork().
 */
int plexor_resmgr_start(plexor_ota_ctx_t *ota_ctx, plexor_resmgr_t **out_rm);

/* Stop dispatch loop and release resource manager resources */
void plexor_resmgr_stop(plexor_resmgr_t *rm);

#endif /* PLEXOR_RESMGR_H */
