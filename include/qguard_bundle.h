/*
 * qguard_bundle.h - Signed Full-OS Update Bundle Format (.qgb) ABI
 *
 * Shared across host bundle signer (qguard-bundle) and QNX target OTA daemon (qguardd).
 *
 * Wire layout:
 *   [0 .. 191]                    Signed header prefix (little-endian, packed)
 *   [192 .. 255]                  Ed25519 signature over bytes [0 .. 191]
 *   [256 .. 256+ifs_size)         Raw UEFI PE32+ QNX IFS payload (SHA-256 verified)
 *   [256+ifs_size .. +root_size)  Raw QNX6 /system ROOT payload (optional, SHA-256 verified)
 *
 * Streaming security invariant:
 *   qguardd validates magic, bounds, Ed25519 signature, and anti-downgrade epoch
 *   using ONLY the initial 256-byte header BEFORE writing a single disk sector.
 *   Payloads are then streamed directly to the inactive GPT partitions while
 *   computing streaming SHA-256 digests; QGUARD_META is updated ONLY after both
 *   digests match the signed header and disk writes are fsync'd.
 */

#ifndef QGUARD_BUNDLE_H
#define QGUARD_BUNDLE_H

#include <stddef.h>
#include <stdint.h>

#include "qguard_meta.h"

#define QGUARD_BUNDLE_MAGIC          0x42444751u /* "QGDB" little-endian */
#define QGUARD_BUNDLE_FORMAT_VERSION 1u
#define QGUARD_BUNDLE_HEADER_SIZE    256u
#define QGUARD_BUNDLE_SIGNED_LEN     192u
#define QGUARD_BUNDLE_SIG_LEN        64u
#define QGUARD_BUNDLE_VERSION_MAX    32u

#define QGUARD_BUNDLE_MAX_IFS_SIZE   (16u * 1024u * 1024u)
#define QGUARD_BUNDLE_MAX_ROOT_SIZE  (32u * 1024u * 1024u)

typedef struct __attribute__((packed)) {
    /* Signed region: bytes [0 .. 191] */
    uint32_t magic;
    uint16_t format_version;
    uint16_t flags;
    uint32_t epoch;
    uint32_t wdt_timeout_sec;
    uint8_t  tries;
    uint8_t  reserved0[3];
    char     version_str[QGUARD_BUNDLE_VERSION_MAX];
    uint32_t ifs_size;
    uint32_t root_size;
    uint8_t  ifs_sha256[32];
    uint8_t  root_sha256[32];
    uint8_t  reserved1[68];

    /* Signature region: bytes [192 .. 255] */
    uint8_t  ed25519_sig[QGUARD_BUNDLE_SIG_LEN];
} qguard_bundle_hdr_t;

_Static_assert(sizeof(qguard_bundle_hdr_t) == QGUARD_BUNDLE_HEADER_SIZE,
               "qguard_bundle_hdr_t must be exactly 256 bytes");
_Static_assert(offsetof(qguard_bundle_hdr_t, ed25519_sig) == QGUARD_BUNDLE_SIGNED_LEN,
               "ed25519_sig must start immediately after the 192-byte signed prefix");

static inline int qguard_bundle_hdr_validate_basic(const qguard_bundle_hdr_t *h)
{
    if (!h) return 0;
    if (h->magic != QGUARD_BUNDLE_MAGIC) return 0;
    if (h->format_version != QGUARD_BUNDLE_FORMAT_VERSION) return 0;
    if (h->epoch == 0) return 0;
    if (h->ifs_size == 0 || h->ifs_size > QGUARD_BUNDLE_MAX_IFS_SIZE) return 0;
    if (h->root_size > QGUARD_BUNDLE_MAX_ROOT_SIZE) return 0;
    if (h->wdt_timeout_sec != 0 &&
        (h->wdt_timeout_sec < QGUARD_MIN_WDT_SEC || h->wdt_timeout_sec > QGUARD_MAX_WDT_SEC)) {
        return 0;
    }

    /* Require non-empty, NUL-terminated, JSON-safe ASCII version token ([A-Za-z0-9._+-]) */
    int has_nul = 0;
    for (size_t i = 0; i < QGUARD_BUNDLE_VERSION_MAX; i++) {
        unsigned char ch = (unsigned char)h->version_str[i];
        if (ch == '\0') {
            has_nul = 1;
            break;
        }
        int ok_char = ((ch >= 'a' && ch <= 'z') ||
                       (ch >= 'A' && ch <= 'Z') ||
                       (ch >= '0' && ch <= '9') ||
                       ch == '.' || ch == '-' || ch == '_' || ch == '+');
        if (!ok_char) {
            return 0;
        }
    }
    if (!has_nul || h->version_str[0] == '\0') return 0;

    return 1;
}

/* Shared OpenSSL 3 Ed25519 + SHA-256 helpers (qnx/libmeta/qguard_bundle_crypto.c) */
int qguard_bundle_verify_hdr_sig(const qguard_bundle_hdr_t *hdr, const char *pubkey_pem_path);
int qguard_bundle_sign_hdr(qguard_bundle_hdr_t *hdr, const char *privkey_pem_path);
int qguard_bundle_keygen(const char *privkey_pem_path, const char *pubkey_pem_path);
int qguard_bundle_sha256_file(const char *path, uint8_t out_hash[32], uint32_t *out_size);

#endif /* QGUARD_BUNDLE_H */
