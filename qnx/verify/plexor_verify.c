/*
 * plexor_verify.c - One-shot deterministic boot verifier for Plexor (QNX 8.0)
 *
 * Replaces a resident background healthcheck daemon with a bounded, fail-closed
 * RTOS-native boot verification gate invoked once by slot-init.sh:
 *   1. /system mount isolation + release metadata & Ed25519 trust anchor check
 *   2. /data mount isolation + read/write/fsync/unlink probe
 *   3. io-sock network interface up + non-loopback/non-APIPA IPv4 lease check
 *   4. Native QNX /dev/ota/status resource manager IPC & slot identity check
 *   5. Local HTTP OTA endpoint (127.0.0.1:<port> GET /health) reachability check
 *   6. Sorted, per-hook timeout-bounded executable hooks in checks.d/
 *
 * Only if 100% of checks pass does plexor-verify write "commit" to /dev/ota/ctl
 * (which persists PLEXOR_META and disarms the hardware WDT) and exit 0, leaving
 * zero extra resident processes or periodic wakeups on the RTOS. On any check
 * failure or hook timeout, it exits non-zero without committing so the armed
 * hardware watchdog forces automatic UEFI rollback.
 */

#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <limits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <openssl/pem.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_CHECKS_DIR     "/system/etc/plexor/checks.d"
#define DEFAULT_IFACE          "vtnet0"
#define DEFAULT_HTTP_PORT      8080u
#define DEFAULT_HOOK_TIMEOUT   3
#define MAX_HOOK_TIMEOUT       30
#define MAX_HOOKS              64
#define OTA_STATUS_PATH        "/dev/ota/status"
#define OTA_CTL_PATH           "/dev/ota/ctl"
#define STATUS_BUF_CAP         4096u
#define HTTP_IO_TIMEOUT_SEC    2

static int read_entire_file(const char *path, char *buf, size_t cap, size_t *out_len)
{
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;

    size_t total = 0;
    while (total + 1u < cap) {
        ssize_t n = read(fd, buf + total, cap - 1u - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            int saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    close(fd);
    buf[total] = '\0';
    if (out_len) *out_len = total;
    return 0;
}

static int write_ota_ctl(const char *cmd)
{
    int fd = open(OTA_CTL_PATH, O_WRONLY);
    if (fd < 0) return -1;

    size_t len = strlen(cmd);
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, cmd + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            int saved = errno;
            close(fd);
            errno = saved;
            return -1;
        }
        off += (size_t)n;
    }
    if (close(fd) != 0) return -1;
    return 0;
}

static int find_bounded_substr(const char *start, const char *end, const char *needle)
{
    if (!start || !end || !needle || end < start) return 0;
    size_t nlen = strlen(needle);
    size_t span = (size_t)(end - start);
    if (nlen == 0 || nlen > span) return 0;

    for (size_t i = 0; i <= span - nlen; i++) {
        if (memcmp(start + i, needle, nlen) == 0) {
            return 1;
        }
    }
    return 0;
}

/* Extract a JSON string value for `key` within [start, end) without allocating */
static int extract_json_str_bounded(
    const char *start,
    const char *end,
    const char *key_pattern,
    char *out,
    size_t out_cap)
{
    if (!start || !end || !key_pattern || !out || out_cap < 2u || end < start) return -1;
    size_t klen = strlen(key_pattern);
    size_t span = (size_t)(end - start);
    if (klen == 0 || klen >= span) return -1;

    for (size_t i = 0; i <= span - klen; i++) {
        if (memcmp(start + i, key_pattern, klen) == 0) {
            const char *v = start + i + klen;
            const char *q = v;
            while (q < end && *q != '"') {
                q++;
            }
            if (q >= end) return -1;
            size_t vlen = (size_t)(q - v);
            if (vlen >= out_cap) vlen = out_cap - 1u;
            memcpy(out, v, vlen);
            out[vlen] = '\0';
            return 0;
        }
    }
    return -1;
}

static int check_system_mount(void)
{
    struct stat st_root;
    struct stat st_sys;
    if (stat("/", &st_root) != 0 || stat("/system", &st_sys) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK system_mount: FAIL (stat failed: %s)\n", strerror(errno));
        return -1;
    }
    if (!S_ISDIR(st_sys.st_mode) || st_sys.st_dev == st_root.st_dev) {
        fprintf(stderr, "[plexor-verify] CHECK system_mount: FAIL (/system is not a mounted filesystem)\n");
        return -1;
    }

    char rel[512];
    if (read_entire_file("/system/etc/slot-release", rel, sizeof(rel), NULL) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK system_mount: FAIL (cannot read /system/etc/slot-release: %s)\n",
                strerror(errno));
        return -1;
    }
    if (!strstr(rel, "VERSION=") || !strstr(rel, "BUILD=")) {
        fprintf(stderr, "[plexor-verify] CHECK system_mount: FAIL (malformed /system/etc/slot-release)\n");
        return -1;
    }

    FILE *fp = fopen("/system/etc/plexor_pub.pem", "r");
    EVP_PKEY *key = fp ? PEM_read_PUBKEY(fp, NULL, NULL, NULL) : NULL;
    if (fp) fclose(fp);
    int valid_key = key && EVP_PKEY_get_base_id(key) == EVP_PKEY_ED25519;
    EVP_PKEY_free(key);
    if (!valid_key) {
        fprintf(stderr, "[plexor-verify] CHECK system_mount: FAIL (missing/invalid /system/etc/plexor_pub.pem)\n");
        return -1;
    }

    printf("[plexor-verify] CHECK system_mount: PASS (/system mounted, release & Ed25519 pubkey intact)\n");
    return 0;
}

static int check_data_rw(void)
{
    struct stat st_root;
    struct stat st_sys;
    struct stat st_data;
    if (stat("/", &st_root) != 0 || stat("/system", &st_sys) != 0 || stat("/data", &st_data) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK data_rw: FAIL (stat failed: %s)\n", strerror(errno));
        return -1;
    }
    if (!S_ISDIR(st_data.st_mode) || st_data.st_dev == st_root.st_dev || st_data.st_dev == st_sys.st_dev) {
        fprintf(stderr, "[plexor-verify] CHECK data_rw: FAIL (/data is not a mounted filesystem)\n");
        return -1;
    }

    char probe_path[128];
    snprintf(probe_path, sizeof(probe_path), "/data/var/tmp/.plexor-verify.%ld", (long)getpid());
    (void)unlink(probe_path);

    static const char probe_token[] = "plexor-verify-rw-ok\n";
    const size_t token_len = sizeof(probe_token) - 1u;

    int fd = open(probe_path, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) {
        fprintf(stderr, "[plexor-verify] CHECK data_rw: FAIL (create %s: %s)\n", probe_path, strerror(errno));
        return -1;
    }
    ssize_t wr = write(fd, probe_token, token_len);
    int fs_rc = (wr == (ssize_t)token_len) ? fsync(fd) : -1;
    int saved = errno;
    close(fd);
    if (wr != (ssize_t)token_len || fs_rc != 0) {
        (void)unlink(probe_path);
        fprintf(stderr, "[plexor-verify] CHECK data_rw: FAIL (write/fsync failed: %s)\n", strerror(saved));
        return -1;
    }

    char verify_buf[64];
    size_t rd_len = 0;
    int rd_rc = read_entire_file(probe_path, verify_buf, sizeof(verify_buf), &rd_len);
    int ul_rc = unlink(probe_path);
    if (rd_rc != 0 || rd_len != token_len || memcmp(verify_buf, probe_token, token_len) != 0 || ul_rc != 0) {
        fprintf(stderr, "[plexor-verify] CHECK data_rw: FAIL (readback/unlink mismatch)\n");
        return -1;
    }

    printf("[plexor-verify] CHECK data_rw: PASS (/data mounted rw, fsync & readback ok)\n");
    return 0;
}

static int check_network_iface(const char *ifname)
{
    struct ifaddrs *ifap = NULL;
    if (getifaddrs(&ifap) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK net_iface: FAIL (getifaddrs: %s)\n", strerror(errno));
        return -1;
    }

    int found = 0;
    char ip_str[INET_ADDRSTRLEN] = {0};

    for (struct ifaddrs *ifa = ifap; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_name || strcmp(ifa->ifa_name, ifname) != 0) continue;
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) continue;
        if ((ifa->ifa_flags & (IFF_UP | IFF_RUNNING)) != (IFF_UP | IFF_RUNNING)) continue;

        const struct sockaddr_in *sin = (const struct sockaddr_in *)ifa->ifa_addr;
        uint32_t ip_host = ntohl(sin->sin_addr.s_addr);
        uint8_t b0 = (uint8_t)((ip_host >> 24) & 0xFFu);
        uint8_t b1 = (uint8_t)((ip_host >> 16) & 0xFFu);

        /* Reject unspecified (0.x), loopback (127.x), and link-local APIPA (169.254.x) */
        if (b0 == 0u || b0 == 127u || (b0 == 169u && b1 == 254u)) continue;

        if (inet_ntop(AF_INET, &sin->sin_addr, ip_str, sizeof(ip_str)) != NULL) {
            found = 1;
            break;
        }
    }
    freeifaddrs(ifap);

    if (!found) {
        fprintf(stderr, "[plexor-verify] CHECK net_iface: FAIL (%s has no active non-loopback IPv4 lease)\n",
                ifname);
        return -1;
    }

    printf("[plexor-verify] CHECK net_iface: PASS (%s UP+RUNNING ipv4=%s)\n", ifname, ip_str);
    return 0;
}

typedef struct {
    char running_slot[8];
    char active_slot[8];
    char state[24];
    int  wdt_available;
    int  wdt_enabled;
    int  wdt_reboot_enabled;
} ota_status_summary_t;

static int parse_ota_status(ota_status_summary_t *out)
{
    char buf[STATUS_BUF_CAP];
    size_t len = 0;
    if (read_entire_file(OTA_STATUS_PATH, buf, sizeof(buf), &len) != 0 || len == 0) {
        return -1;
    }

    memset(out, 0, sizeof(*out));
    const char *end = buf + len;

    const char *meta_pos = strstr(buf, "\"meta\":{");
    const char *copies_pos = meta_pos ? strstr(meta_pos, "\"copies\":[") : NULL;
    const char *wdt_pos = strstr(buf, "\"watchdog\":{");
    if (!meta_pos || !copies_pos || !wdt_pos) {
        return -1;
    }

    if (extract_json_str_bounded(buf, meta_pos, "\"running_slot\":\"",
                                 out->running_slot, sizeof(out->running_slot)) != 0) {
        return -1;
    }
    /* Restrict meta field search strictly before "copies":[ so stale copy fields cannot alias */
    if (extract_json_str_bounded(meta_pos, copies_pos, "\"active_slot\":\"",
                                 out->active_slot, sizeof(out->active_slot)) != 0 ||
        extract_json_str_bounded(meta_pos, copies_pos, "\"state\":\"",
                                 out->state, sizeof(out->state)) != 0) {
        return -1;
    }

    out->wdt_available = find_bounded_substr(wdt_pos, end, "\"available\":true");
    out->wdt_reboot_enabled = find_bounded_substr(wdt_pos, end, "\"reboot_enabled\":true");
    out->wdt_enabled   = find_bounded_substr(wdt_pos, end, "\"enabled\":true");
    return 0;
}

static int check_ota_resmgr(char expected_slot, ota_status_summary_t *out_summary)
{
    if (parse_ota_status(out_summary) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK ota_resmgr: FAIL (cannot read/parse %s)\n", OTA_STATUS_PATH);
        return -1;
    }
    if (out_summary->running_slot[0] != expected_slot || out_summary->running_slot[1] != '\0') {
        fprintf(stderr, "[plexor-verify] CHECK ota_resmgr: FAIL (running_slot='%s' != expected '%c')\n",
                out_summary->running_slot, expected_slot);
        return -1;
    }
    if (!out_summary->wdt_available) {
        fprintf(stderr, "[plexor-verify] CHECK ota_resmgr: FAIL (hardware watchdog unavailable)\n");
        return -1;
    }

    if (strcmp(out_summary->state, "TRIAL") == 0 &&
        (!out_summary->wdt_enabled || !out_summary->wdt_reboot_enabled)) {
        fprintf(stderr, "[plexor-verify] CHECK ota_resmgr: FAIL (trial lacks watchdog reset protection)\n");
        return -1;
    }

    printf("[plexor-verify] CHECK ota_resmgr: PASS (/dev/ota/status slot=%s state=%s wdt_armed=%s)\n",
           out_summary->running_slot, out_summary->state,
           out_summary->wdt_enabled ? "yes" : "no");
    return 0;
}

static int check_ota_http(uint16_t port)
{
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        fprintf(stderr, "[plexor-verify] CHECK ota_http: FAIL (socket: %s)\n", strerror(errno));
        return -1;
    }

    struct timeval tv;
    tv.tv_sec = HTTP_IO_TIMEOUT_SEC;
    tv.tv_usec = 0;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        fprintf(stderr, "[plexor-verify] CHECK ota_http: FAIL (connect 127.0.0.1:%u: %s)\n",
                (unsigned)port, strerror(errno));
        close(fd);
        return -1;
    }

    static const char req[] =
        "GET /health HTTP/1.1\r\n"
        "Host: 127.0.0.1\r\n"
        "Connection: close\r\n\r\n";
    size_t req_len = sizeof(req) - 1u;
    size_t sent = 0;
    while (sent < req_len) {
        ssize_t n = send(fd, req + sent, req_len - sent, 0);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            fprintf(stderr, "[plexor-verify] CHECK ota_http: FAIL (send failed: %s)\n", strerror(errno));
            close(fd);
            return -1;
        }
        sent += (size_t)n;
    }

    char resp[512];
    size_t rlen = 0;
    while (rlen + 1u < sizeof(resp)) {
        ssize_t n = recv(fd, resp + rlen, sizeof(resp) - 1u - rlen, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        rlen += (size_t)n;
    }
    close(fd);
    resp[rlen] = '\0';

    if (strncmp(resp, "HTTP/1.1 200", 12) != 0 || !strstr(resp, "{\"ok\":true}")) {
        fprintf(stderr, "[plexor-verify] CHECK ota_http: FAIL (unexpected response from 127.0.0.1:%u)\n",
                (unsigned)port);
        return -1;
    }

    printf("[plexor-verify] CHECK ota_http: PASS (127.0.0.1:%u GET /health -> 200 ok)\n", (unsigned)port);
    return 0;
}

static int cmp_strptr(const void *a, const void *b)
{
    const char *sa = *(const char *const *)a;
    const char *sb = *(const char *const *)b;
    return strcmp(sa, sb);
}

static uint64_t monotonic_ms(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)(ts.tv_nsec / 1000000l);
}

static int run_single_hook(const char *full_path, const char *name, char expected_slot, int timeout_sec)
{
    pid_t pid = fork();
    if (pid < 0) {
        fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (fork: %s)\n", name, strerror(errno));
        return -1;
    }
    if (pid == 0) {
        /* Place hook in its own process group so timeout kills any child processes too */
        (void)setpgid(0, 0);
        char slot_arg[2] = { expected_slot, '\0' };
        char *argv[3] = { (char *)full_path, slot_arg, NULL };
        execv(full_path, argv);
        _exit(127);
    }

    /* Best-effort sync of child process group in parent to avoid race before kill(-pid, ...) */
    (void)setpgid(pid, pid);

    uint64_t deadline = monotonic_ms() + (uint64_t)timeout_sec * 1000ull;
    int status = 0;

    for (;;) {
        pid_t w = waitpid(pid, &status, WNOHANG);
        if (w == pid) {
            if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
                printf("[plexor-verify] CHECK hook:%s: PASS\n", name);
                return 0;
            }
            if (WIFEXITED(status)) {
                fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (exit=%d)\n",
                        name, WEXITSTATUS(status));
            } else if (WIFSIGNALED(status)) {
                fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (signal=%d)\n",
                        name, WTERMSIG(status));
            } else {
                fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (abnormal wait status)\n", name);
            }
            return -1;
        }
        if (w < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (waitpid: %s)\n", name, strerror(errno));
            return -1;
        }

        if (monotonic_ms() >= deadline) {
            (void)kill(-pid, SIGKILL);
            (void)kill(pid, SIGKILL);
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
            }
            fprintf(stderr, "[plexor-verify] CHECK hook:%s: FAIL (timeout >%ds)\n", name, timeout_sec);
            return -1;
        }

        struct timespec nap = { .tv_sec = 0, .tv_nsec = 25 * 1000 * 1000 };
        (void)nanosleep(&nap, NULL);
    }
}

static int run_checks_dir(const char *dir_path, char expected_slot, int timeout_sec)
{
    DIR *dp = opendir(dir_path);
    if (!dp) {
        if (errno == ENOENT) {
            printf("[plexor-verify] CHECK hooks: PASS (no %s directory)\n", dir_path);
            return 0;
        }
        fprintf(stderr, "[plexor-verify] CHECK hooks: FAIL (opendir %s: %s)\n", dir_path, strerror(errno));
        return -1;
    }

    char *names[MAX_HOOKS];
    size_t count = 0;

    struct dirent *ent = NULL;
    while ((ent = readdir(dp)) != NULL) {
        if (ent->d_name[0] == '.') continue;

        char full[PATH_MAX];
        int n = snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
        if (n < 0 || (size_t)n >= sizeof(full)) {
            fprintf(stderr, "[plexor-verify] CHECK hooks: FAIL (path too long: %s)\n", ent->d_name);
            goto fail;
        }

        struct stat st;
        if (stat(full, &st) != 0) continue;
        if (!S_ISREG(st.st_mode) || (st.st_mode & 0111) == 0) continue;

        if (count >= MAX_HOOKS) {
            fprintf(stderr, "[plexor-verify] CHECK hooks: FAIL (exceeded max %d hooks)\n", MAX_HOOKS);
            goto fail;
        }
        names[count] = strdup(ent->d_name);
        if (!names[count]) {
            fprintf(stderr, "[plexor-verify] CHECK hooks: FAIL (out of memory)\n");
            goto fail;
        }
        count++;
    }
    closedir(dp);
    dp = NULL;

    if (count == 0) {
        printf("[plexor-verify] CHECK hooks: PASS (0 executable hooks in %s)\n", dir_path);
        return 0;
    }

    qsort(names, count, sizeof(names[0]), cmp_strptr);

    int rc = 0;
    for (size_t i = 0; i < count; i++) {
        /* Pet hardware WDT strictly on forward progress between bounded hooks */
        (void)write_ota_ctl("pet\n");

        char full[PATH_MAX];
        snprintf(full, sizeof(full), "%s/%s", dir_path, names[i]);
        if (run_single_hook(full, names[i], expected_slot, timeout_sec) != 0) {
            rc = -1;
            break;
        }
    }

    for (size_t i = 0; i < count; i++) {
        free(names[i]);
    }
    return rc;

fail:
    if (dp) closedir(dp);
    for (size_t i = 0; i < count; i++) {
        free(names[i]);
    }
    return -1;
}

static void usage(const char *prog)
{
    fprintf(stderr,
            "Usage: %s -s <A|B> [-c <checks_dir>] [-i <iface>] [-p <http_port>] [-t <hook_timeout_sec>] [-n]\n",
            prog);
}

int main(int argc, char **argv)
{
    char expected_slot = '\0';
    const char *checks_dir = DEFAULT_CHECKS_DIR;
    const char *iface = DEFAULT_IFACE;
    uint16_t http_port = DEFAULT_HTTP_PORT;
    int hook_timeout = DEFAULT_HOOK_TIMEOUT;
    int dry_run = 0;

    int opt = 0;
    while ((opt = getopt(argc, argv, "s:c:i:p:t:nh")) != -1) {
        switch (opt) {
        case 's':
            if (optarg[0] == 'A' || optarg[0] == 'a') expected_slot = 'A';
            else if (optarg[0] == 'B' || optarg[0] == 'b') expected_slot = 'B';
            else {
                usage(argv[0]);
                return 1;
            }
            break;
        case 'c':
            checks_dir = optarg;
            break;
        case 'i':
            iface = optarg;
            break;
        case 'p': {
            long p = strtol(optarg, NULL, 10);
            if (p < 1 || p > 65535) {
                usage(argv[0]);
                return 1;
            }
            http_port = (uint16_t)p;
            break;
        }
        case 't': {
            long t = strtol(optarg, NULL, 10);
            if (t < 1 || t > MAX_HOOK_TIMEOUT) {
                usage(argv[0]);
                return 1;
            }
            hook_timeout = (int)t;
            break;
        }
        case 'n':
            dry_run = 1;
            break;
        case 'h':
        default:
            usage(argv[0]);
            return (opt == 'h') ? 0 : 1;
        }
    }

    if (expected_slot == '\0') {
        usage(argv[0]);
        return 1;
    }

    printf("[plexor-verify] Starting one-shot boot verification for Slot %c\n", expected_slot);

    ota_status_summary_t pre;
    if (check_system_mount() != 0 ||
        check_data_rw() != 0 ||
        check_network_iface(iface) != 0 ||
        check_ota_resmgr(expected_slot, &pre) != 0 ||
        check_ota_http(http_port) != 0 ||
        run_checks_dir(checks_dir, expected_slot, hook_timeout) != 0) {
        fprintf(stderr,
                "[plexor-verify] VERIFICATION FAILED -> Slot %c NOT committed (WDT remains armed for rollback)\n",
                expected_slot);
        return 1;
    }

    if (dry_run) {
        printf("[plexor-verify] ALL CHECKS PASSED (dry-run; Slot %c not modified)\n", expected_slot);
        return 0;
    }

    if (write_ota_ctl("commit\n") != 0) {
        fprintf(stderr, "[plexor-verify] Commit via %s failed: %s (WDT remains armed)\n",
                OTA_CTL_PATH, strerror(errno));
        return 1;
    }

    ota_status_summary_t post = {0};
    if (parse_ota_status(&post) != 0 ||
        post.active_slot[0] != expected_slot ||
        strcmp(post.state, "CONFIRMED") != 0 ||
        !post.wdt_available || post.wdt_enabled) {
        fprintf(stderr, "[plexor-verify] Post-commit state validation failed (active=%s state=%s wdt=%d)\n",
                post.active_slot, post.state, post.wdt_enabled);
        return 1;
    }

    if (strcmp(pre.state, "TRIAL") == 0) {
        printf("[plexor-verify] ALL CHECKS PASSED -> COMMITTED Slot %c (WDT disarmed; exiting cleanly)\n",
               expected_slot);
    } else {
        printf("[plexor-verify] ALL CHECKS PASSED -> Slot %c CONFIRMED (WDT disarmed; exiting cleanly)\n",
               expected_slot);
    }
    return 0;
}
