/*
 * qguard_resmgr.h - QNX Neutrino 8.0 /dev/ota Resource Manager
 *
 * Exposes native QNX pathname nodes inside qguardd:
 *   /dev/ota/status (0444) - Read-only live JSON status snapshot
 *   /dev/ota/ctl    (0200) - Control channel ("commit", "pet", "reboot")
 */

#ifndef QGUARD_RESMGR_H
#define QGUARD_RESMGR_H

#include "qguard_ota.h"

typedef struct qguard_resmgr qguard_resmgr_t;

/*
 * Initialize dispatch and attach /dev/ota/status + /dev/ota/ctl, then start
 * a dedicated QNX dispatch worker thread. Must be called AFTER any fork().
 */
int qguard_resmgr_start(qguard_ota_ctx_t *ota_ctx, qguard_resmgr_t **out_rm);

/* Stop dispatch loop and release resource manager resources */
void qguard_resmgr_stop(qguard_resmgr_t *rm);

#endif /* QGUARD_RESMGR_H */
