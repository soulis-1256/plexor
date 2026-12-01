/*
 * qguard_bundle_tool.c - Host CLI for QGuard Signed Update Bundles (.qgb)
 *
 * Commands:
 *   qguard-bundle keygen <priv.pem> <pub.pem>
 *   qguard-bundle sign --priv <priv.pem> --version <ver> --epoch <N>
 *                      [--tries <T>] [--wdt <sec>] --ifs <ifs.efi>
 *                      [--root <root.img>] --out <bundle.qgb>
 *   qguard-bundle verify --pub <pub.pem> <bundle.qgb>
 *   qguard-bundle inspect <bundle.qgb>
 */

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>

#include "qguard_bundle.h"

static void format_hex(const uint8_t *in, size_t len, char *out)
{
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2]     = hex[in[i] >> 4];
        out[i * 2 + 1] = hex[in[i] & 0x0Fu];
    }
    out[len * 2] = '\0';
}

static int write_full(int fd, const void *buf, size_t len)
{
    const uint8_t *p = (const uint8_t *)buf;
    size_t done = 0;
    while (done < len) {
        ssize_t n = write(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            errno = EIO;
            return -1;
        }
        done += (size_t)n;
    }
    return 0;
}

static int read_full(int fd, void *buf, size_t len)
{
    uint8_t *p = (uint8_t *)buf;
    size_t done = 0;
    while (done < len) {
        ssize_t n = read(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) {
            errno = EIO;
            return -1;
        }
        done += (size_t)n;
    }
    return 0;
}

static int copy_file_to_fd(const char *src_path, int dst_fd, uint32_t expected_len)
{
    int sfd = open(src_path, O_RDONLY);
    if (sfd < 0) return -1;

    uint8_t buf[65536];
    uint32_t remaining = expected_len;
    while (remaining > 0) {
        size_t chunk = (remaining < sizeof(buf)) ? remaining : sizeof(buf);
        if (read_full(sfd, buf, chunk) != 0) {
            int saved = errno;
            close(sfd);
            errno = saved;
            return -1;
        }
        if (write_full(dst_fd, buf, chunk) != 0) {
            int saved = errno;
            close(sfd);
            errno = saved;
            return -1;
        }
        remaining -= (uint32_t)chunk;
    }
    close(sfd);
    return 0;
}

static int hash_stream_bytes(int fd, uint32_t len, uint8_t out_hash[32])
{
    EVP_MD_CTX *mctx = EVP_MD_CTX_new();
    if (!mctx) {
        errno = ENOMEM;
        return -1;
    }
    if (EVP_DigestInit_ex(mctx, EVP_sha256(), NULL) != 1) {
        EVP_MD_CTX_free(mctx);
        errno = EIO;
        return -1;
    }

    uint8_t buf[65536];
    uint32_t remaining = len;
    while (remaining > 0) {
        size_t chunk = (remaining < sizeof(buf)) ? remaining : sizeof(buf);
        if (read_full(fd, buf, chunk) != 0) {
            int saved = errno;
            EVP_MD_CTX_free(mctx);
            errno = saved;
            return -1;
        }
        if (EVP_DigestUpdate(mctx, buf, chunk) != 1) {
            EVP_MD_CTX_free(mctx);
            errno = EIO;
            return -1;
        }
        remaining -= (uint32_t)chunk;
    }

    unsigned int md_len = 0;
    int ok = (EVP_DigestFinal_ex(mctx, out_hash, &md_len) == 1 && md_len == 32u);
    EVP_MD_CTX_free(mctx);
    if (!ok) {
        errno = EIO;
        return -1;
    }
    return 0;
}

static void print_header(const qguard_bundle_hdr_t *h)
{
    char ifs_hex[65], root_hex[65];
    format_hex(h->ifs_sha256, 32, ifs_hex);
    format_hex(h->root_sha256, 32, root_hex);
    printf("QGuard Bundle (.qgb v%u)\n", (unsigned)h->format_version);
    printf("  version    : %s\n", h->version_str);
    printf("  epoch      : %u\n", (unsigned)h->epoch);
    printf("  tries      : %u\n", (unsigned)h->tries);
    printf("  wdt_sec    : %u\n", (unsigned)h->wdt_timeout_sec);
    printf("  ifs_size   : %u bytes\n", (unsigned)h->ifs_size);
    printf("  ifs_sha256 : %s\n", ifs_hex);
    printf("  root_size  : %u bytes\n", (unsigned)h->root_size);
    printf("  root_sha256: %s\n", root_hex);
}

static int cmd_keygen(int argc, char **argv)
{
    if (argc != 4) {
        fprintf(stderr, "Usage: %s keygen <priv.pem> <pub.pem>\n", argv[0]);
        return 1;
    }
    if (qguard_bundle_keygen(argv[2], argv[3]) != 0) {
        fprintf(stderr, "keygen failed: %s\n", strerror(errno));
        return 1;
    }
    printf("Generated Ed25519 keypair: priv=%s pub=%s\n", argv[2], argv[3]);
    return 0;
}

static int cmd_sign(int argc, char **argv)
{
    const char *priv_path = NULL;
    const char *version = NULL;
    const char *ifs_path = NULL;
    const char *root_path = NULL;
    const char *out_path = NULL;
    uint32_t epoch = 0;
    uint32_t wdt_sec = 0;
    uint8_t tries = QGUARD_DEFAULT_TRIES;

    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--priv") == 0 && i + 1 < argc) {
            priv_path = argv[++i];
        } else if (strcmp(argv[i], "--version") == 0 && i + 1 < argc) {
            version = argv[++i];
        } else if (strcmp(argv[i], "--epoch") == 0 && i + 1 < argc) {
            epoch = (uint32_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--tries") == 0 && i + 1 < argc) {
            tries = (uint8_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--wdt") == 0 && i + 1 < argc) {
            wdt_sec = (uint32_t)strtoul(argv[++i], NULL, 10);
        } else if (strcmp(argv[i], "--ifs") == 0 && i + 1 < argc) {
            ifs_path = argv[++i];
        } else if (strcmp(argv[i], "--root") == 0 && i + 1 < argc) {
            root_path = argv[++i];
        } else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            out_path = argv[++i];
        } else {
            fprintf(stderr, "Unknown or incomplete argument: %s\n", argv[i]);
            return 1;
        }
    }

    if (!priv_path || !version || !ifs_path || !out_path || epoch == 0) {
        fprintf(stderr,
                "Usage: %s sign --priv <priv.pem> --version <ver> --epoch <N> "
                "[--tries <T>] [--wdt <sec>] --ifs <ifs.efi> [--root <root.img>] --out <bundle.qgb>\n",
                argv[0]);
        return 1;
    }
    if (strlen(version) >= QGUARD_BUNDLE_VERSION_MAX) {
        fprintf(stderr, "version string exceeds %u-byte limit\n", QGUARD_BUNDLE_VERSION_MAX - 1u);
        return 1;
    }

    qguard_bundle_hdr_t hdr;
    memset(&hdr, 0, sizeof(hdr));
    hdr.magic = QGUARD_BUNDLE_MAGIC;
    hdr.format_version = QGUARD_BUNDLE_FORMAT_VERSION;
    hdr.epoch = epoch;
    hdr.wdt_timeout_sec = wdt_sec;
    hdr.tries = tries;
    memcpy(hdr.version_str, version, strlen(version));

    uint32_t ifs_sz = 0;
    if (qguard_bundle_sha256_file(ifs_path, hdr.ifs_sha256, &ifs_sz) != 0) {
        fprintf(stderr, "Failed to hash IFS %s: %s\n", ifs_path, strerror(errno));
        return 1;
    }
    hdr.ifs_size = ifs_sz;

    if (root_path) {
        uint32_t root_sz = 0;
        if (qguard_bundle_sha256_file(root_path, hdr.root_sha256, &root_sz) != 0) {
            fprintf(stderr, "Failed to hash ROOT %s: %s\n", root_path, strerror(errno));
            return 1;
        }
        hdr.root_size = root_sz;
    }

    if (!qguard_bundle_hdr_validate_basic(&hdr)) {
        fprintf(stderr, "Invalid bundle header parameters (check sizes, epoch, wdt)\n");
        return 1;
    }

    if (qguard_bundle_sign_hdr(&hdr, priv_path) != 0) {
        fprintf(stderr, "Ed25519 signing failed (%s): %s\n", priv_path, strerror(errno));
        return 1;
    }

    int ofd = open(out_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (ofd < 0) {
        fprintf(stderr, "Failed to open %s: %s\n", out_path, strerror(errno));
        return 1;
    }

    int rc = write_full(ofd, &hdr, sizeof(hdr));
    if (rc == 0) {
        rc = copy_file_to_fd(ifs_path, ofd, hdr.ifs_size);
    }
    if (rc == 0 && root_path && hdr.root_size > 0) {
        rc = copy_file_to_fd(root_path, ofd, hdr.root_size);
    }
    if (rc == 0) {
        rc = fsync(ofd);
    }
    int saved = errno;
    close(ofd);
    if (rc != 0) {
        unlink(out_path);
        fprintf(stderr, "Failed writing bundle %s: %s\n", out_path, strerror(saved));
        return 1;
    }

    printf("Signed bundle %s (%llu bytes)\n",
           out_path,
           (unsigned long long)(sizeof(hdr) + (uint64_t)hdr.ifs_size + (uint64_t)hdr.root_size));
    print_header(&hdr);
    return 0;
}

static int cmd_verify(int argc, char **argv)
{
    const char *pub_path = NULL;
    const char *bundle_path = NULL;
    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--pub") == 0 && i + 1 < argc) {
            pub_path = argv[++i];
        } else if (!bundle_path) {
            bundle_path = argv[i];
        } else {
            fprintf(stderr, "Unexpected argument: %s\n", argv[i]);
            return 1;
        }
    }
    if (!pub_path || !bundle_path) {
        fprintf(stderr, "Usage: %s verify --pub <pub.pem> <bundle.qgb>\n", argv[0]);
        return 1;
    }

    int fd = open(bundle_path, O_RDONLY);
    if (fd < 0) {
        perror("open");
        return 1;
    }

    struct stat st;
    if (fstat(fd, &st) != 0) {
        perror("fstat");
        close(fd);
        return 1;
    }

    qguard_bundle_hdr_t hdr;
    if (read_full(fd, &hdr, sizeof(hdr)) != 0) {
        fprintf(stderr, "Failed to read bundle header\n");
        close(fd);
        return 1;
    }
    if (!qguard_bundle_hdr_validate_basic(&hdr)) {
        fprintf(stderr, "FAIL: Invalid bundle header magic/bounds\n");
        close(fd);
        return 1;
    }

    uint64_t expected_total = (uint64_t)sizeof(hdr) + (uint64_t)hdr.ifs_size + (uint64_t)hdr.root_size;
    if ((uint64_t)st.st_size != expected_total) {
        fprintf(stderr, "FAIL: File size mismatch (got %llu, expected %llu)\n",
                (unsigned long long)st.st_size, (unsigned long long)expected_total);
        close(fd);
        return 1;
    }

    if (qguard_bundle_verify_hdr_sig(&hdr, pub_path) != 0) {
        fprintf(stderr, "FAIL: Ed25519 signature verification failed\n");
        close(fd);
        return 1;
    }

    uint8_t ifs_digest[32];
    if (hash_stream_bytes(fd, hdr.ifs_size, ifs_digest) != 0 ||
        CRYPTO_memcmp(ifs_digest, hdr.ifs_sha256, 32) != 0) {
        fprintf(stderr, "FAIL: IFS payload SHA-256 mismatch\n");
        close(fd);
        return 1;
    }

    if (hdr.root_size > 0) {
        uint8_t root_digest[32];
        if (hash_stream_bytes(fd, hdr.root_size, root_digest) != 0 ||
            CRYPTO_memcmp(root_digest, hdr.root_sha256, 32) != 0) {
            fprintf(stderr, "FAIL: ROOT payload SHA-256 mismatch\n");
            close(fd);
            return 1;
        }
    }

    close(fd);
    printf("VERIFIED OK: %s (Ed25519 + SHA-256 valid)\n", bundle_path);
    print_header(&hdr);
    return 0;
}

static int cmd_inspect(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "Usage: %s inspect <bundle.qgb>\n", argv[0]);
        return 1;
    }
    int fd = open(argv[2], O_RDONLY);
    if (fd < 0) {
        perror("open");
        return 1;
    }
    qguard_bundle_hdr_t hdr;
    int rc = read_full(fd, &hdr, sizeof(hdr));
    close(fd);
    if (rc != 0 || !qguard_bundle_hdr_validate_basic(&hdr)) {
        fprintf(stderr, "Invalid QGuard bundle header\n");
        return 1;
    }
    print_header(&hdr);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <keygen|sign|verify|inspect> ...\n", argv[0]);
        return 1;
    }
    if (strcmp(argv[1], "keygen") == 0)  return cmd_keygen(argc, argv);
    if (strcmp(argv[1], "sign") == 0)    return cmd_sign(argc, argv);
    if (strcmp(argv[1], "verify") == 0)  return cmd_verify(argc, argv);
    if (strcmp(argv[1], "inspect") == 0) return cmd_inspect(argc, argv);

    fprintf(stderr, "Unknown command: %s\n", argv[1]);
    return 1;
}
