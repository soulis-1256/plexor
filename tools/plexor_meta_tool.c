/*
 * plexor_meta_tool.c - Host CLI (plexor-meta) for PLEXOR_META raw files and GPT disk images
 *
 * Links directly against the shared qnx/libmeta implementation (plexor_gpt.c + plexor_meta_io.c)
 * so host and target share identical GPT CRC validation and ping-pong metadata logic.
 */

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "plexor_meta.h"
#include "plexor_meta_io.h"

static int parse_slot(const char *s)
{
    if (!s) return -1;
    if (s[0] == 'A' || s[0] == 'a' || s[0] == '0') return PLEXOR_SLOT_A;
    if (s[0] == 'B' || s[0] == 'b' || s[0] == '1') return PLEXOR_SLOT_B;
    return -1;
}

static void print_copy(int idx, int valid, const plexor_meta_t *m)
{
    printf("  copy[%d]: %s | seq=%llu active=%c pending=%c state=%s tries=%u wdt=%us "
           "epoch=(min=%u A=%u B=%u) ifs=(A=%u B=%u) rollbacks=%u lbf=0x%x crc=0x%08x\n",
           idx, valid ? "VALID" : "INVALID",
           (unsigned long long)m->seq,
           plexor_slot_char(m->active_slot),
           plexor_slot_char(m->pending_slot),
           plexor_state_name(m->state),
           m->tries_left, m->wdt_timeout_sec,
           m->min_epoch, m->slot_a_epoch, m->slot_b_epoch,
           m->slot_a_ifs_size, m->slot_b_ifs_size,
           m->rollback_count, m->last_boot_flags, m->crc32);
}

static void print_json(uint64_t base_off, const plexor_meta_pair_t *pair)
{
    const plexor_meta_t *cur = &pair->current;
    printf("{\"meta_lba\":%llu,\"active_copy\":%d,"
           "\"seq\":%llu,\"active_slot\":\"%c\",\"pending_slot\":\"%c\","
           "\"state\":\"%s\",\"tries_left\":%u,\"wdt_timeout_sec\":%u,"
           "\"rollback_count\":%u,\"last_boot_flags\":%u,"
           "\"min_epoch\":%u,\"slot_a_epoch\":%u,\"slot_b_epoch\":%u,"
           "\"slot_a_ifs_size\":%u,\"slot_b_ifs_size\":%u,\"copies\":[",
           (unsigned long long)(base_off / PLEXOR_SECTOR_SIZE),
           pair->active_copy,
           (unsigned long long)cur->seq,
           plexor_slot_char(cur->active_slot),
           plexor_slot_char(cur->pending_slot),
           plexor_state_name(cur->state),
           (unsigned)cur->tries_left,
           (unsigned)cur->wdt_timeout_sec,
           (unsigned)cur->rollback_count,
           (unsigned)cur->last_boot_flags,
           (unsigned)cur->min_epoch,
           (unsigned)cur->slot_a_epoch,
           (unsigned)cur->slot_b_epoch,
           (unsigned)cur->slot_a_ifs_size,
           (unsigned)cur->slot_b_ifs_size);
    for (int i = 0; i < 2; i++) {
        const plexor_meta_t *c = &pair->copy[i];
        printf("%s{\"index\":%d,\"valid\":%s,\"seq\":%llu,"
               "\"active_slot\":\"%c\",\"pending_slot\":\"%c\","
               "\"state\":\"%s\",\"tries_left\":%u,\"rollback_count\":%u,"
               "\"min_epoch\":%u,\"crc32\":%u}",
               (i == 1) ? "," : "",
               i,
               pair->valid[i] ? "true" : "false",
               (unsigned long long)c->seq,
               plexor_slot_char(c->active_slot),
               plexor_slot_char(c->pending_slot),
               plexor_state_name(c->state),
               (unsigned)c->tries_left,
               (unsigned)c->rollback_count,
               (unsigned)c->min_epoch,
               (unsigned)c->crc32);
    }
    printf("]}\n");
}

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr,
            "Usage:\n"
            "  %s init      <plexor_meta.bin> [active=A] [wdt_sec=12] [epoch=1] [ifs_a_size=0] [ifs_b_size=0]\n"
            "  %s dump      <plexor_meta.bin|disk.img>\n"
            "  %s dump-json <plexor_meta.bin|disk.img>\n"
            "  %s trial     <plexor_meta.bin|disk.img> <slot:A|B> [tries=1] [wdt_sec=12]\n"
            "  %s commit    <plexor_meta.bin|disk.img> <slot:A|B>\n",
            argv[0], argv[0], argv[0], argv[0], argv[0]);
        return 1;
    }

    const char *cmd = argv[1];
    const char *path = argv[2];

    if (strcmp(cmd, "init") == 0) {
        int slot = (argc >= 4) ? parse_slot(argv[3]) : PLEXOR_SLOT_A;
        uint32_t wdt = (argc >= 5) ? (uint32_t)strtoul(argv[4], NULL, 0) : PLEXOR_DEFAULT_WDT_SEC;
        uint32_t epoch = (argc >= 6) ? (uint32_t)strtoul(argv[5], NULL, 0) : 1u;
        uint32_t ifs_a = (argc >= 7) ? (uint32_t)strtoul(argv[6], NULL, 0) : 0u;
        uint32_t ifs_b = (argc >= 8) ? (uint32_t)strtoul(argv[7], NULL, 0) : 0u;
        if (slot < 0) {
            fprintf(stderr, "Invalid slot\n");
            return 1;
        }
        if (plexor_meta_io_init_file(path, (uint8_t)slot, wdt, epoch, ifs_a, ifs_b) != 0) {
            fprintf(stderr, "ERROR: init failed: %s\n", strerror(errno));
            return 1;
        }
        printf("Initialized %s (1 MiB) active=%c seq=1 wdt=%us epoch=%u ifs=(A=%u B=%u)\n",
               path, plexor_slot_char((uint8_t)slot), wdt, epoch, ifs_a, ifs_b);
        return 0;
    }

    int ro_cmd = (strcmp(cmd, "dump") == 0 || strcmp(cmd, "dump-json") == 0);
    int fd = open(path, ro_cmd ? O_RDONLY : O_RDWR);
    if (fd < 0) {
        perror("open");
        return 1;
    }

    uint64_t base_off = 0;
    if (plexor_meta_io_resolve(fd, &base_off) != 0) {
        fprintf(stderr, "ERROR: Failed to locate PLEXOR_META partition: %s\n", strerror(errno));
        close(fd);
        return 1;
    }

    if (strcmp(cmd, "dump") == 0 || strcmp(cmd, "dump-json") == 0) {
        plexor_meta_pair_t pair;
        if (plexor_meta_io_read(fd, base_off, &pair) != 0) {
            fprintf(stderr, "ERROR: Failed to read PLEXOR_META copies: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        if (strcmp(cmd, "dump-json") == 0) {
            print_json(base_off, &pair);
        } else {
            printf("PLEXOR_META @ offset 0x%llx (authoritative copy=%d)\n",
                   (unsigned long long)base_off, pair.active_copy);
            print_copy(0, pair.valid[0], &pair.copy[0]);
            print_copy(1, pair.valid[1], &pair.copy[1]);
        }
        close(fd);
        return (pair.active_copy < 0) ? 2 : 0;
    }

    if (strcmp(cmd, "trial") == 0) {
        if (argc < 4) { fprintf(stderr, "Missing slot\n"); close(fd); return 1; }
        int slot = parse_slot(argv[3]);
        if (slot < 0) { fprintf(stderr, "Invalid slot\n"); close(fd); return 1; }
        uint8_t tries = (argc >= 5) ? (uint8_t)strtoul(argv[4], NULL, 0) : PLEXOR_DEFAULT_TRIES;
        uint32_t wdt = (argc >= 6) ? (uint32_t)strtoul(argv[5], NULL, 0) : 0u;

        plexor_meta_t out;
        int written_copy = -1;
        if (plexor_meta_io_stage_trial(fd, base_off, (uint8_t)slot, tries, wdt,
                                       0, 0, NULL, &out, &written_copy) != 0) {
            fprintf(stderr, "ERROR: trial failed: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        printf("Armed TRIAL slot=%c tries=%u wdt=%us -> wrote copy[%d] seq=%llu\n",
               plexor_slot_char((uint8_t)slot), out.tries_left, out.wdt_timeout_sec,
               written_copy, (unsigned long long)out.seq);
        close(fd);
        return 0;
    }

    if (strcmp(cmd, "commit") == 0) {
        if (argc < 4) { fprintf(stderr, "Missing slot\n"); close(fd); return 1; }
        int slot = parse_slot(argv[3]);
        if (slot < 0) { fprintf(stderr, "Invalid slot\n"); close(fd); return 1; }

        plexor_meta_t out;
        int written_copy = -1;
        int changed = 0;
        if (plexor_meta_io_commit(fd, base_off, (uint8_t)slot, &out, &written_copy, &changed) != 0) {
            fprintf(stderr, "ERROR: commit failed: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        printf("Committed slot=%c -> %s copy[%d] seq=%llu\n",
               plexor_slot_char((uint8_t)slot),
               changed ? "wrote" : "kept",
               written_copy, (unsigned long long)out.seq);
        close(fd);
        return 0;
    }

    fprintf(stderr, "Unknown command: %s\n", cmd);
    close(fd);
    return 1;
}
