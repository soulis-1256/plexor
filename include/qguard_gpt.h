/*
 * qguard_gpt.h - Strict GPT partition discovery by deterministic Unique Partition GUID
 *
 * Shared between QNX target tools (/dev/hd0) and host tools (disk images).
 * Validates both the primary GPT header CRC32 and partition entry array CRC32
 * before returning any partition LBA/offset.
 */

#ifndef QGUARD_GPT_H
#define QGUARD_GPT_H

#include <stdint.h>

typedef enum {
    QGUARD_PART_ESP = 0,
    QGUARD_PART_META,
    QGUARD_PART_IFS_A,
    QGUARD_PART_IFS_B,
    QGUARD_PART_ROOT_A,
    QGUARD_PART_ROOT_B,
    QGUARD_PART_DATA
} qguard_part_role_t;

typedef struct {
    uint32_t gpt_index;    /* 0-based index in GPT partition array (matches QNX /dev/hd0.<fs>.<idx>) */
    uint64_t first_lba;    /* First 512-byte sector */
    uint64_t last_lba;     /* Last inclusive 512-byte sector */
    uint64_t byte_offset;  /* first_lba * 512 */
    uint64_t byte_size;    /* (last_lba - first_lba + 1) * 512 */
} qguard_gpt_part_t;

/* Return 1 if fd starts with a valid GPT primary header ("EFI PART"), 0 if not, -1 on I/O error */
int qguard_gpt_is_gpt_disk(int fd);

/* Look up a partition by exact 16-byte UEFI wire-format Unique Partition GUID */
int qguard_gpt_find_by_part_guid(int fd, const uint8_t part_guid[16], qguard_gpt_part_t *out);

/* Look up a standard QGuard partition role (ESP, META, IFS_A, IFS_B, ROOT_A, ROOT_B, DATA) */
int qguard_gpt_find_by_role(int fd, qguard_part_role_t role, qguard_gpt_part_t *out);

/* Parse human role name (case-insensitive: "ROOT_A", "IFS_B", "DATA", "QGUARD_META", etc.) */
int qguard_gpt_role_from_name(const char *name, qguard_part_role_t *out);

/* Copy the 16-byte Unique Partition GUID for a given QGuard partition role */
int qguard_gpt_role_guid(qguard_part_role_t role, uint8_t out_guid[16]);

#endif /* QGUARD_GPT_H */
