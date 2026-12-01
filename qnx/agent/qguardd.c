/*
 * qguardd.c - QGuard Target OTA & Telemetry Daemon (QNX 8.0)
 *
 * Exposes a bounded HTTP/1.1 TCP endpoint on :8080 (configurable via -p)
 * backed by QNX io-sock:
 *   GET /status  - Live JSON snapshot (slot, ping-pong QGUARD_META, hardware WDT)
 *   GET /health  - Lightweight liveness probe
 *
 * Daemonization (-b) binds and listens BEFORE forking so boot scripts receive
 * an immediate failure on bind error and zero readiness race once -b returns.
 */

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "qguard_status.h"

#define QGUARDD_DEFAULT_PORT   8080u
#define QGUARDD_MAX_REQ_HDR    4096u
#define QGUARDD_MAX_BODY_BUF   4096u
#define QGUARDD_IO_TIMEOUT_SEC 5

static volatile sig_atomic_t g_stop = 0;

static void handle_term(int sig)
{
    (void)sig;
    g_stop = 1;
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

static void handle_client(int cfd, const char *disk_dev, const char *slot_release_path)
{
    struct timeval tv = { .tv_sec = QGUARDD_IO_TIMEOUT_SEC, .tv_usec = 0 };
    (void)setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    char req[QGUARDD_MAX_REQ_HDR];
    size_t total = 0;
    int header_complete = 0;

    while (total < sizeof(req) - 1u) {
        ssize_t n = recv(cfd, req + total, sizeof(req) - 1u - total, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return;
        }
        if (n == 0) break;
        total += (size_t)n;
        req[total] = '\0';
        if (strstr(req, "\r\n\r\n") != NULL) {
            header_complete = 1;
            break;
        }
    }

    if (!header_complete) {
        static const char bad[] = "{\"error\":\"incomplete_or_oversized_request\"}\n";
        send_http_json(cfd, 400, "Bad Request", bad, sizeof(bad) - 1u);
        return;
    }

    char method[16];
    char path[128];
    if (sscanf(req, "%15s %127s", method, path) != 2) {
        static const char bad[] = "{\"error\":\"malformed_request_line\"}\n";
        send_http_json(cfd, 400, "Bad Request", bad, sizeof(bad) - 1u);
        return;
    }

    if (strcmp(method, "GET") != 0) {
        static const char deny[] = "{\"error\":\"method_not_allowed\"}\n";
        send_http_json(cfd, 405, "Method Not Allowed", deny, sizeof(deny) - 1u);
        return;
    }

    if (strcmp(path, "/health") == 0) {
        static const char ok[] = "{\"ok\":true}\n";
        send_http_json(cfd, 200, "OK", ok, sizeof(ok) - 1u);
        return;
    }

    if (strcmp(path, "/status") == 0) {
        char body[QGUARDD_MAX_BODY_BUF];
        int blen = qguard_status_format_json(body, sizeof(body), disk_dev, slot_release_path);
        if (blen < 0) {
            static const char err[] = "{\"error\":\"status_read_failed\"}\n";
            send_http_json(cfd, 500, "Internal Server Error", err, sizeof(err) - 1u);
            return;
        }
        send_http_json(cfd, 200, "OK", body, (size_t)blen);
        return;
    }

    static const char nf[] = "{\"error\":\"not_found\"}\n";
    send_http_json(cfd, 404, "Not Found", nf, sizeof(nf) - 1u);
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
    int background = 0;

    int opt;
    while ((opt = getopt(argc, argv, "bp:d:r:")) != -1) {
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
        default:
            fprintf(stderr, "Usage: %s [-b] [-p port] [-d disk_dev] [-r slot_release]\n", argv[0]);
            return 1;
        }
    }

    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, handle_term);
    signal(SIGINT, handle_term);

    int lfd = open_listen_socket(port);
    if (lfd < 0) {
        return 1;
    }

    printf("[qguardd] Listening on 0.0.0.0:%u (disk=%s)\n", (unsigned)port, disk_dev);
    fflush(stdout);

    if (background && daemonize_after_listen() != 0) {
        close(lfd);
        return 1;
    }

    while (!g_stop) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }
        handle_client(cfd, disk_dev, slot_release);
        close(cfd);
    }

    close(lfd);
    return 0;
}
