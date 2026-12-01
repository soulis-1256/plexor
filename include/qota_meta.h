/*
 * qota_meta.h - Shared A/B OTA ping-pong metadata & hardware watchdog ABI
 *
 * Shared cleanly between:
 *   - Freestanding UEFI slot switcher (uefi/bootx64.c)
 *   - QNX 8.0 target tools & OTA agent (qnx/)
 *   - Host build/inspection tools (tools/qota_meta_tool.c)
 */

#ifndef QOTA_META_H
#define QOTA_META_H

#include <stdint.h>
#include <stddef.h>

#define QOTA_META_MAGIC          0x41544F51u /* "QOTA" little-endian */
#define QOTA_META_VERSION        1u

/* Raw OTA_META partition layout (512-byte sectors) */
#define QOTA_SECTOR_SIZE         512u
#define QOTA_META_COPY0_OFFSET   0x0000u     /* LBA 0 (4 KiB block) */
#define QOTA_META_COPY1_OFFSET   0x1000u     /* LBA 8 (4 KiB block) */
#define QOTA_META_COPY0_LBA      0u
#define QOTA_META_COPY1_LBA      8u
#define QOTA_META_BLOCK_SIZE     4096u

/* Default trial boot settings */
#define QOTA_DEFAULT_TRIES       1u
#define QOTA_DEFAULT_WDT_SEC     12u
#define QOTA_MIN_WDT_SEC         5u
#define QOTA_MAX_WDT_SEC         300u

/*
 * Custom GPT Type GUID & Unique Partition GUID for OTA_META (little-endian UEFI wire format)
 *
 * Type GUID:   514E584F-5441-4D45-5441-000000000001 ("QNXOTAMETA\0...")
 * Unique GUID: 514E584F-5441-4D45-5441-504152540002
 */
#define QOTA_META_TYPE_GUID_BYTES \
    { 0x4F, 0x58, 0x4E, 0x51, 0x41, 0x54, 0x45, 0x4D, \
      0x54, 0x41, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01 }

#define QOTA_META_PART_GUID_BYTES \
    { 0x4F, 0x58, 0x4E, 0x51, 0x41, 0x54, 0x45, 0x4D, \
      0x54, 0x41, 0x50, 0x41, 0x52, 0x54, 0x00, 0x02 }

#define QOTA_META_TYPE_GUID_STR  "514E584F-5441-4D45-5441-000000000001"
#define QOTA_META_PART_GUID_STR  "514E584F-5441-4D45-5441-504152540002"

/* Intel 6300ESB PCI Watchdog (QEMU -device i6300esb) */
#define I6300ESB_PCI_VID         0x8086u
#define I6300ESB_PCI_DID         0x25ABu
#define I6300ESB_PCI_CMD_REG     0x04u
#define I6300ESB_PCI_CMD_MEM     0x0002u
#define I6300ESB_CONFIG_REG      0x60u       /* 16-bit PCI config */
#define I6300ESB_LOCK_REG        0x68u       /* 8-bit PCI config  */
#define I6300ESB_CFG_REBOOT_DIS  (1u << 5)   /* 0 = reboot enabled */
#define I6300ESB_CFG_CLK_1MHZ    (1u << 2)   /* 0 = 1 kHz (0.983 ms/tick) */
#define I6300ESB_CFG_INT_NONE    0x03u
#define I6300ESB_LOCK_FUNC_FREE  (1u << 2)
#define I6300ESB_LOCK_ENABLE     (1u << 1)
#define I6300ESB_LOCK_LOCKED     (1u << 0)
#define I6300ESB_MMIO_TIMER1     0x00u       /* 32-bit preload 1 (20-bit) */
#define I6300ESB_MMIO_TIMER2     0x04u       /* 32-bit preload 2 (20-bit) */
#define I6300ESB_MMIO_GINTSR     0x08u       /* 16-bit status */
#define I6300ESB_MMIO_RELOAD     0x0Cu       /* 16-bit unlock/reload/status */
#define I6300ESB_UNLOCK1         0x80u
#define I6300ESB_UNLOCK2         0x86u
#define I6300ESB_RELOAD_BIT      (1u << 8)
#define I6300ESB_TIMEOUT_BIT     (1u << 9)
#define I6300ESB_TIMEOUT_BIT_ALT (1u << 12)

typedef enum {
    QOTA_SLOT_A = 0,
    QOTA_SLOT_B = 1
} qota_slot_t;

typedef enum {
    QOTA_STATE_CONFIRMED = 0, /* active_slot is committed healthy */
    QOTA_STATE_TRIAL     = 1, /* pending_slot is being trialed */
    QOTA_STATE_ROLLBACK  = 2  /* trial failed; rolled back to active_slot */
} qota_state_t;

/* last_boot_flags bitmask */
#define QOTA_LBF_TRIAL_BOOT      (1u << 0) /* bootloader booted pending_slot */
#define QOTA_LBF_WDT_RESET_SEEN  (1u << 1) /* i6300esb previous_reboot_flag was set */
#define QOTA_LBF_ROLLBACK_EVENT  (1u << 2) /* bootloader triggered rollback on this boot */

/* flags bitmask */
#define QOTA_FLAG_ALWAYS_WDT     (1u << 0) /* arm WDT even on confirmed boots */

typedef struct __attribute__((packed)) {
    uint32_t magic;            /* QOTA_META_MAGIC */
    uint32_t version;          /* QOTA_META_VERSION */
    uint64_t seq;              /* Monotonic sequence counter */
    uint8_t  active_slot;      /* Last confirmed good slot (0=A, 1=B) */
    uint8_t  pending_slot;     /* Candidate slot under trial (0=A, 1=B) */
    uint8_t  state;            /* qota_state_t */
    uint8_t  tries_left;       /* Remaining trial boot attempts */
    uint32_t wdt_timeout_sec;  /* Hardware watchdog timeout in seconds */
    uint32_t rollback_count;   /* Total rollbacks recorded */
    uint32_t last_boot_flags;  /* QOTA_LBF_* written by UEFI switcher */
    uint32_t flags;            /* QOTA_FLAG_* */
    uint8_t  slot_a_sha256[32];
    uint8_t  slot_b_sha256[32];
    uint32_t reserved[6];
    uint32_t crc32;            /* IEEE CRC32 over bytes [0 .. offsetof(crc32)) */
} qota_meta_t;

_Static_assert(sizeof(qota_meta_t) == 128, "qota_meta_t must be exactly 128 bytes");

/* Compute standard IEEE 802.3 CRC-32 (freestanding, no lookup table required) */
static inline uint32_t qota_crc32(const void *data, size_t len)
{
    const uint8_t *p = (const uint8_t *)data;
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint32_t)p[i];
        for (int b = 0; b < 8; b++) {
            uint32_t mask = -(crc & 1u);
            crc = (crc >> 1) ^ (0xEDB88320u & mask);
        }
    }
    return ~crc;
}

static inline uint32_t qota_meta_compute_crc(const qota_meta_t *m)
{
    return qota_crc32(m, offsetof(qota_meta_t, crc32));
}

static inline int qota_meta_is_valid(const qota_meta_t *m)
{
    if (m->magic != QOTA_META_MAGIC) return 0;
    if (m->version != QOTA_META_VERSION) return 0;
    if (m->active_slot > QOTA_SLOT_B) return 0;
    if (m->pending_slot > QOTA_SLOT_B) return 0;
    if (m->state > QOTA_STATE_ROLLBACK) return 0;
    return qota_meta_compute_crc(m) == m->crc32;
}

/*
 * Select the authoritative ping-pong metadata copy.
 * Returns:
 *   0 if copy 0 is authoritative
 *   1 if copy 1 is authoritative
 *  -1 if neither copy is valid
 */
static inline int qota_meta_select(const qota_meta_t *c0, const qota_meta_t *c1)
{
    int v0 = qota_meta_is_valid(c0);
    int v1 = qota_meta_is_valid(c1);
    if (v0 && v1) {
        return (c1->seq > c0->seq) ? 1 : 0;
    }
    if (v0) return 0;
    if (v1) return 1;
    return -1;
}

/*
 * Convert seconds to per-stage 20-bit preload for QEMU i6300esb at 1 kHz scale.
 * QEMU formula per stage: ns = preload * (1 << 15) * 30 = preload * 983,040 ns.
 * Two equal stages expire after ~2 * preload * 0.98304 ms.
 * So per-stage preload ~= (sec * 1,000,000,000) / (2 * 983,040) ~= sec * 509.
 */
static inline uint32_t qota_i6300esb_preload_for_sec(uint32_t sec)
{
    if (sec < QOTA_MIN_WDT_SEC) sec = QOTA_MIN_WDT_SEC;
    if (sec > QOTA_MAX_WDT_SEC) sec = QOTA_MAX_WDT_SEC;
    uint32_t ticks = sec * 509u;
    if (ticks > 0xFFFFFu) ticks = 0xFFFFFu;
    return ticks;
}

#endif /* QOTA_META_H */
