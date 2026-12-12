/*
 * plexor_bundle.h - Signed Full-OS Update Bundle Format (.pxb) ABI
 *
 * Shared across host bundle signer (plexor-bundle) and QNX target OTA daemon (plexord).
 *
 * Wire layout:
 *   [0 .. 191]                    Signed header prefix (little-endian, packed)
 *   [192 .. 255]                  Ed25519 signature over bytes [0 .. 191]
 *   [256 .. 256+ifs_size)         Raw UEFI PE32+ QNX IFS payload (SHA-256 verified)
 *   [256+ifs_size .. +root_size)  Raw QNX6 /system ROOT payload (required, SHA-256 verified)
 *
 * Streaming security invariant:
 *   plexord validates magic, bounds, Ed25519 signature, and anti-downgrade epoch
 *   using ONLY the initial 256-byte header BEFORE writing a single disk sector.
 *   Payloads are then streamed directly to the inactive GPT partitions while
 *   computing streaming SHA-256 digests; PLEXOR_META is updated ONLY after both
 *   digests match the signed header and disk writes are fsync'd.
 */

#ifndef PLEXOR_BUNDLE_H
#define PLEXOR_BUNDLE_H

#include <stddef.h>
#include <stdint.h>

#include "plexor_meta.h"

#define PLEXOR_BUNDLE_MAGIC          0x42584C50u /* "PLXB" little-endian */
#define PLEXOR_BUNDLE_FORMAT_VERSION 1u
#define PLEXOR_BUNDLE_HEADER_SIZE    256u
#define PLEXOR_BUNDLE_SIGNED_LEN     192u
#define PLEXOR_BUNDLE_SIG_LEN        64u
#define PLEXOR_BUNDLE_VERSION_MAX    32u

#define PLEXOR_BUNDLE_MAX_IFS_SIZE   (16u * 1024u * 1024u)
#define PLEXOR_BUNDLE_MAX_ROOT_SIZE  (32u * 1024u * 1024u)

typedef struct __attribute__((packed)) {
    /* Signed region: bytes [0 .. 191] */
    uint32_t magic;
    uint16_t format_version;
    uint16_t flags;
    uint32_t epoch;
    uint32_t wdt_timeout_sec;
    uint8_t  tries;
    uint8_t  reserved0[3];
    char     version_str[PLEXOR_BUNDLE_VERSION_MAX];
    uint32_t ifs_size;
    uint32_t root_size;
    uint8_t  ifs_sha256[32];
    uint8_t  root_sha256[32];
    uint8_t  reserved1[68];

    /* Signature region: bytes [192 .. 255] */
    uint8_t  ed25519_sig[PLEXOR_BUNDLE_SIG_LEN];
} plexor_bundle_hdr_t;

_Static_assert(sizeof(plexor_bundle_hdr_t) == PLEXOR_BUNDLE_HEADER_SIZE,
               "plexor_bundle_hdr_t must be exactly 256 bytes");
_Static_assert(offsetof(plexor_bundle_hdr_t, ed25519_sig) == PLEXOR_BUNDLE_SIGNED_LEN,
               "ed25519_sig must start immediately after the 192-byte signed prefix");

static inline int plexor_bundle_hdr_validate_basic(const plexor_bundle_hdr_t *h)
{
    if (!h) return 0;
    if (h->magic != PLEXOR_BUNDLE_MAGIC) return 0;
    if (h->format_version != PLEXOR_BUNDLE_FORMAT_VERSION) return 0;
    if (h->epoch == 0) return 0;
    if (h->ifs_size == 0 || h->ifs_size > PLEXOR_BUNDLE_MAX_IFS_SIZE) return 0;
    if (h->root_size == 0 || h->root_size > PLEXOR_BUNDLE_MAX_ROOT_SIZE) return 0;
    if (h->wdt_timeout_sec != 0 &&
        (h->wdt_timeout_sec < PLEXOR_MIN_WDT_SEC || h->wdt_timeout_sec > PLEXOR_MAX_WDT_SEC)) {
        return 0;
    }

    /* Require non-empty, NUL-terminated, JSON-safe ASCII version token ([A-Za-z0-9._+-]) */
    int has_nul = 0;
    for (size_t i = 0; i < PLEXOR_BUNDLE_VERSION_MAX; i++) {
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

/* Shared OpenSSL 3 Ed25519 + SHA-256 helpers (qnx/libmeta/plexor_bundle_crypto.c) */
int plexor_bundle_verify_hdr_sig(const plexor_bundle_hdr_t *hdr, const char *pubkey_pem_path);
int plexor_bundle_sign_hdr(plexor_bundle_hdr_t *hdr, const char *privkey_pem_path);
int plexor_bundle_keygen(const char *privkey_pem_path, const char *pubkey_pem_path);
int plexor_bundle_sha256_file(const char *path, uint8_t out_hash[32], uint32_t *out_size);

#endif /* PLEXOR_BUNDLE_H */
