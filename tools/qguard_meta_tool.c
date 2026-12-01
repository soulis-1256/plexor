/*
 * qguard_meta_tool.c - Host CLI for creating, inspecting, and updating QGUARD_META ping-pong images
 *
 * Works on either a standalone qguard_meta.bin file or directly against a GPT disk image
 * (automatically locating the QGUARD_META partition by its GPT Type/Partition GUID).
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <errno.h>

#include "qguard_meta.h"

static const char *state_str(uint8_t s)
{
    switch (s) {
    case QGUARD_STATE_CONFIRMED: return "CONFIRMED";
    case QGUARD_STATE_TRIAL:     return "TRIAL";
    case QGUARD_STATE_ROLLBACK:  return "ROLLBACK";
    default:                     return "UNKNOWN";
    }
}

static char slot_char(uint8_t s)
{
    return (s == QGUARD_SLOT_A) ? 'A' : (s == QGUARD_SLOT_B ? 'B' : '?');
}

/* Detect if path is a GPT disk image and return byte offset of QGUARD_META partition, else 0 */
static int64_t find_meta_offset(FILE *fp)
{
    uint8_t hdr[512];
    if (fseek(fp, 512, SEEK_SET) != 0) return 0;
    if (fread(hdr, 1, 512, fp) != 512) return 0;
    if (memcmp(hdr, "EFI PART", 8) != 0) {
        return 0; /* Raw standalone qguard_meta.bin */
    }

    uint64_t entries_lba = 0;
    uint32_t num_entries = 0;
    uint32_t entry_size = 0;
    memcpy(&entries_lba, hdr + 72, 8);
    memcpy(&num_entries, hdr + 80, 4);
    memcpy(&entry_size, hdr + 84, 4);
    if (entry_size < 128 || num_entries == 0 || num_entries > 256) return -1;

    static const uint8_t part_guid[16] = QGUARD_META_PART_GUID_BYTES;
    static const uint8_t type_guid[16] = QGUARD_META_TYPE_GUID_BYTES;

    uint8_t ent[256];
    for (uint32_t i = 0; i < num_entries; i++) {
        if (fseek(fp, (long)(entries_lba * 512ULL + (uint64_t)i * entry_size), SEEK_SET) != 0) break;
        if (fread(ent, 1, entry_size < sizeof(ent) ? entry_size : sizeof(ent), fp) < 128) break;
        if (memcmp(ent, type_guid, 16) == 0 || memcmp(ent + 16, part_guid, 16) == 0) {
            uint64_t first_lba = 0;
            memcpy(&first_lba, ent + 32, 8);
            return (int64_t)(first_lba * 512ULL);
        }
    }
    return -1;
}

static int read_copies(FILE *fp, int64_t base_off, qguard_meta_t *c0, qguard_meta_t *c1)
{
    memset(c0, 0, sizeof(*c0));
    memset(c1, 0, sizeof(*c1));
    if (fseek(fp, (long)(base_off + QGUARD_META_COPY0_OFFSET), SEEK_SET) != 0) return -1;
    if (fread(c0, 1, sizeof(*c0), fp) != sizeof(*c0)) return -1;
    if (fseek(fp, (long)(base_off + QGUARD_META_COPY1_OFFSET), SEEK_SET) != 0) return -1;
    if (fread(c1, 1, sizeof(*c1), fp) != sizeof(*c1)) return -1;
    return 0;
}

static int write_copy(FILE *fp, int64_t base_off, int copy_idx, const qguard_meta_t *m)
{
    uint8_t block[QGUARD_META_BLOCK_SIZE];
    memset(block, 0, sizeof(block));
    memcpy(block, m, sizeof(*m));
    int64_t off = base_off + (copy_idx == 0 ? QGUARD_META_COPY0_OFFSET : QGUARD_META_COPY1_OFFSET);
    if (fseek(fp, (long)off, SEEK_SET) != 0) return -1;
    if (fwrite(block, 1, sizeof(block), fp) != sizeof(block)) return -1;
    return fflush(fp);
}

static void print_copy(int idx, const qguard_meta_t *m)
{
    int valid = qguard_meta_is_valid(m);
    printf("  copy[%d]: %s | seq=%llu active=%c pending=%c state=%s tries=%u wdt=%us rollbacks=%u lbf=0x%x crc=0x%08x\n",
           idx, valid ? "VALID" : "INVALID",
           (unsigned long long)m->seq,
           slot_char(m->active_slot), slot_char(m->pending_slot),
           state_str(m->state), m->tries_left, m->wdt_timeout_sec,
           m->rollback_count, m->last_boot_flags, m->crc32);
}

static int parse_slot(const char *s)
{
    if (!s) return -1;
    if (s[0] == 'A' || s[0] == 'a' || s[0] == '0') return QGUARD_SLOT_A;
    if (s[0] == 'B' || s[0] == 'b' || s[0] == '1') return QGUARD_SLOT_B;
    return -1;
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr,
            "Usage:\n"
            "  %s init   <qguard_meta.bin> [active_slot=A] [wdt_sec=12]\n"
            "  %s dump   <qguard_meta.bin|disk.img>\n"
            "  %s trial  <qguard_meta.bin|disk.img> <slot:A|B> [tries=1] [wdt_sec=12]\n"
            "  %s commit <qguard_meta.bin|disk.img> <slot:A|B>\n",
            argv[0], argv[0], argv[0], argv[0]);
        return 1;
    }

    const char *cmd = argv[1];
    const char *path = argv[2];

    if (strcmp(cmd, "init") == 0) {
        int slot = (argc >= 4) ? parse_slot(argv[3]) : QGUARD_SLOT_A;
        uint32_t wdt = (argc >= 5) ? (uint32_t)atoi(argv[4]) : QGUARD_DEFAULT_WDT_SEC;
        if (slot < 0) { fprintf(stderr, "Invalid slot\n"); return 1; }

        FILE *fp = fopen(path, "wb+");
        if (!fp) { perror("fopen"); return 1; }

        /* 1 MiB zero-filled raw partition image */
        uint8_t zero[4096];
        memset(zero, 0, sizeof(zero));
        for (int i = 0; i < 256; i++) {
            if (fwrite(zero, 1, sizeof(zero), fp) != sizeof(zero)) {
                perror("fwrite"); fclose(fp); return 1;
            }
        }

        qguard_meta_t m;
        memset(&m, 0, sizeof(m));
        m.magic = QGUARD_META_MAGIC;
        m.version = QGUARD_META_VERSION;
        m.seq = 1;
        m.active_slot = (uint8_t)slot;
        m.pending_slot = (uint8_t)slot;
        m.state = QGUARD_STATE_CONFIRMED;
        m.tries_left = 0;
        m.wdt_timeout_sec = wdt;
        m.crc32 = qguard_meta_compute_crc(&m);

        if (write_copy(fp, 0, 0, &m) != 0) { perror("write_copy"); fclose(fp); return 1; }
        fclose(fp);
        printf("Initialized %s (1 MiB) active=%c seq=1 wdt=%us\n", path, slot_char((uint8_t)slot), wdt);
        return 0;
    }

    FILE *fp = fopen(path, strcmp(cmd, "dump") == 0 ? "rb" : "rb+");
    if (!fp) { perror("fopen"); return 1; }

    int64_t base_off = find_meta_offset(fp);
    if (base_off < 0) {
        fprintf(stderr, "ERROR: GPT disk detected but QGUARD_META partition not found\n");
        fclose(fp);
        return 1;
    }

    qguard_meta_t c0, c1;
    if (read_copies(fp, base_off, &c0, &c1) != 0) {
        fprintf(stderr, "ERROR: Failed to read QGUARD_META copies\n");
        fclose(fp);
        return 1;
    }
    int sel = qguard_meta_select(&c0, &c1);

    if (strcmp(cmd, "dump") == 0) {
        printf("QGUARD_META @ offset 0x%llx (authoritative copy=%d)\n",
               (unsigned long long)base_off, sel);
        print_copy(0, &c0);
        print_copy(1, &c1);
        fclose(fp);
        return (sel < 0) ? 2 : 0;
    }

    qguard_meta_t cur;
    if (sel == 0) cur = c0;
    else if (sel == 1) cur = c1;
    else {
        memset(&cur, 0, sizeof(cur));
        cur.magic = QGUARD_META_MAGIC;
        cur.version = QGUARD_META_VERSION;
        cur.wdt_timeout_sec = QGUARD_DEFAULT_WDT_SEC;
    }

    int target_copy = (sel == 0) ? 1 : 0;

    if (strcmp(cmd, "trial") == 0) {
        if (argc < 4) { fprintf(stderr, "Missing slot\n"); fclose(fp); return 1; }
        int slot = parse_slot(argv[3]);
        if (slot < 0) { fprintf(stderr, "Invalid slot\n"); fclose(fp); return 1; }
        uint8_t tries = (argc >= 5) ? (uint8_t)atoi(argv[4]) : QGUARD_DEFAULT_TRIES;
        uint32_t wdt = (argc >= 6) ? (uint32_t)atoi(argv[5]) : cur.wdt_timeout_sec;
        if (wdt < QGUARD_MIN_WDT_SEC) wdt = QGUARD_DEFAULT_WDT_SEC;

        cur.seq++;
        cur.pending_slot = (uint8_t)slot;
        cur.state = QGUARD_STATE_TRIAL;
        cur.tries_left = tries;
        cur.wdt_timeout_sec = wdt;
        cur.crc32 = qguard_meta_compute_crc(&cur);

        if (write_copy(fp, base_off, target_copy, &cur) != 0) {
            perror("write_copy"); fclose(fp); return 1;
        }
        printf("Armed TRIAL slot=%c tries=%u wdt=%us -> wrote copy[%d] seq=%llu\n",
               slot_char((uint8_t)slot), tries, wdt, target_copy, (unsigned long long)cur.seq);
        fclose(fp);
        return 0;
    }

    if (strcmp(cmd, "commit") == 0) {
        if (argc < 4) { fprintf(stderr, "Missing slot\n"); fclose(fp); return 1; }
        int slot = parse_slot(argv[3]);
        if (slot < 0) { fprintf(stderr, "Invalid slot\n"); fclose(fp); return 1; }

        cur.seq++;
        cur.active_slot = (uint8_t)slot;
        cur.pending_slot = (uint8_t)slot;
        cur.state = QGUARD_STATE_CONFIRMED;
        cur.tries_left = 0;
        cur.crc32 = qguard_meta_compute_crc(&cur);

        if (write_copy(fp, base_off, target_copy, &cur) != 0) {
            perror("write_copy"); fclose(fp); return 1;
        }
        printf("Committed slot=%c -> wrote copy[%d] seq=%llu\n",
               slot_char((uint8_t)slot), target_copy, (unsigned long long)cur.seq);
        fclose(fp);
        return 0;
    }

    fprintf(stderr, "Unknown command: %s\n", cmd);
    fclose(fp);
    return 1;
}
