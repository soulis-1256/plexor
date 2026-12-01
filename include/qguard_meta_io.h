/*
 * qguard_meta_io.h - Shared POSIX ping-pong QGUARD_META read/write/transition engine
 *
 * Works identically on QNX raw disks (/dev/hd0) and host GPT disk images or raw meta files.
 * Enforces the ping-pong invariant: every state transition increments seq, recomputes CRC32,
 * writes strictly to the inactive copy (1 - active_copy), and calls fsync().
 */

#ifndef QGUARD_META_IO_H
#define QGUARD_META_IO_H

#include <stdint.h>
#include "qguard_meta.h"

typedef struct {
    qguard_meta_t copy[2];
    int           valid[2];    /* 1 if copy[i] passed magic/version/bounds/CRC32 */
    int           active_copy; /* 0, 1, or -1 if neither copy is valid */
    qguard_meta_t current;     /* Authoritative copy (or zeroed if active_copy < 0) */
} qguard_meta_pair_t;

/*
 * Resolve byte offset of QGUARD_META inside fd:
 *   - If fd is a GPT disk, validates GPT CRCs and locates QGUARD_META by Unique GUID.
 *   - Otherwise treats fd as a standalone raw qguard_meta.bin file (offset = 0).
 */
int qguard_meta_io_resolve(int fd, uint64_t *out_base_offset);

/* Read both ping-pong copies at base_offset and select authoritative copy */
int qguard_meta_io_read(int fd, uint64_t base_offset, qguard_meta_pair_t *out);

/*
 * Write a new metadata state strictly to the inactive ping-pong copy.
 * Automatically bumps seq, computes CRC32, pads to 4 KiB, pwrites, and fsyncs.
 * Sets *out_written_copy (if non-NULL) to 0 or 1.
 */
int qguard_meta_io_write_next(
    int fd,
    uint64_t base_offset,
    int current_copy,
    qguard_meta_t *next,
    int *out_written_copy
);

/* Create a fresh 1 MiB raw QGUARD_META partition file with Copy 0 initialized */
int qguard_meta_io_init_file(
    const char *path,
    uint8_t active_slot,
    uint32_t wdt_sec,
    uint32_t epoch,
    uint32_t ifs_a_size,
    uint32_t ifs_b_size
);

/* Stage a TRIAL boot for target_slot (writing strictly to the inactive ping-pong copy) */
int qguard_meta_io_stage_trial(
    int fd,
    uint64_t base_offset,
    uint8_t target_slot,
    uint8_t tries,
    uint32_t wdt_sec,
    uint32_t target_epoch,
    uint32_t target_ifs_size,
    const uint8_t *target_sha256_or_null,
    qguard_meta_t *out_committed,
    int *out_written_copy
);

/*
 * Commit target_slot as CONFIRMED (writing strictly to the inactive ping-pong copy).
 * Sets *out_changed = 1 if a disk write was performed, or 0 if already confirmed on target_slot.
 */
int qguard_meta_io_commit(
    int fd,
    uint64_t base_offset,
    uint8_t target_slot,
    qguard_meta_t *out_committed,
    int *out_written_copy,
    int *out_changed
);

#endif /* QGUARD_META_IO_H */
