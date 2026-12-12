/*
 * plexor_ota.c - Plexor Streaming OTA Verifier & Inactive-Slot Flasher (QNX 8.0)
 */

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysmgr.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>

#include "plexor_bundle.h"
#include "plexor_gpt.h"
#include "plexor_meta.h"
#include "plexor_meta_io.h"
#include "plexor_wdt_hal.h"
#include "plexor_ota.h"

#define PLEXOR_OTA_CHUNK_SIZE (64u * 1024u)

static void copy_str_safe(char *dst, size_t cap, const char *src)
{
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1u;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static int pwrite_all(int fd, const void *buf, size_t len, uint64_t offset)
{
    const uint8_t *p = (const uint8_t *)buf;
    size_t done = 0;
    while (done < len) {
        ssize_t w = pwrite(fd, p + done, len - done, (off_t)(offset + done));
        if (w < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (w == 0) {
            errno = EIO;
            return -1;
        }
        done += (size_t)w;
    }
    return 0;
}

int plexor_ota_ctx_init(
    plexor_ota_ctx_t *ctx,
    uint8_t running_slot,
    const char *disk_dev,
    const char *slot_release_path,
    const char *pubkey_path)
{
    if (!ctx || running_slot > PLEXOR_SLOT_B || !disk_dev || !pubkey_path) {
        errno = EINVAL;
        return -1;
    }
    memset(ctx, 0, sizeof(*ctx));
    ctx->running_slot = running_slot;
    ctx->disk_dev = disk_dev;
    ctx->slot_release_path = slot_release_path;
    ctx->pubkey_path = pubkey_path;
    copy_str_safe(ctx->prog.last_result, sizeof(ctx->prog.last_result), "idle");
    if (pthread_mutex_init(&ctx->lock, NULL) != 0) {
        return -1;
    }
    return 0;
}

void plexor_ota_ctx_destroy(plexor_ota_ctx_t *ctx)
{
    if (!ctx) return;
    pthread_mutex_destroy(&ctx->lock);
}

void plexor_ota_get_progress(plexor_ota_ctx_t *ctx, plexor_ota_progress_t *out)
{
    if (!ctx || !out) return;
    pthread_mutex_lock(&ctx->lock);
    *out = ctx->prog;
    pthread_mutex_unlock(&ctx->lock);
}

static void ota_finish_state(plexor_ota_ctx_t *ctx, const char *result, const char *version)
{
    pthread_mutex_lock(&ctx->lock);
    ctx->prog.in_progress = 0;
    copy_str_safe(ctx->prog.last_result, sizeof(ctx->prog.last_result), result);
    if (version && version[0] != '\0') {
        copy_str_safe(ctx->prog.last_version, sizeof(ctx->prog.last_version), version);
    }
    pthread_mutex_unlock(&ctx->lock);
}

static int stream_partition_and_hash(
    plexor_ota_ctx_t *ctx,
    int disk_fd,
    uint64_t part_byte_offset,
    uint32_t payload_size,
    plexor_stream_read_fn read_fn,
    void *stream_ctx,
    uint8_t out_sha256[32])
{
    EVP_MD_CTX *mctx = EVP_MD_CTX_new();
    if (!mctx) {
        errno = ENOMEM;
        return -1;
    }
    if (EVP_DigestInit_ex(mctx, EVP_sha256(), NULL) != 1) {
        EVP_MD_CTX_free(mctx);
        errno = EIO;
        return -1;
    }

    uint8_t *buf = (uint8_t *)malloc(PLEXOR_OTA_CHUNK_SIZE);
    if (!buf) {
        EVP_MD_CTX_free(mctx);
        errno = ENOMEM;
        return -1;
    }

    uint32_t written = 0;
    while (written < payload_size) {
        uint32_t rem = payload_size - written;
        size_t chunk = (rem < PLEXOR_OTA_CHUNK_SIZE) ? (size_t)rem : PLEXOR_OTA_CHUNK_SIZE;

        if (read_fn(stream_ctx, buf, chunk) != 0) {
            int saved = errno ? errno : EIO;
            free(buf);
            EVP_MD_CTX_free(mctx);
            errno = saved;
            return -1;
        }
        if (EVP_DigestUpdate(mctx, buf, chunk) != 1) {
            free(buf);
            EVP_MD_CTX_free(mctx);
            errno = EIO;
            return -1;
        }
        if (pwrite_all(disk_fd, buf, chunk, part_byte_offset + (uint64_t)written) != 0) {
            int saved = errno;
            free(buf);
            EVP_MD_CTX_free(mctx);
            errno = saved;
            return -1;
        }
        written += (uint32_t)chunk;

        pthread_mutex_lock(&ctx->lock);
        ctx->prog.bytes_written += chunk;
        pthread_mutex_unlock(&ctx->lock);
    }

    free(buf);

    /* Ensure all written raw partition blocks hit disk before checking hash / metadata */
    if (fsync(disk_fd) != 0) {
        int saved = errno;
        EVP_MD_CTX_free(mctx);
        errno = saved;
        return -1;
    }

    unsigned int md_len = 0;
    int ok = (EVP_DigestFinal_ex(mctx, out_sha256, &md_len) == 1 && md_len == 32u);
    EVP_MD_CTX_free(mctx);
    if (!ok) {
        errno = EIO;
        return -1;
    }
    return 0;
}

plexor_ota_err_t plexor_ota_install_stream(
    plexor_ota_ctx_t *ctx,
    uint64_t content_length,
    plexor_stream_read_fn read_fn,
    void *stream_ctx,
    plexor_ota_result_t *out)
{
    if (!ctx || !read_fn || !out) {
        return PLEXOR_OTA_ERR_IO;
    }
    memset(out, 0, sizeof(*out));

    /* 1. Serialize OTA operations so HTTP and /dev/ota can never race */
    pthread_mutex_lock(&ctx->lock);
    if (ctx->prog.in_progress) {
        pthread_mutex_unlock(&ctx->lock);
        out->err = PLEXOR_OTA_ERR_BUSY;
        copy_str_safe(out->detail, sizeof(out->detail), "ota_already_in_progress");
        return out->err;
    }
    ctx->prog.in_progress = 1;
    ctx->prog.bytes_written = 0;
    ctx->prog.total_bytes = content_length;
    copy_str_safe(ctx->prog.last_result, sizeof(ctx->prog.last_result), "verifying");
    pthread_mutex_unlock(&ctx->lock);

    uint64_t max_bundle = (uint64_t)sizeof(plexor_bundle_hdr_t) +
                          (uint64_t)PLEXOR_BUNDLE_MAX_IFS_SIZE +
                          (uint64_t)PLEXOR_BUNDLE_MAX_ROOT_SIZE;
    if (content_length < sizeof(plexor_bundle_hdr_t) || content_length > max_bundle) {
        ota_finish_state(ctx, "rejected_bad_size", NULL);
        out->err = PLEXOR_OTA_ERR_BAD_HEADER;
        copy_str_safe(out->detail, sizeof(out->detail), "bundle_size_out_of_bounds");
        return out->err;
    }

    /* 2. Read fixed 256-byte bundle header BEFORE touching any disk sector */
    plexor_bundle_hdr_t hdr;
    if (read_fn(stream_ctx, &hdr, sizeof(hdr)) != 0) {
        ota_finish_state(ctx, "failed_header_read", NULL);
        out->err = PLEXOR_OTA_ERR_IO;
        copy_str_safe(out->detail, sizeof(out->detail), "short_read_header");
        return out->err;
    }

    if (!plexor_bundle_hdr_validate_basic(&hdr)) {
        ota_finish_state(ctx, "rejected_bad_header", NULL);
        out->err = PLEXOR_OTA_ERR_BAD_HEADER;
        copy_str_safe(out->detail, sizeof(out->detail), "invalid_bundle_header");
        return out->err;
    }

    uint64_t expected_total = (uint64_t)sizeof(hdr) + (uint64_t)hdr.ifs_size + (uint64_t)hdr.root_size;
    if (content_length != expected_total) {
        ota_finish_state(ctx, "rejected_length_mismatch", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BAD_HEADER;
        copy_str_safe(out->detail, sizeof(out->detail), "content_length_mismatch");
        return out->err;
    }

    /* 3. Cryptographic Ed25519 signature verification BEFORE opening disk for write */
    if (plexor_bundle_verify_hdr_sig(&hdr, ctx->pubkey_path) != 0) {
        ota_finish_state(ctx, "rejected_invalid_signature", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BAD_SIGNATURE;
        copy_str_safe(out->detail, sizeof(out->detail), "invalid_ed25519_signature");
        return out->err;
    }

    pthread_mutex_lock(&ctx->lock);
    copy_str_safe(ctx->prog.last_version, sizeof(ctx->prog.last_version), hdr.version_str);
    pthread_mutex_unlock(&ctx->lock);

    /* 4. Resolve inactive GPT partitions & check anti-downgrade epoch BEFORE writing */
    uint8_t target_slot = (ctx->running_slot == PLEXOR_SLOT_A) ? PLEXOR_SLOT_B : PLEXOR_SLOT_A;
    plexor_part_role_t ifs_role  = (target_slot == PLEXOR_SLOT_A) ? PLEXOR_PART_IFS_A  : PLEXOR_PART_IFS_B;
    plexor_part_role_t root_role = (target_slot == PLEXOR_SLOT_A) ? PLEXOR_PART_ROOT_A : PLEXOR_PART_ROOT_B;

    int disk_fd = open(ctx->disk_dev, O_RDWR);
    if (disk_fd < 0) {
        ota_finish_state(ctx, "failed_disk_open", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_IO;
        copy_str_safe(out->detail, sizeof(out->detail), "disk_open_failed");
        return out->err;
    }

    uint64_t meta_off = 0;
    plexor_meta_pair_t pair;
    plexor_gpt_part_t ifs_part;
    plexor_gpt_part_t root_part;
    memset(&pair, 0, sizeof(pair));
    memset(&ifs_part, 0, sizeof(ifs_part));
    memset(&root_part, 0, sizeof(root_part));

    if (plexor_meta_io_resolve(disk_fd, &meta_off) != 0 ||
        plexor_meta_io_read(disk_fd, meta_off, &pair) != 0 ||
        pair.active_copy < 0 ||
        plexor_gpt_find_by_role(disk_fd, ifs_role, &ifs_part) != 0 ||
        plexor_gpt_find_by_role(disk_fd, root_role, &root_part) != 0) {
        close(disk_fd);
        ota_finish_state(ctx, "failed_gpt_or_meta", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_IO;
        copy_str_safe(out->detail, sizeof(out->detail), "gpt_or_meta_invalid");
        return out->err;
    }

    if ((uint64_t)hdr.ifs_size > ifs_part.byte_size ||
        (uint64_t)hdr.root_size > root_part.byte_size) {
        close(disk_fd);
        ota_finish_state(ctx, "rejected_payload_too_large", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BAD_HEADER;
        copy_str_safe(out->detail, sizeof(out->detail), "payload_exceeds_partition");
        return out->err;
    }

    /* Never overwrite the last confirmed fallback slot (e.g. while running an unconfirmed TRIAL boot) */
    if (target_slot == pair.current.active_slot) {
        close(disk_fd);
        ota_finish_state(ctx, "rejected_active_slot_protected", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BUSY;
        copy_str_safe(out->detail, sizeof(out->detail), "cannot_overwrite_active_slot");
        return out->err;
    }

    /* A staged slot is already bootable, even before the first reboot.
     * An interrupted replacement would leave TRIAL pointing at mixed images. */
    if (pair.current.state != PLEXOR_STATE_CONFIRMED) {
        close(disk_fd);
        ota_finish_state(ctx, "rejected_unconfirmed_boot", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BUSY;
        copy_str_safe(out->detail, sizeof(out->detail), "boot_not_confirmed");
        return out->err;
    }

    /* Monotonic anti-downgrade gate: reject any epoch strictly below min_epoch */
    if (hdr.epoch < pair.current.min_epoch) {
        close(disk_fd);
        ota_finish_state(ctx, "rejected_downgrade", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_DOWNGRADE;
        snprintf(out->detail, sizeof(out->detail),
                 "downgrade_rejected(bundle_epoch=%u < min_epoch=%u)",
                 (unsigned)hdr.epoch, (unsigned)pair.current.min_epoch);
        return out->err;
    }

    /* 5. Stream-flash INACTIVE IFS partition + streaming SHA-256 verification */
    pthread_mutex_lock(&ctx->lock);
    copy_str_safe(ctx->prog.last_result, sizeof(ctx->prog.last_result), "flashing_ifs");
    ctx->prog.total_bytes = (uint64_t)hdr.ifs_size + (uint64_t)hdr.root_size;
    pthread_mutex_unlock(&ctx->lock);

    uint8_t computed_ifs_sha[32];
    if (stream_partition_and_hash(ctx, disk_fd, ifs_part.byte_offset, hdr.ifs_size,
                                  read_fn, stream_ctx, computed_ifs_sha) != 0) {
        close(disk_fd);
        ota_finish_state(ctx, "failed_ifs_flash", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_IO;
        copy_str_safe(out->detail, sizeof(out->detail), "ifs_stream_write_failed");
        return out->err;
    }
    if (CRYPTO_memcmp(computed_ifs_sha, hdr.ifs_sha256, 32) != 0) {
        /* Fail closed: PLEXOR_META untouched; active slot remains authoritative */
        close(disk_fd);
        ota_finish_state(ctx, "rejected_ifs_hash", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_BAD_HASH;
        copy_str_safe(out->detail, sizeof(out->detail), "ifs_sha256_mismatch");
        return out->err;
    }

    /* 6. Stream-flash INACTIVE ROOT partition (if present) + streaming SHA-256 verification */
    if (hdr.root_size > 0) {
        pthread_mutex_lock(&ctx->lock);
        copy_str_safe(ctx->prog.last_result, sizeof(ctx->prog.last_result), "flashing_root");
        pthread_mutex_unlock(&ctx->lock);

        uint8_t computed_root_sha[32];
        if (stream_partition_and_hash(ctx, disk_fd, root_part.byte_offset, hdr.root_size,
                                      read_fn, stream_ctx, computed_root_sha) != 0) {
            close(disk_fd);
            ota_finish_state(ctx, "failed_root_flash", hdr.version_str);
            out->err = PLEXOR_OTA_ERR_IO;
            copy_str_safe(out->detail, sizeof(out->detail), "root_stream_write_failed");
            return out->err;
        }
        if (CRYPTO_memcmp(computed_root_sha, hdr.root_sha256, 32) != 0) {
            close(disk_fd);
            ota_finish_state(ctx, "rejected_root_hash", hdr.version_str);
            out->err = PLEXOR_OTA_ERR_BAD_HASH;
            copy_str_safe(out->detail, sizeof(out->detail), "root_sha256_mismatch");
            return out->err;
        }
    }

    /* 7. Atomically stage TRIAL boot strictly to the inactive ping-pong PLEXOR_META copy */
    uint8_t tries = (hdr.tries > 0) ? hdr.tries : PLEXOR_DEFAULT_TRIES;
    plexor_meta_t staged;
    int written_copy = -1;
    if (plexor_meta_io_stage_trial(disk_fd, meta_off, target_slot, tries, hdr.wdt_timeout_sec,
                                   hdr.epoch, hdr.ifs_size, hdr.ifs_sha256,
                                   &staged, &written_copy) != 0) {
        close(disk_fd);
        ota_finish_state(ctx, "failed_meta_stage", hdr.version_str);
        out->err = PLEXOR_OTA_ERR_IO;
        copy_str_safe(out->detail, sizeof(out->detail), "meta_stage_trial_failed");
        return out->err;
    }

    close(disk_fd);
    ota_finish_state(ctx, "staged", hdr.version_str);

    out->err = PLEXOR_OTA_OK;
    out->staged_slot = target_slot;
    out->epoch = hdr.epoch;
    out->seq = staged.seq;
    out->written_copy = written_copy;
    copy_str_safe(out->version, sizeof(out->version), hdr.version_str);
    copy_str_safe(out->detail, sizeof(out->detail), "staged_ok");
    return PLEXOR_OTA_OK;
}

int plexor_ota_commit_running(plexor_ota_ctx_t *ctx)
{
    if (!ctx) {
        errno = EINVAL;
        return -1;
    }
    pthread_mutex_lock(&ctx->lock);

    /* Pet WDT first to guarantee a fresh timeout window for the metadata fsync */
    const plexor_wdt_ops_t *ops = NULL;
    plexor_wdt_t *w = NULL;
    int wdt_open = (plexor_wdt_open_default(&ops, &w) == 0);
    if (wdt_open) {
        (void)ops->pet(w);
    }

    int fd = open(ctx->disk_dev, O_RDWR);
    if (fd < 0) {
        int saved = errno;
        if (wdt_open) ops->close(w);
        pthread_mutex_unlock(&ctx->lock);
        errno = saved;
        return -1;
    }

    uint64_t meta_off = 0;
    int rc = plexor_meta_io_resolve(fd, &meta_off);
    if (rc == 0) {
        rc = plexor_meta_io_commit(fd, meta_off, ctx->running_slot, NULL, NULL, NULL);
    }
    int saved = errno;
    close(fd);

    /* Disarm hardware WDT strictly AFTER PLEXOR_META commit is persisted to disk */
    if (rc == 0) {
        if (!wdt_open) {
            saved = ENODEV;
            rc = -1;
        } else if (ops->disarm(w) != 0) {
            saved = errno ? errno : EIO;
            rc = -1;
        }
    }
    if (wdt_open) {
        ops->close(w);
    }

    pthread_mutex_unlock(&ctx->lock);
    errno = saved;
    return rc;
}

int plexor_ota_pet_wdt(void)
{
    const plexor_wdt_ops_t *ops = NULL;
    plexor_wdt_t *w = NULL;
    if (plexor_wdt_open_default(&ops, &w) != 0) {
        return -1;
    }
    int rc = ops->pet(w);
    int saved = errno;
    ops->close(w);
    errno = saved;
    return rc;
}

void plexor_ota_reboot_now(void)
{
    sync();
    (void)sysmgr_reboot();
}
