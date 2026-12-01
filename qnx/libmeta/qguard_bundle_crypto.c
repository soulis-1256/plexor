/*
 * qguard_bundle_crypto.c - Shared OpenSSL 3 Ed25519 + SHA-256 Bundle Crypto
 *
 * Compiled identically for host (qguard-bundle) and QNX 8.0 target (qguardd).
 */

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/pem.h>

#include "qguard_bundle.h"

int qguard_bundle_verify_hdr_sig(const qguard_bundle_hdr_t *hdr, const char *pubkey_pem_path)
{
    if (!hdr || !pubkey_pem_path) {
        errno = EINVAL;
        return -1;
    }

    FILE *fp = fopen(pubkey_pem_path, "r");
    if (!fp) {
        return -1;
    }
    EVP_PKEY *pkey = PEM_read_PUBKEY(fp, NULL, NULL, NULL);
    fclose(fp);
    if (!pkey) {
        errno = EINVAL;
        return -1;
    }

    if (EVP_PKEY_get_base_id(pkey) != EVP_PKEY_ED25519) {
        EVP_PKEY_free(pkey);
        errno = EINVAL;
        return -1;
    }

    EVP_MD_CTX *mctx = EVP_MD_CTX_new();
    if (!mctx) {
        EVP_PKEY_free(pkey);
        errno = ENOMEM;
        return -1;
    }

    int ok = 0;
    if (EVP_DigestVerifyInit(mctx, NULL, NULL, NULL, pkey) == 1 &&
        EVP_DigestVerify(mctx,
                         hdr->ed25519_sig, QGUARD_BUNDLE_SIG_LEN,
                         (const unsigned char *)hdr, QGUARD_BUNDLE_SIGNED_LEN) == 1) {
        ok = 1;
    }

    EVP_MD_CTX_free(mctx);
    EVP_PKEY_free(pkey);
    if (!ok) {
        errno = EACCES;
        return -1;
    }
    return 0;
}

int qguard_bundle_sign_hdr(qguard_bundle_hdr_t *hdr, const char *privkey_pem_path)
{
    if (!hdr || !privkey_pem_path) {
        errno = EINVAL;
        return -1;
    }

    FILE *fp = fopen(privkey_pem_path, "r");
    if (!fp) {
        return -1;
    }
    EVP_PKEY *pkey = PEM_read_PrivateKey(fp, NULL, NULL, NULL);
    fclose(fp);
    if (!pkey) {
        errno = EINVAL;
        return -1;
    }

    if (EVP_PKEY_get_base_id(pkey) != EVP_PKEY_ED25519) {
        EVP_PKEY_free(pkey);
        errno = EINVAL;
        return -1;
    }

    EVP_MD_CTX *mctx = EVP_MD_CTX_new();
    if (!mctx) {
        EVP_PKEY_free(pkey);
        errno = ENOMEM;
        return -1;
    }

    size_t sig_len = QGUARD_BUNDLE_SIG_LEN;
    int ok = 0;
    if (EVP_DigestSignInit(mctx, NULL, NULL, NULL, pkey) == 1 &&
        EVP_DigestSign(mctx,
                       hdr->ed25519_sig, &sig_len,
                       (const unsigned char *)hdr, QGUARD_BUNDLE_SIGNED_LEN) == 1 &&
        sig_len == QGUARD_BUNDLE_SIG_LEN) {
        ok = 1;
    }

    EVP_MD_CTX_free(mctx);
    EVP_PKEY_free(pkey);
    if (!ok) {
        errno = EIO;
        return -1;
    }
    return 0;
}

int qguard_bundle_keygen(const char *privkey_pem_path, const char *pubkey_pem_path)
{
    if (!privkey_pem_path || !pubkey_pem_path) {
        errno = EINVAL;
        return -1;
    }

    EVP_PKEY_CTX *pctx = EVP_PKEY_CTX_new_id(EVP_PKEY_ED25519, NULL);
    if (!pctx) {
        errno = ENOMEM;
        return -1;
    }

    EVP_PKEY *pkey = NULL;
    if (EVP_PKEY_keygen_init(pctx) != 1 || EVP_PKEY_keygen(pctx, &pkey) != 1 || !pkey) {
        EVP_PKEY_CTX_free(pctx);
        errno = EIO;
        return -1;
    }
    EVP_PKEY_CTX_free(pctx);

    /* Create private key with strict 0600 permissions */
    int pfd = open(privkey_pem_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (pfd < 0) {
        EVP_PKEY_free(pkey);
        return -1;
    }
    FILE *pfp = fdopen(pfd, "w");
    if (!pfp) {
        close(pfd);
        EVP_PKEY_free(pkey);
        return -1;
    }
    int w1 = PEM_write_PrivateKey(pfp, pkey, NULL, NULL, 0, NULL, NULL);
    fclose(pfp);
    if (w1 != 1) {
        EVP_PKEY_free(pkey);
        errno = EIO;
        return -1;
    }

    FILE *pubfp = fopen(pubkey_pem_path, "w");
    if (!pubfp) {
        EVP_PKEY_free(pkey);
        return -1;
    }
    int w2 = PEM_write_PUBKEY(pubfp, pkey);
    fclose(pubfp);
    EVP_PKEY_free(pkey);
    if (w2 != 1) {
        errno = EIO;
        return -1;
    }
    return 0;
}

int qguard_bundle_sha256_file(const char *path, uint8_t out_hash[32], uint32_t *out_size)
{
    if (!path || !out_hash || !out_size) {
        errno = EINVAL;
        return -1;
    }

    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        return -1;
    }

    EVP_MD_CTX *mctx = EVP_MD_CTX_new();
    if (!mctx) {
        close(fd);
        errno = ENOMEM;
        return -1;
    }

    if (EVP_DigestInit_ex(mctx, EVP_sha256(), NULL) != 1) {
        EVP_MD_CTX_free(mctx);
        close(fd);
        errno = EIO;
        return -1;
    }

    uint8_t buf[65536];
    uint64_t total = 0;
    for (;;) {
        ssize_t n = read(fd, buf, sizeof(buf));
        if (n < 0) {
            if (errno == EINTR) continue;
            int saved = errno;
            EVP_MD_CTX_free(mctx);
            close(fd);
            errno = saved;
            return -1;
        }
        if (n == 0) break;
        if (total + (uint64_t)n > UINT32_MAX) {
            EVP_MD_CTX_free(mctx);
            close(fd);
            errno = EFBIG;
            return -1;
        }
        if (EVP_DigestUpdate(mctx, buf, (size_t)n) != 1) {
            EVP_MD_CTX_free(mctx);
            close(fd);
            errno = EIO;
            return -1;
        }
        total += (uint64_t)n;
    }

    unsigned int md_len = 0;
    int ok = (EVP_DigestFinal_ex(mctx, out_hash, &md_len) == 1 && md_len == 32u);
    EVP_MD_CTX_free(mctx);
    close(fd);

    if (!ok) {
        errno = EIO;
        return -1;
    }
    *out_size = (uint32_t)total;
    return 0;
}
