/*
 * plexor_meta_io.c - Shared POSIX ping-pong PLEXOR_META read/write/transition engine
 */

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#include "plexor_gpt.h"
#include "plexor_meta_io.h"

static int pread_full(int fd, void *buf, size_t len, uint64_t offset)
{
    uint8_t *p = (uint8_t *)buf;
    size_t done = 0;
    while (done < len) {
        ssize_t r = pread(fd, p + done, len - done, (off_t)(offset + done));
        if (r < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (r == 0) {
            errno = EIO;
            return -1;
        }
        done += (size_t)r;
    }
    return 0;
}

static int pwrite_full(int fd, const void *buf, size_t len, uint64_t offset)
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

int plexor_meta_io_resolve(int fd, uint64_t *out_base_offset)
{
    if (!out_base_offset) {
        errno = EINVAL;
        return -1;
    }

    int is_gpt = plexor_gpt_is_gpt_disk(fd);
    if (is_gpt < 0) {
        return -1;
    }
    if (is_gpt == 0) {
        *out_base_offset = 0;
        return 0;
    }

    plexor_gpt_part_t part;
    if (plexor_gpt_find_by_role(fd, PLEXOR_PART_META, &part) != 0) {
        return -1;
    }
    *out_base_offset = part.byte_offset;
    return 0;
}

int plexor_meta_io_read(int fd, uint64_t base_offset, plexor_meta_pair_t *out)
{
    if (!out) {
        errno = EINVAL;
        return -1;
    }
    memset(out, 0, sizeof(*out));

    uint8_t buf[PLEXOR_META_BLOCK_SIZE];
    if (pread_full(fd, buf, sizeof(buf), base_offset + PLEXOR_META_COPY0_OFFSET) != 0) {
        return -1;
    }
    memcpy(&out->copy[0], buf, sizeof(plexor_meta_t));

    if (pread_full(fd, buf, sizeof(buf), base_offset + PLEXOR_META_COPY1_OFFSET) != 0) {
        return -1;
    }
    memcpy(&out->copy[1], buf, sizeof(plexor_meta_t));

    out->valid[0] = plexor_meta_is_valid(&out->copy[0]);
    out->valid[1] = plexor_meta_is_valid(&out->copy[1]);
    out->active_copy = plexor_meta_select(&out->copy[0], &out->copy[1]);
    if (out->active_copy == 0) {
        out->current = out->copy[0];
    } else if (out->active_copy == 1) {
        out->current = out->copy[1];
    }
    return 0;
}

int plexor_meta_io_write_next(
    int fd,
    uint64_t base_offset,
    int current_copy,
    plexor_meta_t *next,
    int *out_written_copy
)
{
    if (!next) {
        errno = EINVAL;
        return -1;
    }
    if (next->seq == UINT64_MAX) {
        errno = EOVERFLOW;
        return -1;
    }

    int target_copy = (current_copy == 0) ? 1 : 0;
    next->magic = PLEXOR_META_MAGIC;
    next->version = PLEXOR_META_VERSION;
    next->seq++;
    next->crc32 = plexor_meta_compute_crc(next);

    uint8_t block[PLEXOR_META_BLOCK_SIZE];
    memset(block, 0, sizeof(block));
    memcpy(block, next, sizeof(*next));

    uint64_t off = base_offset + (target_copy == 0 ? PLEXOR_META_COPY0_OFFSET : PLEXOR_META_COPY1_OFFSET);
    if (pwrite_full(fd, block, sizeof(block), off) != 0) {
        return -1;
    }
    if (fsync(fd) != 0) {
        return -1;
    }
    if (out_written_copy) {
        *out_written_copy = target_copy;
    }
    return 0;
}

int plexor_meta_io_init_file(
    const char *path,
    uint8_t active_slot,
    uint32_t wdt_sec,
    uint32_t epoch,
    uint32_t ifs_a_size,
    uint32_t ifs_b_size
)
{
    if (!path || active_slot > PLEXOR_SLOT_B) {
        errno = EINVAL;
        return -1;
    }
    if (wdt_sec < PLEXOR_MIN_WDT_SEC || wdt_sec > PLEXOR_MAX_WDT_SEC) {
        wdt_sec = PLEXOR_DEFAULT_WDT_SEC;
    }

    int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        return -1;
    }

    uint8_t zero[PLEXOR_META_BLOCK_SIZE];
    memset(zero, 0, sizeof(zero));
    uint32_t blocks = PLEXOR_META_PART_SIZE / PLEXOR_META_BLOCK_SIZE;
    for (uint32_t i = 0; i < blocks; i++) {
        if (pwrite_full(fd, zero, sizeof(zero), (uint64_t)i * PLEXOR_META_BLOCK_SIZE) != 0) {
            close(fd);
            return -1;
        }
    }

    plexor_meta_t m;
    memset(&m, 0, sizeof(m));
    m.active_slot = active_slot;
    m.pending_slot = active_slot;
    m.state = PLEXOR_STATE_CONFIRMED;
    m.tries_left = 0;
    m.wdt_timeout_sec = wdt_sec;
    m.min_epoch = epoch;
    m.slot_a_epoch = epoch;
    m.slot_b_epoch = epoch;
    m.slot_a_ifs_size = ifs_a_size;
    m.slot_b_ifs_size = ifs_b_size;

    /* Passing current_copy = -1 writes initial record seq=1 to copy[0] */
    int rc = plexor_meta_io_write_next(fd, 0, -1, &m, NULL);
    int saved = errno;
    close(fd);
    errno = saved;
    return rc;
}

int plexor_meta_io_stage_trial(
    int fd,
    uint64_t base_offset,
    uint8_t target_slot,
    uint8_t tries,
    uint32_t wdt_sec,
    uint32_t target_epoch,
    uint32_t target_ifs_size,
    const uint8_t *target_sha256_or_null,
    plexor_meta_t *out_committed,
    int *out_written_copy
)
{
    if (target_slot > PLEXOR_SLOT_B || tries == 0) {
        errno = EINVAL;
        return -1;
    }

    plexor_meta_pair_t pair;
    if (plexor_meta_io_read(fd, base_offset, &pair) != 0) {
        return -1;
    }

    if (pair.active_copy < 0) {
        /* Fail closed: never synthesize slot metadata when both ping-pong copies are corrupt */
        errno = EBADMSG;
        return -1;
    }

    plexor_meta_t next = pair.current;

    if (wdt_sec >= PLEXOR_MIN_WDT_SEC && wdt_sec <= PLEXOR_MAX_WDT_SEC) {
        next.wdt_timeout_sec = wdt_sec;
    } else if (next.wdt_timeout_sec < PLEXOR_MIN_WDT_SEC) {
        next.wdt_timeout_sec = PLEXOR_DEFAULT_WDT_SEC;
    }

    next.pending_slot = target_slot;
    next.state = PLEXOR_STATE_TRIAL;
    next.tries_left = tries;

    if (target_slot == PLEXOR_SLOT_A) {
        if (target_epoch > 0) next.slot_a_epoch = target_epoch;
        if (target_ifs_size > 0) next.slot_a_ifs_size = target_ifs_size;
        if (target_sha256_or_null) memcpy(next.slot_a_sha256, target_sha256_or_null, 32);
    } else {
        if (target_epoch > 0) next.slot_b_epoch = target_epoch;
        if (target_ifs_size > 0) next.slot_b_ifs_size = target_ifs_size;
        if (target_sha256_or_null) memcpy(next.slot_b_sha256, target_sha256_or_null, 32);
    }

    if (plexor_meta_io_write_next(fd, base_offset, pair.active_copy, &next, out_written_copy) != 0) {
        return -1;
    }
    if (out_committed) {
        *out_committed = next;
    }
    return 0;
}

int plexor_meta_io_commit(
    int fd,
    uint64_t base_offset,
    uint8_t target_slot,
    plexor_meta_t *out_committed,
    int *out_written_copy,
    int *out_changed
)
{
    if (target_slot > PLEXOR_SLOT_B) {
        errno = EINVAL;
        return -1;
    }

    plexor_meta_pair_t pair;
    if (plexor_meta_io_read(fd, base_offset, &pair) != 0) {
        return -1;
    }

    if (pair.active_copy < 0) {
        /* Fail closed: never synthesize slot metadata when both ping-pong copies are corrupt */
        errno = EBADMSG;
        return -1;
    }

    if (pair.current.state == PLEXOR_STATE_CONFIRMED &&
        pair.current.active_slot == target_slot) {
        if (out_committed) *out_committed = pair.current;
        if (out_written_copy) *out_written_copy = pair.active_copy;
        if (out_changed) *out_changed = 0;
        return 0;
    }

    plexor_meta_t next = pair.current;

    next.active_slot = target_slot;
    next.pending_slot = target_slot;
    next.state = PLEXOR_STATE_CONFIRMED;
    next.tries_left = 0;

    /* Advance monotonic anti-downgrade floor once a higher-epoch slot is confirmed healthy */
    uint32_t confirmed_epoch = (target_slot == PLEXOR_SLOT_A) ? next.slot_a_epoch : next.slot_b_epoch;
    if (confirmed_epoch > next.min_epoch) {
        next.min_epoch = confirmed_epoch;
    }

    if (plexor_meta_io_write_next(fd, base_offset, pair.active_copy, &next, out_written_copy) != 0) {
        return -1;
    }
    if (out_committed) *out_committed = next;
    if (out_changed) *out_changed = 1;
    return 0;
}
