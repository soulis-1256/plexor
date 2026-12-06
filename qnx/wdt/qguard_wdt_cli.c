/*
 * qguard_wdt_cli.c - QNX 8.0 target CLI for hardware watchdog, QGUARD_META & GPT lookup
 *
 * Commands:
 *   qguard-wdt status                     - Inspect WDT hardware state & QGUARD_META copies
 *   qguard-wdt booted-slot                - Print slot booted by UEFI (A or B) from QGUARD_META
 *   qguard-wdt pet                        - Pet/reload hardware watchdog
 *   qguard-wdt disarm                     - Disarm hardware watchdog
 *   qguard-wdt commit <A|B>               - Confirm slot in QGUARD_META & disarm WDT
 *   qguard-wdt trial <A|B> [tries] [wdt]  - Stage trial boot in QGUARD_META
 *   qguard-wdt part <ROLE>                - Resolve GPT GUID role to QNX device node
 */

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "qguard_gpt.h"
#include "qguard_meta.h"
#include "qguard_meta_io.h"
#include "qguard_wdt_hal.h"

static const char *DEFAULT_DISK_DEV = "/dev/hd0";

static int parse_slot(const char *s)
{
    if (!s) return -1;
    if (s[0] == 'A' || s[0] == 'a' || s[0] == '0') return QGUARD_SLOT_A;
    if (s[0] == 'B' || s[0] == 'b' || s[0] == '1') return QGUARD_SLOT_B;
    return -1;
}

static int cmd_part(const char *disk_dev, const char *role_name)
{
    qguard_part_role_t role;
    if (qguard_gpt_role_from_name(role_name, &role) != 0) {
        fprintf(stderr, "[qguard-wdt] Unknown partition role: %s\n", role_name);
        return 1;
    }

    int fd = open(disk_dev, O_RDONLY);
    if (fd < 0) {
        perror("open(/dev/hd0)");
        return 1;
    }

    qguard_gpt_part_t part;
    int rc = qguard_gpt_find_by_role(fd, role, &part);
    close(fd);
    if (rc != 0) {
        fprintf(stderr, "[qguard-wdt] GPT partition %s not found: %s\n", role_name, strerror(errno));
        return 1;
    }

    /* QNX io-blk auto=partition creates /dev/hd0.qnx6.<0-based-gpt-index> for QNX6 partitions */
    if (role == QGUARD_PART_ROOT_A || role == QGUARD_PART_ROOT_B || role == QGUARD_PART_DATA) {
        printf("%s.qnx6.%u\n", disk_dev, part.gpt_index);
    } else if (role == QGUARD_PART_ESP) {
        printf("%s.dos.%u\n", disk_dev, part.gpt_index);
    } else {
        printf("index=%u first_lba=%llu size=%llu\n",
               part.gpt_index,
               (unsigned long long)part.first_lba,
               (unsigned long long)part.byte_size);
    }
    return 0;
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr,
                "Usage: %s <status|booted-slot|pet|disarm|commit <A|B>|trial <A|B> [tries] [wdt_sec]|part <ROLE>>\n",
                argv[0]);
        return 1;
    }

    const char *cmd = argv[1];

    if (strcmp(cmd, "part") == 0) {
        if (argc < 3) {
            fprintf(stderr, "Usage: %s part <ESP|QGUARD_META|IFS_A|IFS_B|ROOT_A|ROOT_B|DATA>\n", argv[0]);
            return 1;
        }
        return cmd_part(DEFAULT_DISK_DEV, argv[2]);
    }

    if (strcmp(cmd, "pet") == 0 || strcmp(cmd, "disarm") == 0) {
        const qguard_wdt_ops_t *ops = NULL;
        qguard_wdt_t *w = NULL;
        if (qguard_wdt_open_default(&ops, &w) != 0) {
            fprintf(stderr, "[qguard-wdt] Watchdog open failed: %s\n", strerror(errno));
            return 1;
        }
        int rc = (strcmp(cmd, "pet") == 0) ? ops->pet(w) : ops->disarm(w);
        if (rc == 0) {
            printf("[qguard-wdt] %s %s hardware watchdog\n",
                   strcmp(cmd, "pet") == 0 ? "Petted" : "Disarmed", ops->name);
        } else {
            fprintf(stderr, "[qguard-wdt] %s failed: %s\n", cmd, strerror(errno));
        }
        ops->close(w);
        return (rc == 0) ? 0 : 1;
    }

    int ro_cmd = (strcmp(cmd, "status") == 0 || strcmp(cmd, "booted-slot") == 0);
    int fd = open(DEFAULT_DISK_DEV, ro_cmd ? O_RDONLY : O_RDWR);
    if (fd < 0) {
        perror("open(/dev/hd0)");
        return 1;
    }

    uint64_t meta_off = 0;
    if (qguard_meta_io_resolve(fd, &meta_off) != 0) {
        fprintf(stderr, "[qguard-wdt] Failed to locate QGUARD_META in GPT: %s\n", strerror(errno));
        close(fd);
        return 1;
    }

    if (strcmp(cmd, "booted-slot") == 0) {
        qguard_meta_pair_t pair;
        if (qguard_meta_io_read(fd, meta_off, &pair) != 0 || pair.active_copy < 0) {
            fprintf(stderr, "[qguard-wdt] No valid QGUARD_META copy found\n");
            close(fd);
            return 1;
        }
        printf("%c\n", qguard_slot_char(qguard_meta_booted_slot(&pair.current)));
        close(fd);
        return 0;
    }

    if (strcmp(cmd, "status") == 0) {
        const qguard_wdt_ops_t *ops = NULL;
        qguard_wdt_t *w = NULL;
        if (qguard_wdt_open_default(&ops, &w) == 0) {
            qguard_wdt_info_t info;
            if (ops->get_info(w, &info) == 0) {
                printf("[qguard-wdt] %s: enabled=%u locked=%u reboot_en=%u prev_wdt_reset=%u "
                       "(cfg=0x%04x lock=0x%02x reload=0x%04x)\n",
                       info.driver_name, info.enabled, info.locked,
                       info.reboot_enabled, info.prev_wdt_reset,
                       info.raw_config & 0xFFFFu,
                       info.raw_status & 0xFFu,
                       (info.raw_status >> 16) & 0xFFFFu);
            }
            ops->close(w);
        }

        qguard_meta_pair_t pair;
        if (qguard_meta_io_read(fd, meta_off, &pair) != 0) {
            fprintf(stderr, "[qguard-wdt] Failed to read QGUARD_META: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        printf("[qguard-wdt] QGUARD_META @ LBA %llu (authoritative copy=%d)\n",
               (unsigned long long)(meta_off / QGUARD_SECTOR_SIZE), pair.active_copy);
        for (int i = 0; i < 2; i++) {
            const qguard_meta_t *m = &pair.copy[i];
            printf("  copy[%d]: %s seq=%llu active=%c pending=%c state=%s tries=%u wdt=%us "
                   "epoch=(min=%u A=%u B=%u) ifs=(A=%u B=%u) rollbacks=%u lbf=0x%x\n",
                   i, pair.valid[i] ? "VALID" : "INVALID",
                   (unsigned long long)m->seq,
                   qguard_slot_char(m->active_slot),
                   qguard_slot_char(m->pending_slot),
                   qguard_state_name(m->state),
                   m->tries_left, m->wdt_timeout_sec,
                   m->min_epoch, m->slot_a_epoch, m->slot_b_epoch,
                   m->slot_a_ifs_size, m->slot_b_ifs_size,
                   m->rollback_count, m->last_boot_flags);
        }
        close(fd);
        return 0;
    }

    if (strcmp(cmd, "commit") == 0) {
        int slot = (argc >= 3) ? parse_slot(argv[2]) : -1;
        if (slot < 0) {
            fprintf(stderr, "Usage: %s commit <A|B>\n", argv[0]);
            close(fd);
            return 1;
        }

        /* Pet WDT first, persist QGUARD_META commit, then disarm WDT strictly after fsync */
        const qguard_wdt_ops_t *ops = NULL;
        qguard_wdt_t *w = NULL;
        int wdt_open = (qguard_wdt_open_default(&ops, &w) == 0);
        if (wdt_open) {
            (void)ops->pet(w);
        }

        qguard_meta_t out;
        int written_copy = -1;
        int changed = 0;
        if (qguard_meta_io_commit(fd, meta_off, (uint8_t)slot, &out, &written_copy, &changed) != 0) {
            fprintf(stderr, "[qguard-wdt] Commit failed: %s\n", strerror(errno));
            if (wdt_open) ops->close(w);
            close(fd);
            return 1;
        }
        close(fd);

        if (!wdt_open) {
            fprintf(stderr, "[qguard-wdt] Commit persisted, but watchdog unavailable to disarm\n");
            return 1;
        }
        if (ops->disarm(w) != 0) {
            fprintf(stderr, "[qguard-wdt] Commit persisted, but watchdog disarm failed: %s\n", strerror(errno));
            ops->close(w);
            return 1;
        }
        ops->close(w);

        if (changed) {
            printf("[qguard-wdt] COMMITTED Slot %c -> wrote ping-pong copy[%d] seq=%llu (WDT disarmed)\n",
                   qguard_slot_char((uint8_t)slot), written_copy, (unsigned long long)out.seq);
        } else {
            printf("[qguard-wdt] Slot %c already CONFIRMED (seq=%llu, WDT disarmed)\n",
                   qguard_slot_char((uint8_t)slot), (unsigned long long)out.seq);
        }
        return 0;
    }

    if (strcmp(cmd, "trial") == 0) {
        int slot = (argc >= 3) ? parse_slot(argv[2]) : -1;
        if (slot < 0) {
            fprintf(stderr, "Usage: %s trial <A|B> [tries] [wdt_sec]\n", argv[0]);
            close(fd);
            return 1;
        }
        uint8_t tries = QGUARD_DEFAULT_TRIES;
        if (argc >= 4) {
            char *endp = NULL;
            unsigned long v = strtoul(argv[3], &endp, 10);
            if (!endp || *endp != '\0' || v == 0 || v > 255u) {
                fprintf(stderr, "[qguard-wdt] Invalid tries count: %s (expected 1..255)\n", argv[3]);
                close(fd);
                return 1;
            }
            tries = (uint8_t)v;
        }
        uint32_t wdt = 0u;
        if (argc >= 5) {
            char *endp = NULL;
            unsigned long v = strtoul(argv[4], &endp, 10);
            if (!endp || *endp != '\0' || v > QGUARD_MAX_WDT_SEC) {
                fprintf(stderr, "[qguard-wdt] Invalid wdt timeout: %s\n", argv[4]);
                close(fd);
                return 1;
            }
            wdt = (uint32_t)v;
        }

        qguard_meta_t out;
        int written_copy = -1;
        if (qguard_meta_io_stage_trial(fd, meta_off, (uint8_t)slot, tries, wdt,
                                       0, 0, NULL, &out, &written_copy) != 0) {
            fprintf(stderr, "[qguard-wdt] Trial staging failed: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        printf("[qguard-wdt] STAGED TRIAL Slot %c (tries=%u, wdt=%us) -> wrote copy[%d] seq=%llu\n",
               qguard_slot_char((uint8_t)slot), out.tries_left, out.wdt_timeout_sec,
               written_copy, (unsigned long long)out.seq);
        close(fd);
        return 0;
    }

    fprintf(stderr, "Unknown command: %s\n", cmd);
    close(fd);
    return 1;
}
