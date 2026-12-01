/*
 * qguard_gpt.c - Strict GPT primary header + partition array parser (QNX & Linux host)
 */

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <ctype.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "qguard_gpt.h"
#include "qguard_meta.h"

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

static int parse_and_validate_gpt_header(
    const uint8_t hdr[512],
    uint64_t *out_entries_lba,
    uint32_t *out_num_entries,
    uint32_t *out_entry_size,
    uint32_t *out_entries_crc
)
{
    if (memcmp(hdr, "EFI PART", 8) != 0) {
        return -1;
    }

    uint32_t hdr_size = 0;
    uint32_t stored_hdr_crc = 0;
    memcpy(&hdr_size, hdr + 12, 4);
    memcpy(&stored_hdr_crc, hdr + 16, 4);
    if (hdr_size < 92u || hdr_size > 512u) {
        return -1;
    }

    /* Verify header CRC32 with bytes [16..20) zeroed per UEFI GPT spec */
    uint8_t hdr_copy[512];
    memcpy(hdr_copy, hdr, hdr_size);
    memset(hdr_copy + 16, 0, 4);
    if (qguard_crc32(hdr_copy, hdr_size) != stored_hdr_crc) {
        return -1;
    }

    uint64_t entries_lba = 0;
    uint32_t num_entries = 0;
    uint32_t entry_size = 0;
    uint32_t entries_crc = 0;
    memcpy(&entries_lba, hdr + 72, 8);
    memcpy(&num_entries, hdr + 80, 4);
    memcpy(&entry_size, hdr + 84, 4);
    memcpy(&entries_crc, hdr + 88, 4);

    if (entry_size < 128u || entry_size > 512u || (entry_size % 8u) != 0) {
        return -1;
    }
    if (num_entries == 0 || num_entries > 256u) {
        return -1;
    }

    *out_entries_lba = entries_lba;
    *out_num_entries = num_entries;
    *out_entry_size = entry_size;
    *out_entries_crc = entries_crc;
    return 0;
}

int qguard_gpt_is_gpt_disk(int fd)
{
    uint8_t hdr[512];
    if (pread_full(fd, hdr, sizeof(hdr), QGUARD_SECTOR_SIZE) != 0) {
        return -1;
    }
    return (memcmp(hdr, "EFI PART", 8) == 0) ? 1 : 0;
}

int qguard_gpt_find_by_part_guid(int fd, const uint8_t part_guid[16], qguard_gpt_part_t *out)
{
    if (!part_guid || !out) {
        errno = EINVAL;
        return -1;
    }

    uint8_t hdr[512];
    if (pread_full(fd, hdr, sizeof(hdr), QGUARD_SECTOR_SIZE) != 0) {
        return -1;
    }

    uint64_t entries_lba = 0;
    uint32_t num_entries = 0;
    uint32_t entry_size = 0;
    uint32_t expected_entries_crc = 0;
    if (parse_and_validate_gpt_header(
            hdr, &entries_lba, &num_entries, &entry_size, &expected_entries_crc) != 0) {
        errno = EINVAL;
        return -1;
    }

    size_t table_bytes = (size_t)num_entries * (size_t)entry_size;
    /* Sector-align reads for raw block devices (/dev/hd0 on QNX) */
    size_t read_bytes = (table_bytes + (QGUARD_SECTOR_SIZE - 1u)) & ~(size_t)(QGUARD_SECTOR_SIZE - 1u);
    uint8_t *entries = (uint8_t *)malloc(read_bytes);
    if (!entries) {
        return -1;
    }

    if (pread_full(fd, entries, read_bytes, entries_lba * (uint64_t)QGUARD_SECTOR_SIZE) != 0) {
        free(entries);
        return -1;
    }

    if (qguard_crc32(entries, table_bytes) != expected_entries_crc) {
        free(entries);
        errno = EBADMSG;
        return -1;
    }

    int found = -1;
    for (uint32_t i = 0; i < num_entries; i++) {
        const uint8_t *ent = entries + (size_t)i * (size_t)entry_size;
        /* Unique Partition GUID sits at bytes [16..32) of each GPT partition entry */
        if (memcmp(ent + 16, part_guid, 16) == 0) {
            uint64_t first_lba = 0;
            uint64_t last_lba = 0;
            memcpy(&first_lba, ent + 32, 8);
            memcpy(&last_lba, ent + 40, 8);
            if (first_lba == 0 || last_lba < first_lba) {
                break;
            }
            out->gpt_index = i;
            out->first_lba = first_lba;
            out->last_lba = last_lba;
            out->byte_offset = first_lba * (uint64_t)QGUARD_SECTOR_SIZE;
            out->byte_size = (last_lba - first_lba + 1ULL) * (uint64_t)QGUARD_SECTOR_SIZE;
            found = 0;
            break;
        }
    }

    free(entries);
    if (found != 0) {
        errno = ENOENT;
    }
    return found;
}

int qguard_gpt_role_guid(qguard_part_role_t role, uint8_t out_guid[16])
{
    static const uint8_t g_esp[16]    = QGUARD_ESP_PART_GUID_BYTES;
    static const uint8_t g_meta[16]   = QGUARD_META_PART_GUID_BYTES;
    static const uint8_t g_ifs_a[16]  = QGUARD_IFS_A_PART_GUID_BYTES;
    static const uint8_t g_ifs_b[16]  = QGUARD_IFS_B_PART_GUID_BYTES;
    static const uint8_t g_root_a[16] = QGUARD_ROOT_A_PART_GUID_BYTES;
    static const uint8_t g_root_b[16] = QGUARD_ROOT_B_PART_GUID_BYTES;
    static const uint8_t g_data[16]   = QGUARD_DATA_PART_GUID_BYTES;

    if (!out_guid) {
        errno = EINVAL;
        return -1;
    }

    const uint8_t *src = NULL;
    switch (role) {
    case QGUARD_PART_ESP:    src = g_esp; break;
    case QGUARD_PART_META:   src = g_meta; break;
    case QGUARD_PART_IFS_A:  src = g_ifs_a; break;
    case QGUARD_PART_IFS_B:  src = g_ifs_b; break;
    case QGUARD_PART_ROOT_A: src = g_root_a; break;
    case QGUARD_PART_ROOT_B: src = g_root_b; break;
    case QGUARD_PART_DATA:   src = g_data; break;
    default:
        errno = EINVAL;
        return -1;
    }
    memcpy(out_guid, src, 16);
    return 0;
}

int qguard_gpt_find_by_role(int fd, qguard_part_role_t role, qguard_gpt_part_t *out)
{
    uint8_t guid[16];
    if (qguard_gpt_role_guid(role, guid) != 0) {
        return -1;
    }
    return qguard_gpt_find_by_part_guid(fd, guid, out);
}

static int str_eq_nocase(const char *a, const char *b)
{
    while (*a && *b) {
        if (toupper((unsigned char)*a) != toupper((unsigned char)*b)) return 0;
        a++;
        b++;
    }
    return (*a == '\0' && *b == '\0');
}

int qguard_gpt_role_from_name(const char *name, qguard_part_role_t *out)
{
    if (!name || !out) return -1;
    if (str_eq_nocase(name, "ESP"))                                   { *out = QGUARD_PART_ESP;    return 0; }
    if (str_eq_nocase(name, "QGUARD_META") || str_eq_nocase(name, "META")) { *out = QGUARD_PART_META;   return 0; }
    if (str_eq_nocase(name, "IFS_A"))                                 { *out = QGUARD_PART_IFS_A;  return 0; }
    if (str_eq_nocase(name, "IFS_B"))                                 { *out = QGUARD_PART_IFS_B;  return 0; }
    if (str_eq_nocase(name, "ROOT_A"))                                { *out = QGUARD_PART_ROOT_A; return 0; }
    if (str_eq_nocase(name, "ROOT_B"))                                { *out = QGUARD_PART_ROOT_B; return 0; }
    if (str_eq_nocase(name, "DATA"))                                  { *out = QGUARD_PART_DATA;   return 0; }
    return -1;
}
