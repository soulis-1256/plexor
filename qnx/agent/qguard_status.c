/*
 * qguard_status.c - Live JSON status serializer for QGuard (QNX 8.0)
 *
 * Collects live slot identity, raw GPT ping-pong QGUARD_META state (both copies),
 * and hardware watchdog registers via qguard_wdt_hal into a strict JSON payload.
 */

#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "qguard_meta.h"
#include "qguard_meta_io.h"
#include "qguard_wdt_hal.h"
#include "qguard_status.h"

typedef struct {
    char  *buf;
    size_t cap;
    size_t len;
    int    overflow;
} json_writer_t;

static void jw_appendf(json_writer_t *jw, const char *fmt, ...)
{
    if (jw->overflow) return;
    size_t rem = jw->cap - jw->len;
    if (rem <= 1u) {
        jw->overflow = 1;
        return;
    }

    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(jw->buf + jw->len, rem, fmt, ap);
    va_end(ap);

    if (n < 0 || (size_t)n >= rem) {
        jw->overflow = 1;
        return;
    }
    jw->len += (size_t)n;
}

static void jw_append_escaped_str(json_writer_t *jw, const char *s)
{
    jw_appendf(jw, "\"");
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; p++) {
            if (*p == '"' || *p == '\\') {
                jw_appendf(jw, "\\%c", (char)*p);
            } else if (*p < 0x20u) {
                jw_appendf(jw, "\\u%04x", (unsigned)*p);
            } else {
                jw_appendf(jw, "%c", (char)*p);
            }
        }
    }
    jw_appendf(jw, "\"");
}

static void copy_str_bounded(char *dst, size_t cap, const char *src)
{
    if (!dst || cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t n = strlen(src);
    if (n >= cap) {
        n = cap - 1u;
    }
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static void parse_slot_release(
    const char *path,
    char *slot_out, size_t slot_cap,
    char *ver_out,  size_t ver_cap,
    char *bld_out,  size_t bld_cap)
{
    copy_str_bounded(slot_out, slot_cap, "unknown");
    copy_str_bounded(ver_out,  ver_cap,  "unknown");
    copy_str_bounded(bld_out,  bld_cap,  "unknown");

    if (!path) return;
    FILE *fp = fopen(path, "r");
    if (!fp) return;

    char line[128];
    while (fgets(line, sizeof(line), fp) != NULL) {
        size_t n = strlen(line);
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) {
            line[--n] = '\0';
        }
        if (strncmp(line, "SLOT=", 5) == 0) {
            copy_str_bounded(slot_out, slot_cap, line + 5);
        } else if (strncmp(line, "VERSION=", 8) == 0) {
            copy_str_bounded(ver_out, ver_cap, line + 8);
        } else if (strncmp(line, "BUILD=", 6) == 0) {
            copy_str_bounded(bld_out, bld_cap, line + 6);
        }
    }
    fclose(fp);
}

int qguard_status_format_json(
    char *out_json,
    size_t out_cap,
    const char *disk_dev,
    const char *slot_release_path)
{
    if (!out_json || out_cap < 64u || !disk_dev) {
        errno = EINVAL;
        return -1;
    }

    char running_slot[16];
    char version[64];
    char build_id[64];
    parse_slot_release(slot_release_path,
                       running_slot, sizeof(running_slot),
                       version, sizeof(version),
                       build_id, sizeof(build_id));

    int fd = open(disk_dev, O_RDONLY);
    if (fd < 0) {
        return -1;
    }

    uint64_t meta_off = 0;
    qguard_meta_pair_t pair;
    memset(&pair, 0, sizeof(pair));
    int meta_rc = qguard_meta_io_resolve(fd, &meta_off);
    if (meta_rc == 0) {
        meta_rc = qguard_meta_io_read(fd, meta_off, &pair);
    }
    close(fd);
    if (meta_rc != 0) {
        return -1;
    }
    if (pair.active_copy < 0) {
        errno = EBADMSG;
        return -1;
    }

    int wdt_ok = 0;
    qguard_wdt_info_t wdt;
    memset(&wdt, 0, sizeof(wdt));
    const qguard_wdt_ops_t *ops = NULL;
    qguard_wdt_t *wh = NULL;
    if (qguard_wdt_open_default(&ops, &wh) == 0) {
        if (ops->get_info(wh, &wdt) == 0) {
            wdt_ok = 1;
        }
        ops->close(wh);
    }

    const qguard_meta_t *cur = &pair.current;
    json_writer_t jw = { .buf = out_json, .cap = out_cap, .len = 0, .overflow = 0 };

    jw_appendf(&jw, "{\"running_slot\":");
    jw_append_escaped_str(&jw, running_slot);
    jw_appendf(&jw, ",\"version\":");
    jw_append_escaped_str(&jw, version);
    jw_appendf(&jw, ",\"build\":");
    jw_append_escaped_str(&jw, build_id);

    jw_appendf(&jw,
        ",\"meta\":{\"meta_lba\":%llu,\"active_copy\":%d,"
        "\"seq\":%llu,\"active_slot\":\"%c\",\"pending_slot\":\"%c\","
        "\"state\":\"%s\",\"tries_left\":%u,\"wdt_timeout_sec\":%u,"
        "\"rollback_count\":%u,\"last_boot_flags\":%u,"
        "\"min_epoch\":%u,\"slot_a_epoch\":%u,\"slot_b_epoch\":%u,"
        "\"slot_a_ifs_size\":%u,\"slot_b_ifs_size\":%u,\"copies\":[",
        (unsigned long long)(meta_off / QGUARD_SECTOR_SIZE),
        pair.active_copy,
        (unsigned long long)cur->seq,
        qguard_slot_char(cur->active_slot),
        qguard_slot_char(cur->pending_slot),
        qguard_state_name(cur->state),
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
        const qguard_meta_t *c = &pair.copy[i];
        jw_appendf(&jw,
            "%s{\"index\":%d,\"valid\":%s,\"seq\":%llu,"
            "\"active_slot\":\"%c\",\"pending_slot\":\"%c\","
            "\"state\":\"%s\",\"crc32\":%u}",
            (i == 1) ? "," : "",
            i,
            pair.valid[i] ? "true" : "false",
            (unsigned long long)c->seq,
            qguard_slot_char(c->active_slot),
            qguard_slot_char(c->pending_slot),
            qguard_state_name(c->state),
            (unsigned)c->crc32);
    }
    jw_appendf(&jw, "]}");

    if (wdt_ok) {
        jw_appendf(&jw, ",\"watchdog\":{\"available\":true,\"driver\":");
        jw_append_escaped_str(&jw, wdt.driver_name);
        jw_appendf(&jw,
            ",\"enabled\":%s,\"locked\":%s,\"reboot_enabled\":%s,\"prev_wdt_reset\":%s}",
            wdt.enabled ? "true" : "false",
            wdt.locked ? "true" : "false",
            wdt.reboot_enabled ? "true" : "false",
            wdt.prev_wdt_reset ? "true" : "false");
    } else {
        jw_appendf(&jw, ",\"watchdog\":{\"available\":false}");
    }

    jw_appendf(&jw, "}\n");

    if (jw.overflow) {
        errno = ENOBUFS;
        return -1;
    }
    return (int)jw.len;
}
