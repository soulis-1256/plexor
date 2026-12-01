/*
 * qguard_ota.h - QGuard Streaming OTA Verifier, Inactive-Slot Flasher & Control Engine
 *
 * Transport-independent core shared by HTTP POST /update (qguardd) and /dev/ota/ctl.
 * Enforces strict fail-closed verification order:
 *   1. Header magic/version/size bounds
 *   2. OpenSSL 3 Ed25519 signature over signed 192-byte header (BEFORE touching disk)
 *   3. Anti-downgrade monotonic epoch check against QGUARD_META.min_epoch (BEFORE touching disk)
 *   4. Streaming SHA-256 + raw pwrite + fsync strictly to INACTIVE GPT IFS & ROOT partitions
 *   5. Atomic ping-pong TRIAL transition in QGUARD_META strictly to the inactive copy
 */

#ifndef QGUARD_OTA_H
#define QGUARD_OTA_H

#include <pthread.h>
#include <stddef.h>
#include <stdint.h>

#include "qguard_bundle.h"

typedef enum {
    QGUARD_OTA_OK = 0,
    QGUARD_OTA_ERR_BUSY,
    QGUARD_OTA_ERR_BAD_HEADER,
    QGUARD_OTA_ERR_BAD_SIGNATURE,
    QGUARD_OTA_ERR_DOWNGRADE,
    QGUARD_OTA_ERR_BAD_HASH,
    QGUARD_OTA_ERR_IO,
} qguard_ota_err_t;

typedef struct {
    int      in_progress;
    uint64_t bytes_written;
    uint64_t total_bytes;
    char     last_result[64];
    char     last_version[QGUARD_BUNDLE_VERSION_MAX];
} qguard_ota_progress_t;

typedef struct {
    uint8_t               running_slot; /* Immutable for this boot (0=A, 1=B) */
    const char           *disk_dev;
    const char           *slot_release_path;
    const char           *pubkey_path;
    pthread_mutex_t       lock;
    qguard_ota_progress_t prog;
} qguard_ota_ctx_t;

typedef struct {
    qguard_ota_err_t err;
    uint8_t          staged_slot;
    uint32_t         epoch;
    uint64_t         seq;
    int              written_copy;
    char             version[QGUARD_BUNDLE_VERSION_MAX];
    char             detail[128];
} qguard_ota_result_t;

/* Stream reader callback: must read exactly `len` bytes into `buf` (returns 0 on success, -1 on error) */
typedef int (*qguard_stream_read_fn)(void *stream_ctx, void *buf, size_t len);

int qguard_ota_ctx_init(
    qguard_ota_ctx_t *ctx,
    uint8_t running_slot,
    const char *disk_dev,
    const char *slot_release_path,
    const char *pubkey_path
);

void qguard_ota_ctx_destroy(qguard_ota_ctx_t *ctx);

void qguard_ota_get_progress(qguard_ota_ctx_t *ctx, qguard_ota_progress_t *out);

qguard_ota_err_t qguard_ota_install_stream(
    qguard_ota_ctx_t *ctx,
    uint64_t content_length,
    qguard_stream_read_fn read_fn,
    void *stream_ctx,
    qguard_ota_result_t *out
);

int qguard_ota_commit_running(qguard_ota_ctx_t *ctx);
int qguard_ota_pet_wdt(void);
void qguard_ota_reboot_now(void);

#endif /* QGUARD_OTA_H */
