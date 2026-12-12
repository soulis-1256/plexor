/*
 * plexor_meta.h - Shared A/B OTA ping-pong metadata ABI, GPT GUIDs & watchdog defs
 *
 * Shared cleanly across:
 *   - Freestanding UEFI slot switcher (uefi/bootx64.c)
 *   - QNX 8.0 shared libraries, CLI & OTA agent (qnx/)
 *   - Host build & inspection CLI (tools/plexor_meta_tool.c)
 */

#ifndef PLEXOR_META_H
#define PLEXOR_META_H

#include <stdint.h>
#include <stddef.h>

#define PLEXOR_META_MAGIC          0x52584C50u /* "PLXR" little-endian */
#define PLEXOR_META_VERSION        1u

/* Raw PLEXOR_META partition layout (512-byte sectors) */
#define PLEXOR_SECTOR_SIZE         512u
#define PLEXOR_META_COPY0_OFFSET   0x0000u     /* LBA 0 (4 KiB block) */
#define PLEXOR_META_COPY1_OFFSET   0x1000u     /* LBA 8 (4 KiB block) */
#define PLEXOR_META_COPY0_LBA      0u
#define PLEXOR_META_COPY1_LBA      8u
#define PLEXOR_META_BLOCK_SIZE     4096u
#define PLEXOR_META_PART_SIZE      (1024u * 1024u) /* 1 MiB raw partition */

/* Default trial boot settings */
#define PLEXOR_DEFAULT_TRIES       1u
#define PLEXOR_DEFAULT_WDT_SEC     12u
#define PLEXOR_MIN_WDT_SEC         5u
#define PLEXOR_MAX_WDT_SEC         300u

/*
 * Deterministic GPT Type & Unique Partition GUIDs (UEFI mixed-endian wire format)
 *
 * Partition table layout (1 MiB aligned, matching SPEC.md Section 3):
 *   1. ESP         (64 MiB) - Read-only EFI System Partition (BOOTX64.EFI only)
 *   2. PLEXOR_META ( 1 MiB) - Raw ping-pong A/B state (Copy 0 @ 0x0, Copy 1 @ 0x1000)
 *   3. IFS_A       (16 MiB) - Raw Slot A QNX 8.0 UEFI IFS image
 *   4. IFS_B       (16 MiB) - Raw Slot B QNX 8.0 UEFI IFS image
 *   5. ROOT_A      (32 MiB) - QNX6 Slot A /system rootfs
 *   6. ROOT_B      (32 MiB) - QNX6 Slot B /system rootfs
 *   7. DATA        (32 MiB) - QNX6 persistent /data
 */
#define PLEXOR_META_TYPE_GUID_STR   "504C5852-4D45-5441-0000-000000000001"
#define PLEXOR_IFS_A_TYPE_GUID_STR  "504C5852-4946-5341-0000-000000000001"
#define PLEXOR_IFS_B_TYPE_GUID_STR  "504C5852-4946-5342-0000-000000000002"

#define PLEXOR_ESP_PART_GUID_STR    "504C5852-4D45-5441-5041-525400000001"
#define PLEXOR_META_PART_GUID_STR   "504C5852-4D45-5441-5041-525400000002"
#define PLEXOR_IFS_A_PART_GUID_STR  "504C5852-4D45-5441-5041-525400000003"
#define PLEXOR_IFS_B_PART_GUID_STR  "504C5852-4D45-5441-5041-525400000004"
#define PLEXOR_ROOT_A_PART_GUID_STR "504C5852-4D45-5441-5041-525400000005"
#define PLEXOR_ROOT_B_PART_GUID_STR "504C5852-4D45-5441-5041-525400000006"
#define PLEXOR_DATA_PART_GUID_STR   "504C5852-4D45-5441-5041-525400000007"

#define PLEXOR_META_TYPE_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01 }
#define PLEXOR_IFS_A_TYPE_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x46, 0x49, 0x41, 0x53, \
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01 }
#define PLEXOR_IFS_B_TYPE_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x46, 0x49, 0x42, 0x53, \
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02 }

#define PLEXOR_ESP_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x01 }
#define PLEXOR_META_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x02 }
#define PLEXOR_IFS_A_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x03 }
#define PLEXOR_IFS_B_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x04 }
#define PLEXOR_ROOT_A_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x05 }
#define PLEXOR_ROOT_B_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x06 }
#define PLEXOR_DATA_PART_GUID_BYTES \
    { 0x52, 0x58, 0x4C, 0x50, 0x45, 0x4D, 0x41, 0x54, \
      0x50, 0x41, 0x52, 0x54, 0x00, 0x00, 0x00, 0x07 }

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
    PLEXOR_SLOT_A = 0,
    PLEXOR_SLOT_B = 1
} plexor_slot_t;

typedef enum {
    PLEXOR_STATE_CONFIRMED = 0, /* active_slot is committed healthy */
    PLEXOR_STATE_TRIAL     = 1, /* pending_slot is being trialed */
    PLEXOR_STATE_ROLLBACK  = 2  /* trial failed; rolled back to active_slot */
} plexor_state_t;

/* last_boot_flags bitmask */
#define PLEXOR_LBF_TRIAL_BOOT      (1u << 0) /* bootloader booted pending_slot */
#define PLEXOR_LBF_WDT_RESET_SEEN  (1u << 1) /* i6300esb previous_reboot_flag was set */
#define PLEXOR_LBF_ROLLBACK_EVENT  (1u << 2) /* bootloader triggered rollback on this boot */

/* flags bitmask */
#define PLEXOR_FLAG_ALWAYS_WDT     (1u << 0) /* arm WDT even on confirmed boots */

typedef struct __attribute__((packed)) {
    uint32_t magic;            /* PLEXOR_META_MAGIC */
    uint32_t version;          /* PLEXOR_META_VERSION */
    uint64_t seq;              /* Monotonic sequence counter */
    uint8_t  active_slot;      /* Last confirmed good slot (0=A, 1=B) */
    uint8_t  pending_slot;     /* Candidate slot under trial (0=A, 1=B) */
    uint8_t  state;            /* plexor_state_t */
    uint8_t  tries_left;       /* Remaining trial boot attempts */
    uint32_t wdt_timeout_sec;  /* Hardware watchdog timeout in seconds */
    uint32_t rollback_count;   /* Total rollbacks recorded */
    uint32_t last_boot_flags;  /* PLEXOR_LBF_* written by UEFI switcher */
    uint32_t flags;            /* PLEXOR_FLAG_* */
    uint8_t  slot_a_sha256[32];/* SHA-256 of Slot A IFS payload (0 = unset) */
    uint8_t  slot_b_sha256[32];/* SHA-256 of Slot B IFS payload (0 = unset) */
    uint32_t min_epoch;        /* Anti-downgrade monotonic minimum accepted epoch */
    uint32_t slot_a_epoch;     /* Installed build epoch for Slot A */
    uint32_t slot_b_epoch;     /* Installed build epoch for Slot B */
    uint32_t slot_a_ifs_size;  /* Exact byte length of raw IFS_A PE32+ image */
    uint32_t slot_b_ifs_size;  /* Exact byte length of raw IFS_B PE32+ image */
    uint32_t reserved;         /* Reserved for future use (must be 0) */
    uint32_t crc32;            /* IEEE CRC32 over bytes [0 .. offsetof(crc32)) */
} plexor_meta_t;

_Static_assert(sizeof(plexor_meta_t) == 128, "plexor_meta_t must be exactly 128 bytes");

/* Compute standard IEEE 802.3 CRC-32 (freestanding, no lookup table required) */
static inline uint32_t plexor_crc32(const void *data, size_t len)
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

static inline uint32_t plexor_meta_compute_crc(const plexor_meta_t *m)
{
    return plexor_crc32(m, offsetof(plexor_meta_t, crc32));
}

static inline int plexor_meta_is_valid(const plexor_meta_t *m)
{
    if (m->magic != PLEXOR_META_MAGIC) return 0;
    if (m->version != PLEXOR_META_VERSION) return 0;
    if (m->active_slot > PLEXOR_SLOT_B) return 0;
    if (m->pending_slot > PLEXOR_SLOT_B) return 0;
    if (m->state > PLEXOR_STATE_ROLLBACK) return 0;
    return plexor_meta_compute_crc(m) == m->crc32;
}

/*
 * Select the authoritative ping-pong metadata copy.
 * Returns:
 *   0 if copy 0 is authoritative
 *   1 if copy 1 is authoritative
 *  -1 if neither copy is valid
 */
static inline int plexor_meta_select(const plexor_meta_t *c0, const plexor_meta_t *c1)
{
    int v0 = plexor_meta_is_valid(c0);
    int v1 = plexor_meta_is_valid(c1);
    if (v0 && v1) {
        return (c1->seq > c0->seq) ? 1 : 0;
    }
    if (v0) return 0;
    if (v1) return 1;
    return -1;
}

static inline const char *plexor_state_name(uint8_t state)
{
    switch (state) {
    case PLEXOR_STATE_CONFIRMED: return "CONFIRMED";
    case PLEXOR_STATE_TRIAL:     return "TRIAL";
    case PLEXOR_STATE_ROLLBACK:  return "ROLLBACK";
    default:                     return "UNKNOWN";
    }
}

static inline char plexor_slot_char(uint8_t slot)
{
    return (slot == PLEXOR_SLOT_A) ? 'A' : (slot == PLEXOR_SLOT_B ? 'B' : '?');
}

/* Slot booted by UEFI for the current metadata state (pending_slot during TRIAL, else active_slot) */
static inline uint8_t plexor_meta_booted_slot(const plexor_meta_t *m)
{
    if (!m) return PLEXOR_SLOT_A;
    return (m->state == PLEXOR_STATE_TRIAL) ? m->pending_slot : m->active_slot;
}

/*
 * Convert seconds to per-stage 20-bit preload for QEMU i6300esb at 1 kHz scale.
 * QEMU formula per stage: ns = preload * (1 << 15) * 30 = preload * 983,040 ns.
 * Two equal stages expire after ~2 * preload * 0.98304 ms.
 * So per-stage preload ~= (sec * 1,000,000,000) / (2 * 983,040) ~= sec * 509.
 */
static inline uint32_t plexor_i6300esb_preload_for_sec(uint32_t sec)
{
    if (sec < PLEXOR_MIN_WDT_SEC) sec = PLEXOR_MIN_WDT_SEC;
    if (sec > PLEXOR_MAX_WDT_SEC) sec = PLEXOR_MAX_WDT_SEC;
    uint32_t ticks = sec * 509u;
    if (ticks > 0xFFFFFu) ticks = 0xFFFFFu;
    return ticks;
}

#endif /* PLEXOR_META_H */
