/*
 * qguardd.c - QGuard Target OTA & Telemetry Daemon (QNX 8.0)
 *
 * Exposes:
 *   1. Native QNX resource manager: /dev/ota/status (JSON) & /dev/ota/ctl
 *   2. Bounded HTTP/1.1 TCP endpoint on :8080 (configurable via -p):
 *        GET  /health             - Lightweight liveness probe
 *        GET  /status             - Live JSON telemetry (slot, OTA, ping-pong meta, WDT)
 *        POST /update[?reboot=1]  - Streaming signed .qgb bundle verifier & inactive-slot flasher
 *        POST /reboot             - Clean filesystem sync & system reboot
 *
 * Daemonization (-b) binds and listens on TCP BEFORE forking, then attaches
 * /dev/ota/status + /dev/ota/ctl and spawns the resource manager dispatch
 * thread inside the daemon process (avoiding POSIX fork-after-pthread hazards).
 */

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "qguard_meta.h"
#include "qguard_meta_io.h"
#include "qguard_ota.h"
#include "qguard_resmgr.h"
#include "qguard_status.h"

#define QGUARDD_DEFAULT_PORT     8080u
#define QGUARDD_MAX_REQ_HDR      4096u
#define QGUARDD_MAX_BODY_BUF     4096u
#define QGUARDD_HDR_TIMEOUT_SEC  5
#define QGUARDD_OTA_TIMEOUT_SEC  30
#define QGUARDD_MAX_WORKERS      4

static volatile sig_atomic_t g_stop = 0;
static atomic_int g_active_workers = 0;

typedef struct {
    int               cfd;
    qguard_ota_ctx_t *ota_ctx;
} http_worker_arg_t;

static void handle_term(int sig)
{
    (void)sig;
    g_stop = 1;
}

static int parse_slot_arg(const char *s)
{
    if (!s) return -1;
    if (s[0] == 'A' || s[0] == 'a' || s[0] == '0') return QGUARD_SLOT_A;
    if (s[0] == 'B' || s[0] == 'b' || s[0] == '1') return QGUARD_SLOT_B;
    return -1;
}

static int detect_running_slot(const char *disk_dev, uint8_t *out_slot)
{
    int fd = open(disk_dev, O_RDONLY);
    if (fd < 0) return -1;

    uint64_t meta_off = 0;
    qguard_meta_pair_t pair;
    int rc = qguard_meta_io_resolve(fd, &meta_off);
    if (rc == 0) {
        rc = qguard_meta_io_read(fd, meta_off, &pair);
    }
    close(fd);
    if (rc != 0 || pair.active_copy < 0) {
        errno = EBADMSG;
        return -1;
    }
    *out_slot = qguard_meta_booted_slot(&pair.current);
    return 0;
}

static int send_all(int fd, const void *buf, size_t len)
{
    const uint8_t *p = (const uint8_t *)buf;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        sent += (size_t)n;
    }
    return 0;
}

static void send_http_json(int cfd, int status_code, const char *reason, const char *body, size_t body_len)
{
    char hdr[256];
    int hlen = snprintf(hdr, sizeof(hdr),
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: application/json\r\n"
        "Content-Length: %zu\r\n"
        "Connection: close\r\n"
        "\r\n",
        status_code, reason, body_len);
    if (hlen < 0 || (size_t)hlen >= sizeof(hdr)) return;
    if (send_all(cfd, hdr, (size_t)hlen) != 0) return;
    if (body_len > 0) {
        (void)send_all(cfd, body, body_len);
    }
}

static void graceful_close_after_early_error(int cfd)
{
    /*
     * RFC 9112 Section 9.6: when rejecting a POST body early (e.g., 403 bad
     * signature or 409 downgrade after reading only the 256-byte header),
     * half-close writes first and briefly drain unread request bytes so the
     * peer receives the HTTP error cleanly instead of a TCP RST.
     */
    (void)shutdown(cfd, SHUT_WR);
    struct timeval drain_tv = { .tv_sec = 0, .tv_usec = 300000 };
    (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &drain_tv, sizeof(drain_tv));

    uint8_t sink[8192];
    size_t drained = 0;
    const size_t max_drain = 512u * 1024u;
    while (drained < max_drain) {
        ssize_t n = recv(cfd, sink, sizeof(sink), 0);
        if (n <= 0) break;
        drained += (size_t)n;
    }
}

static int has_expect_100_continue(const char *hdr_buf, size_t hdr_len)
{
    const char *p = hdr_buf;
    const char *end = hdr_buf + hdr_len;
    while (p < end) {
        const char *eol = (const char *)memchr(p, '\n', (size_t)(end - p));
        size_t line_len = eol ? (size_t)(eol - p) : (size_t)(end - p);
        if (line_len >= 7u && strncasecmp(p, "Expect:", 7u) == 0) {
            const char *v = p + 7u;
            const char *lend = p + line_len;
            while (v < lend && (*v == ' ' || *v == '\t')) v++;
            if ((size_t)(lend - v) >= 12u && strncasecmp(v, "100-continue", 12u) == 0) {
                return 1;
            }
        }
        if (!eol) break;
        p = eol + 1;
    }
    return 0;
}

static int query_param_equals(const char *query, const char *key, const char *val)
{
    if (!query || !key || !val) return 0;
    size_t klen = strlen(key);
    size_t vlen = strlen(val);
    const char *p = query;
    while (*p != '\0') {
        const char *amp = strchr(p, '&');
        size_t seg_len = amp ? (size_t)(amp - p) : strlen(p);
        if (seg_len == klen + 1u + vlen &&
            memcmp(p, key, klen) == 0 &&
            p[klen] == '=' &&
            memcmp(p + klen + 1u, val, vlen) == 0) {
            return 1;
        }
        if (!amp) break;
        p = amp + 1;
    }
    return 0;
}

static int parse_content_length(const char *hdr_buf, size_t hdr_len, uint64_t *out_len)
{
    const char *p = hdr_buf;
    const char *end = hdr_buf + hdr_len;
    int found = 0;
    uint64_t parsed_val = 0;

    while (p < end) {
        const char *eol = (const char *)memchr(p, '\n', (size_t)(end - p));
        size_t line_len = eol ? (size_t)(eol - p) : (size_t)(end - p);

        /* Reject Transfer-Encoding (only explicit Content-Length streaming is accepted) */
        if (line_len >= 18u && strncasecmp(p, "Transfer-Encoding:", 18u) == 0) {
            return -1;
        }

        if (line_len > 15u && strncasecmp(p, "Content-Length:", 15u) == 0) {
            if (found) {
                /* Reject duplicate Content-Length headers to prevent request smuggling */
                return -1;
            }
            const char *v = p + 15u;
            const char *lend = p + line_len;
            while (v < lend && (*v == ' ' || *v == '\t')) v++;
            if (v >= lend || !isdigit((unsigned char)*v)) {
                return -1;
            }
            char tmp[32];
            size_t tlen = 0;
            while (v < lend && isdigit((unsigned char)*v) && tlen < sizeof(tmp) - 1u) {
                tmp[tlen++] = *v++;
            }
            tmp[tlen] = '\0';
            while (v < lend && (*v == ' ' || *v == '\t' || *v == '\r')) v++;
            if (v != lend) return -1;

            errno = 0;
            unsigned long long val = strtoull(tmp, NULL, 10);
            if (errno != 0) return -1;
            parsed_val = (uint64_t)val;
            found = 1;
        }
        if (!eol) break;
        p = eol + 1;
    }
    if (!found) return -1;
    *out_len = parsed_val;
    return 0;
}

typedef struct {
    int            cfd;
    const uint8_t *prefetched;
    size_t         prefetched_len;
    size_t         prefetched_pos;
} http_body_stream_t;

static int http_body_read(void *vctx, void *buf, size_t len)
{
    http_body_stream_t *st = (http_body_stream_t *)vctx;
    uint8_t *dst = (uint8_t *)buf;
    size_t done = 0;

    if (st->prefetched_pos < st->prefetched_len) {
        size_t avail = st->prefetched_len - st->prefetched_pos;
        size_t take = (avail < len) ? avail : len;
        memcpy(dst, st->prefetched + st->prefetched_pos, take);
        st->prefetched_pos += take;
        done += take;
    }

    while (done < len) {
        ssize_t n = recv(st->cfd, dst + done, len - done, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            errno = EPIPE;
            return -1;
        }
        done += (size_t)n;
    }
    return 0;
}

static void map_ota_error_to_http(qguard_ota_err_t err, int *code, const char **reason)
{
    switch (err) {
    case QGUARD_OTA_ERR_BAD_HEADER:    *code = 400; *reason = "Bad Request";           return;
    case QGUARD_OTA_ERR_BAD_SIGNATURE: *code = 403; *reason = "Forbidden";             return;
    case QGUARD_OTA_ERR_DOWNGRADE:     *code = 409; *reason = "Conflict";              return;
    case QGUARD_OTA_ERR_BUSY:          *code = 409; *reason = "Conflict";              return;
    case QGUARD_OTA_ERR_BAD_HASH:      *code = 422; *reason = "Unprocessable Entity";  return;
    default:                           *code = 500; *reason = "Internal Server Error"; return;
    }
}

static int handle_client(int cfd, qguard_ota_ctx_t *ota_ctx)
{
    struct timeval tv = { .tv_sec = QGUARDD_HDR_TIMEOUT_SEC, .tv_usec = 0 };
    (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    char req[QGUARDD_MAX_REQ_HDR];
    size_t total = 0;
    const char *hdr_end = NULL;

    while (total < sizeof(req) - 1u) {
        ssize_t n = recv(cfd, req + total, sizeof(req) - 1u - total, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        if (n == 0) break;
        total += (size_t)n;
        req[total] = '\0';
        hdr_end = strstr(req, "\r\n\r\n");
        if (hdr_end != NULL) break;
    }

    if (!hdr_end) {
        static const char bad[] = "{\"error\":\"incomplete_or_oversized_request\"}\n";
        send_http_json(cfd, 400, "Bad Request", bad, sizeof(bad) - 1u);
        return 0;
    }

    size_t hdr_bytes = (size_t)(hdr_end - req) + 4u;
    char method[16];
    char target[128];
    if (sscanf(req, "%15s %127s", method, target) != 2) {
        static const char bad[] = "{\"error\":\"malformed_request_line\"}\n";
        send_http_json(cfd, 400, "Bad Request", bad, sizeof(bad) - 1u);
        return 0;
    }

    /* Separate path and optional query string */
    const char *query = strchr(target, '?');
    char path[128];
    if (query) {
        size_t plen = (size_t)(query - target);
        if (plen >= sizeof(path)) plen = sizeof(path) - 1u;
        memcpy(path, target, plen);
        path[plen] = '\0';
        query++;
    } else {
        snprintf(path, sizeof(path), "%s", target);
    }

    if (strcmp(method, "GET") == 0) {
        if (strcmp(path, "/health") == 0) {
            static const char ok[] = "{\"ok\":true}\n";
            send_http_json(cfd, 200, "OK", ok, sizeof(ok) - 1u);
            return 0;
        }
        if (strcmp(path, "/status") == 0) {
            char body[QGUARDD_MAX_BODY_BUF];
            int blen = qguard_status_format_json(body, sizeof(body), ota_ctx);
            if (blen < 0) {
                static const char err[] = "{\"error\":\"status_read_failed\"}\n";
                send_http_json(cfd, 500, "Internal Server Error", err, sizeof(err) - 1u);
                return 0;
            }
            send_http_json(cfd, 200, "OK", body, (size_t)blen);
            return 0;
        }
        static const char nf[] = "{\"error\":\"not_found\"}\n";
        send_http_json(cfd, 404, "Not Found", nf, sizeof(nf) - 1u);
        return 0;
    }

    if (strcmp(method, "POST") == 0) {
        if (strcmp(path, "/reboot") == 0) {
            static const char ok[] = "{\"ok\":true,\"rebooting\":true}\n";
            send_http_json(cfd, 200, "OK", ok, sizeof(ok) - 1u);
            return 1; /* Caller closes socket and triggers clean reboot */
        }

        if (strcmp(path, "/update") == 0) {
            uint64_t content_len = 0;
            if (parse_content_length(req, hdr_bytes, &content_len) != 0) {
                static const char bad[] = "{\"error\":\"missing_or_invalid_content_length\"}\n";
                send_http_json(cfd, 400, "Bad Request", bad, sizeof(bad) - 1u);
                graceful_close_after_early_error(cfd);
                return 0;
            }

            if (has_expect_100_continue(req, hdr_bytes)) {
                static const char cont[] = "HTTP/1.1 100 Continue\r\n\r\n";
                (void)send_all(cfd, cont, sizeof(cont) - 1u);
            }

            /* Increase socket timeout for multi-megabyte streaming flash */
            struct timeval ota_tv = { .tv_sec = QGUARDD_OTA_TIMEOUT_SEC, .tv_usec = 0 };
            (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &ota_tv, sizeof(ota_tv));
            (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &ota_tv, sizeof(ota_tv));

            http_body_stream_t stream = {
                .cfd            = cfd,
                .prefetched     = (const uint8_t *)(req + hdr_bytes),
                .prefetched_len = total - hdr_bytes,
                .prefetched_pos = 0,
            };

            qguard_ota_result_t res;
            qguard_ota_err_t err = qguard_ota_install_stream(
                ota_ctx, content_len, http_body_read, &stream, &res);

            if (err != QGUARD_OTA_OK) {
                int code = 500;
                const char *reason = "Internal Server Error";
                map_ota_error_to_http(err, &code, &reason);
                char body[256];
                int n = snprintf(body, sizeof(body),
                                 "{\"ok\":false,\"error\":\"%s\"}\n", res.detail);
                if (n > 0 && (size_t)n < sizeof(body)) {
                    send_http_json(cfd, code, reason, body, (size_t)n);
                }
                graceful_close_after_early_error(cfd);
                return 0;
            }

            int want_reboot = query_param_equals(query, "reboot", "1");
            char body[256];
            int n = snprintf(body, sizeof(body),
                "{\"ok\":true,\"staged_slot\":\"%c\",\"version\":\"%s\","
                "\"epoch\":%u,\"seq\":%llu,\"copy\":%d,\"rebooting\":%s}\n",
                qguard_slot_char(res.staged_slot),
                res.version,
                (unsigned)res.epoch,
                (unsigned long long)res.seq,
                res.written_copy,
                want_reboot ? "true" : "false");
            if (n > 0 && (size_t)n < sizeof(body)) {
                send_http_json(cfd, 200, "OK", body, (size_t)n);
            }
            return want_reboot;
        }

        static const char nf[] = "{\"error\":\"not_found\"}\n";
        send_http_json(cfd, 404, "Not Found", nf, sizeof(nf) - 1u);
        return 0;
    }

    static const char deny[] = "{\"error\":\"method_not_allowed\"}\n";
    send_http_json(cfd, 405, "Method Not Allowed", deny, sizeof(deny) - 1u);
    return 0;
}

static void *http_worker_main(void *arg)
{
    http_worker_arg_t *w = (http_worker_arg_t *)arg;
    int cfd = w->cfd;
    qguard_ota_ctx_t *ota_ctx = w->ota_ctx;
    free(w);

    int want_reboot = handle_client(cfd, ota_ctx);
    close(cfd);
    atomic_fetch_sub(&g_active_workers, 1);

    if (want_reboot) {
        /* Brief pause so HTTP 200 FIN flushes over VirtIO before reset */
        usleep(150000);
        qguard_ota_reboot_now();
    }
    return NULL;
}

static int open_listen_socket(uint16_t port)
{
    int lfd = socket(AF_INET, SOCK_STREAM, 0);
    if (lfd < 0) {
        perror("socket");
        return -1;
    }

    int opt = 1;
    if (setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt)) != 0) {
        perror("setsockopt(SO_REUSEADDR)");
        close(lfd);
        return -1;
    }

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(port);

    if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        perror("bind");
        close(lfd);
        return -1;
    }

    if (listen(lfd, 8) != 0) {
        perror("listen");
        close(lfd);
        return -1;
    }
    return lfd;
}

static int daemonize_after_listen(void)
{
    pid_t pid = fork();
    if (pid < 0) {
        perror("fork");
        return -1;
    }
    if (pid > 0) {
        _exit(0);
    }

    if (setsid() < 0) {
        return -1;
    }

    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        (void)dup2(devnull, STDIN_FILENO);
        (void)dup2(devnull, STDOUT_FILENO);
        (void)dup2(devnull, STDERR_FILENO);
        if (devnull > STDERR_FILENO) {
            close(devnull);
        }
    }
    return 0;
}

int main(int argc, char **argv)
{
    uint16_t port = (uint16_t)QGUARDD_DEFAULT_PORT;
    const char *disk_dev = "/dev/hd0";
    const char *slot_release = "/system/etc/slot-release";
    const char *pubkey_path = "/system/etc/qguard_pub.pem";
    int slot_override = -1;
    int background = 0;

    int opt;
    while ((opt = getopt(argc, argv, "bp:d:r:k:s:")) != -1) {
        switch (opt) {
        case 'b':
            background = 1;
            break;
        case 'p': {
            long p = strtol(optarg, NULL, 10);
            if (p <= 0 || p > 65535) {
                fprintf(stderr, "[qguardd] Invalid port: %s\n", optarg);
                return 1;
            }
            port = (uint16_t)p;
            break;
        }
        case 'd':
            disk_dev = optarg;
            break;
        case 'r':
            slot_release = optarg;
            break;
        case 'k':
            pubkey_path = optarg;
            break;
        case 's':
            slot_override = parse_slot_arg(optarg);
            if (slot_override < 0) {
                fprintf(stderr, "[qguardd] Invalid slot: %s (expected A or B)\n", optarg);
                return 1;
            }
            break;
        default:
            fprintf(stderr,
                    "Usage: %s [-b] [-s A|B] [-p port] [-d disk_dev] [-r slot_release] [-k pubkey.pem]\n",
                    argv[0]);
            return 1;
        }
    }

    uint8_t running_slot = QGUARD_SLOT_A;
    if (slot_override >= 0) {
        running_slot = (uint8_t)slot_override;
    } else if (detect_running_slot(disk_dev, &running_slot) != 0) {
        fprintf(stderr, "[qguardd] Failed to determine booted slot from %s: %s\n",
                disk_dev, strerror(errno));
        return 1;
    }

    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, handle_term);
    signal(SIGINT, handle_term);

    int lfd = open_listen_socket(port);
    if (lfd < 0) {
        return 1;
    }

    printf("[qguardd] Listening on 0.0.0.0:%u (slot=%c, disk=%s, pubkey=%s)\n",
           (unsigned)port, qguard_slot_char(running_slot), disk_dev, pubkey_path);
    fflush(stdout);

    /* Fork BEFORE attaching /dev/ota nodes and spawning threads */
    if (background && daemonize_after_listen() != 0) {
        close(lfd);
        return 1;
    }

    qguard_ota_ctx_t ota_ctx;
    if (qguard_ota_ctx_init(&ota_ctx, running_slot, disk_dev, slot_release, pubkey_path) != 0) {
        close(lfd);
        return 1;
    }

    qguard_resmgr_t *rm = NULL;
    if (qguard_resmgr_start(&ota_ctx, &rm) != 0) {
        qguard_ota_ctx_destroy(&ota_ctx);
        close(lfd);
        return 1;
    }

    while (!g_stop) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (atomic_load(&g_active_workers) >= QGUARDD_MAX_WORKERS) {
            static const char busy[] = "{\"error\":\"too_many_connections\"}\n";
            send_http_json(cfd, 503, "Service Unavailable", busy, sizeof(busy) - 1u);
            close(cfd);
            continue;
        }
        http_worker_arg_t *w = (http_worker_arg_t *)malloc(sizeof(*w));
        if (!w) {
            close(cfd);
            continue;
        }
        w->cfd = cfd;
        w->ota_ctx = &ota_ctx;
        atomic_fetch_add(&g_active_workers, 1);

        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        pthread_t tid;
        if (pthread_create(&tid, &attr, http_worker_main, w) != 0) {
            atomic_fetch_sub(&g_active_workers, 1);
            free(w);
            close(cfd);
        }
        pthread_attr_destroy(&attr);
    }

    qguard_resmgr_stop(rm);
    qguard_ota_ctx_destroy(&ota_ctx);
    close(lfd);
    return 0;
}
