/*
 * plexor_ota.h - Plexor Streaming OTA Verifier, Inactive-Slot Flasher & Control Engine
 *
 * Transport-independent core shared by HTTP POST /update (plexord) and /dev/ota/ctl.
 * Enforces strict fail-closed verification order:
 *   1. Header magic/version/size bounds
 *   2. OpenSSL 3 Ed25519 signature over signed 192-byte header (BEFORE touching disk)
 *   3. Anti-downgrade monotonic epoch check against PLEXOR_META.min_epoch (BEFORE touching disk)
 *   4. Streaming SHA-256 + raw pwrite + fsync strictly to INACTIVE GPT IFS & ROOT partitions
 *   5. Atomic ping-pong TRIAL transition in PLEXOR_META strictly to the inactive copy
 */

#ifndef PLEXOR_OTA_H
#define PLEXOR_OTA_H

#include <pthread.h>
#include <stddef.h>
#include <stdint.h>

#include "plexor_bundle.h"

typedef enum {
    PLEXOR_OTA_OK = 0,
    PLEXOR_OTA_ERR_BUSY,
    PLEXOR_OTA_ERR_BAD_HEADER,
    PLEXOR_OTA_ERR_BAD_SIGNATURE,
    PLEXOR_OTA_ERR_DOWNGRADE,
    PLEXOR_OTA_ERR_BAD_HASH,
    PLEXOR_OTA_ERR_IO,
} plexor_ota_err_t;

typedef struct {
    int      in_progress;
    uint64_t bytes_written;
    uint64_t total_bytes;
    char     last_result[64];
    char     last_version[PLEXOR_BUNDLE_VERSION_MAX];
} plexor_ota_progress_t;

typedef struct {
    uint8_t               running_slot; /* Immutable for this boot (0=A, 1=B) */
    const char           *disk_dev;
    const char           *slot_release_path;
    const char           *pubkey_path;
    pthread_mutex_t       lock;
    plexor_ota_progress_t prog;
} plexor_ota_ctx_t;

typedef struct {
    plexor_ota_err_t err;
    uint8_t          staged_slot;
    uint32_t         epoch;
    uint64_t         seq;
    int              written_copy;
    char             version[PLEXOR_BUNDLE_VERSION_MAX];
    char             detail[128];
} plexor_ota_result_t;

/* Stream reader callback: must read exactly `len` bytes into `buf` (returns 0 on success, -1 on error) */
typedef int (*plexor_stream_read_fn)(void *stream_ctx, void *buf, size_t len);

int plexor_ota_ctx_init(
    plexor_ota_ctx_t *ctx,
    uint8_t running_slot,
    const char *disk_dev,
    const char *slot_release_path,
    const char *pubkey_path
);

void plexor_ota_ctx_destroy(plexor_ota_ctx_t *ctx);

void plexor_ota_get_progress(plexor_ota_ctx_t *ctx, plexor_ota_progress_t *out);

plexor_ota_err_t plexor_ota_install_stream(
    plexor_ota_ctx_t *ctx,
    uint64_t content_length,
    plexor_stream_read_fn read_fn,
    void *stream_ctx,
    plexor_ota_result_t *out
);

int plexor_ota_commit_running(plexor_ota_ctx_t *ctx);
int plexor_ota_pet_wdt(void);
void plexor_ota_reboot_now(void);

#endif /* PLEXOR_OTA_H */
