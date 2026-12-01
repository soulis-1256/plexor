/*
 * qguard_wdt.c - QNX 8.0 target utility for Intel 6300ESB PCI hardware watchdog
 *                and QGUARD_META raw GPT ping-pong metadata management.
 *
 * Commands:
 *   qguard-wdt status          - Show i6300esb hardware state & QGUARD_META copies
 *   qguard-wdt pet             - Pet/reload i6300esb hardware watchdog
 *   qguard-wdt disarm          - Disarm i6300esb hardware watchdog
 *   qguard-wdt commit <A|B>    - Confirm slot in QGUARD_META (ping-pong) & disarm WDT
 *   qguard-wdt trial <A|B> [tries] [wdt_sec] - Stage trial boot in QGUARD_META
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <hw/inout.h>
#include <pci/pci.h>

#include "qguard_meta.h"

/*
 * Exact 8-bit / 16-bit x86 PCI Configuration Mechanism #1 helpers.
 * Required because QEMU's i6300esb (wdt_i6300esb.c) matches strictly on
 * len == 2 for ESB_CONFIG_REG (0x60) and len == 1 for ESB_LOCK_REG (0x68),
 * whereas QNX pci_hw-Intel_x86.so widens config accesses to 32-bit DWORDs.
 */
static inline uint32_t pci_cf8_addr(pci_bdf_t bdf, uint8_t reg)
{
    uint32_t bus  = (uint32_t)PCI_BUS(bdf);
    uint32_t dev  = (uint32_t)PCI_DEV(bdf);
    uint32_t func = (uint32_t)PCI_FUNC(bdf);
    return 0x80000000u | (bus << 16) | (dev << 11) | (func << 8) | (reg & 0xFCu);
}

static uint8_t esb_cfg_rd8(pci_bdf_t bdf, uint8_t reg)
{
    out32(0xCF8u, pci_cf8_addr(bdf, reg));
    return in8(0xCFCu + (reg & 3u));
}

static void esb_cfg_wr8(pci_bdf_t bdf, uint8_t reg, uint8_t val)
{
    out32(0xCF8u, pci_cf8_addr(bdf, reg));
    out8(0xCFCu + (reg & 3u), val);
}

static uint16_t esb_cfg_rd16(pci_bdf_t bdf, uint8_t reg)
{
    out32(0xCF8u, pci_cf8_addr(bdf, reg));
    return in16(0xCFCu + (reg & 2u));
}

typedef struct {
    pci_bdf_t    bdf;
    pci_devhdl_t hdl;
    volatile uint8_t *mmio;
    size_t       mmio_len;
} esb_wdt_t;

static int esb_open(esb_wdt_t *w)
{
    memset(w, 0, sizeof(*w));
    if (ThreadCtl(_NTO_TCTL_IO_PRIV, 0) == -1) {
        perror("ThreadCtl(_NTO_TCTL_IO_PRIV)");
        return -1;
    }

    w->bdf = pci_device_find(0, I6300ESB_PCI_VID, I6300ESB_PCI_DID, PCI_CCODE_ANY);
    if (w->bdf == PCI_BDF_NONE) {
        fprintf(stderr, "[qguard-wdt] i6300esb PCI device (8086:25AB) not found\n");
        return -1;
    }

    pci_err_t err = PCI_ERR_OK;
    w->hdl = pci_device_attach(w->bdf, pci_attachFlags_DEFAULT, &err);
    if (w->hdl == NULL) {
        fprintf(stderr, "[qguard-wdt] pci_device_attach failed: %s\n", pci_strerror(err));
        return -1;
    }

    pci_ba_t ba[6];
    int_t nba = 6;
    err = pci_device_read_ba(w->hdl, &nba, ba, pci_reqType_e_UNSPECIFIED);
    if (err != PCI_ERR_OK || nba < 1) {
        fprintf(stderr, "[qguard-wdt] pci_device_read_ba failed: %s\n", pci_strerror(err));
        pci_device_detach(w->hdl);
        return -1;
    }

    uint64_t phys = 0;
    size_t sz = 0;
    for (int_t i = 0; i < nba; i++) {
        if (ba[i].type == pci_asType_e_MEM && ba[i].size > 0) {
            phys = ba[i].addr;
            sz = (size_t)ba[i].size;
            break;
        }
    }
    if (phys == 0 || sz == 0) {
        fprintf(stderr, "[qguard-wdt] No valid MMIO BAR0 on i6300esb\n");
        pci_device_detach(w->hdl);
        return -1;
    }
    if (sz < 0x1000) sz = 0x1000;

    void *ptr = mmap_device_memory(NULL, sz, PROT_READ | PROT_WRITE | PROT_NOCACHE, 0, phys);
    if (ptr == MAP_FAILED) {
        perror("mmap_device_memory");
        pci_device_detach(w->hdl);
        return -1;
    }

    w->mmio = (volatile uint8_t *)ptr;
    w->mmio_len = sz;
    return 0;
}

static void esb_close(esb_wdt_t *w)
{
    if (w->mmio) {
        munmap_device_memory((void *)w->mmio, w->mmio_len);
        w->mmio = NULL;
    }
    if (w->hdl) {
        pci_device_detach(w->hdl);
        w->hdl = NULL;
    }
}

static inline void esb_write16(esb_wdt_t *w, uint32_t off, uint16_t val)
{
    *(volatile uint16_t *)(w->mmio + off) = val;
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
}

static inline uint16_t esb_read16(esb_wdt_t *w, uint32_t off)
{
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    return *(volatile uint16_t *)(w->mmio + off);
}

static void esb_unlock(esb_wdt_t *w)
{
    esb_write16(w, I6300ESB_MMIO_RELOAD, I6300ESB_UNLOCK1);
    esb_write16(w, I6300ESB_MMIO_RELOAD, I6300ESB_UNLOCK2);
}

static void esb_pet(esb_wdt_t *w)
{
    esb_unlock(w);
    esb_write16(w, I6300ESB_MMIO_RELOAD, I6300ESB_RELOAD_BIT);
}

static int esb_disarm(esb_wdt_t *w)
{
    esb_cfg_wr8(w->bdf, I6300ESB_LOCK_REG, 0x00);
    uint8_t verify = esb_cfg_rd8(w->bdf, I6300ESB_LOCK_REG);
    if ((verify & I6300ESB_LOCK_ENABLE) != 0) {
        fprintf(stderr, "[qguard-wdt] Failed to disarm i6300esb (lock=0x%02x)\n", verify);
        return -1;
    }
    return 0;
}

static void esb_print_status(esb_wdt_t *w)
{
    uint16_t cfg = esb_cfg_rd16(w->bdf, I6300ESB_CONFIG_REG);
    uint8_t lock = esb_cfg_rd8(w->bdf, I6300ESB_LOCK_REG);
    uint16_t reload = esb_read16(w, I6300ESB_MMIO_RELOAD);
    printf("[qguard-wdt] i6300esb: enabled=%u locked=%u reboot_en=%u prev_wdt_reset=%u (cfg=0x%04x lock=0x%02x reload=0x%04x)\n",
           (lock & I6300ESB_LOCK_ENABLE) ? 1u : 0u,
           (lock & I6300ESB_LOCK_LOCKED) ? 1u : 0u,
           (cfg & I6300ESB_CFG_REBOOT_DIS) ? 0u : 1u,
           (reload & (I6300ESB_TIMEOUT_BIT | I6300ESB_TIMEOUT_BIT_ALT)) ? 1u : 0u,
           cfg, lock, reload);
}

/* ---------- Raw GPT QGUARD_META Partition Access on /dev/hd0 ---------- */

static const char *state_str(uint8_t s)
{
    switch (s) {
    case QGUARD_STATE_CONFIRMED: return "CONFIRMED";
    case QGUARD_STATE_TRIAL:     return "TRIAL";
    case QGUARD_STATE_ROLLBACK:  return "ROLLBACK";
    default:                     return "UNKNOWN";
    }
}

static int find_meta_lba(int fd, uint64_t *out_first_lba)
{
    uint8_t hdr[512];
    if (pread(fd, hdr, sizeof(hdr), 512) != (ssize_t)sizeof(hdr)) {
        perror("pread(GPT header)");
        return -1;
    }
    if (memcmp(hdr, "EFI PART", 8) != 0) {
        fprintf(stderr, "[qguard-wdt] /dev/hd0 does not contain a GPT header\n");
        return -1;
    }

    uint64_t entries_lba = 0;
    uint32_t num_entries = 0;
    uint32_t entry_size = 0;
    memcpy(&entries_lba, hdr + 72, 8);
    memcpy(&num_entries, hdr + 80, 4);
    memcpy(&entry_size, hdr + 84, 4);
    if (entry_size != 128 || num_entries == 0 || num_entries > 128) {
        fprintf(stderr, "[qguard-wdt] Unexpected GPT layout (entries=%u size=%u)\n", num_entries, entry_size);
        return -1;
    }

    size_t table_bytes = (size_t)num_entries * entry_size;
    /* Sector-aligned read of GPT partition entry array */
    size_t aligned_bytes = (table_bytes + 511u) & ~511u;
    uint8_t *entries = (uint8_t *)malloc(aligned_bytes);
    if (!entries) return -1;

    if (pread(fd, entries, aligned_bytes, (off_t)(entries_lba * 512ULL)) != (ssize_t)aligned_bytes) {
        perror("pread(GPT entries)");
        free(entries);
        return -1;
    }

    static const uint8_t target_part_guid[16] = QGUARD_META_PART_GUID_BYTES;
    static const uint8_t target_type_guid[16] = QGUARD_META_TYPE_GUID_BYTES;

    int found = -1;
    for (uint32_t i = 0; i < num_entries; i++) {
        const uint8_t *e = entries + (size_t)i * 128u;
        if (memcmp(e, target_type_guid, 16) == 0 || memcmp(e + 16, target_part_guid, 16) == 0) {
            uint64_t first_lba = 0;
            memcpy(&first_lba, e + 32, 8);
            *out_first_lba = first_lba;
            found = 0;
            break;
        }
    }
    free(entries);
    if (found != 0) {
        fprintf(stderr, "[qguard-wdt] QGUARD_META partition not found in GPT\n");
    }
    return found;
}

static int meta_read_both(int fd, uint64_t base_lba, qguard_meta_t *c0, qguard_meta_t *c1)
{
    uint8_t buf[QGUARD_META_BLOCK_SIZE];
    if (pread(fd, buf, sizeof(buf), (off_t)(base_lba * 512ULL + QGUARD_META_COPY0_OFFSET)) != (ssize_t)sizeof(buf)) {
        perror("pread(copy0)");
        return -1;
    }
    memcpy(c0, buf, sizeof(*c0));

    if (pread(fd, buf, sizeof(buf), (off_t)(base_lba * 512ULL + QGUARD_META_COPY1_OFFSET)) != (ssize_t)sizeof(buf)) {
        perror("pread(copy1)");
        return -1;
    }
    memcpy(c1, buf, sizeof(*c1));
    return 0;
}

static int meta_write_copy(int fd, uint64_t base_lba, int copy_idx, const qguard_meta_t *m)
{
    uint8_t buf[QGUARD_META_BLOCK_SIZE];
    memset(buf, 0, sizeof(buf));
    memcpy(buf, m, sizeof(*m));
    off_t off = (off_t)(base_lba * 512ULL + (copy_idx == 0 ? QGUARD_META_COPY0_OFFSET : QGUARD_META_COPY1_OFFSET));
    if (pwrite(fd, buf, sizeof(buf), off) != (ssize_t)sizeof(buf)) {
        perror("pwrite(meta)");
        return -1;
    }
    if (fsync(fd) != 0) {
        perror("fsync");
    }
    return 0;
}

static int parse_slot(const char *s)
{
    if (!s) return -1;
    if (s[0] == 'A' || s[0] == 'a' || s[0] == '0') return QGUARD_SLOT_A;
    if (s[0] == 'B' || s[0] == 'b' || s[0] == '1') return QGUARD_SLOT_B;
    return -1;
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <status|pet|disarm|commit <A|B>|trial <A|B> [tries] [wdt_sec]>\n", argv[0]);
        return 1;
    }

    const char *cmd = argv[1];
    const char *disk_dev = "/dev/hd0";

    if (strcmp(cmd, "pet") == 0) {
        esb_wdt_t w;
        if (esb_open(&w) != 0) return 1;
        esb_pet(&w);
        printf("[qguard-wdt] Petted i6300esb hardware watchdog\n");
        esb_close(&w);
        return 0;
    }

    if (strcmp(cmd, "disarm") == 0) {
        esb_wdt_t w;
        if (esb_open(&w) != 0) return 1;
        int rc = esb_disarm(&w);
        if (rc == 0) printf("[qguard-wdt] Disarmed i6300esb hardware watchdog\n");
        esb_close(&w);
        return rc != 0 ? 1 : 0;
    }

    int fd = open(disk_dev, strcmp(cmd, "status") == 0 ? O_RDONLY : O_RDWR);
    if (fd < 0) {
        perror("open(/dev/hd0)");
        return 1;
    }

    uint64_t meta_lba = 0;
    if (find_meta_lba(fd, &meta_lba) != 0) {
        close(fd);
        return 1;
    }

    qguard_meta_t c0, c1;
    if (meta_read_both(fd, meta_lba, &c0, &c1) != 0) {
        close(fd);
        return 1;
    }
    int sel = qguard_meta_select(&c0, &c1);

    if (strcmp(cmd, "status") == 0) {
        esb_wdt_t w;
        if (esb_open(&w) == 0) {
            esb_print_status(&w);
            esb_close(&w);
        }
        printf("[qguard-wdt] QGUARD_META @ LBA %llu (authoritative copy=%d)\n",
               (unsigned long long)meta_lba, sel);
        qguard_meta_t *arr[2] = { &c0, &c1 };
        for (int i = 0; i < 2; i++) {
            qguard_meta_t *m = arr[i];
            printf("  copy[%d]: %s seq=%llu active=%c pending=%c state=%s tries=%u wdt=%us rollbacks=%u lbf=0x%x\n",
                   i, qguard_meta_is_valid(m) ? "VALID" : "INVALID",
                   (unsigned long long)m->seq,
                   m->active_slot == QGUARD_SLOT_A ? 'A' : 'B',
                   m->pending_slot == QGUARD_SLOT_A ? 'A' : 'B',
                   state_str(m->state), m->tries_left, m->wdt_timeout_sec,
                   m->rollback_count, m->last_boot_flags);
        }
        close(fd);
        return 0;
    }

    qguard_meta_t cur = (sel == 0) ? c0 : c1;
    if (sel < 0) {
        memset(&cur, 0, sizeof(cur));
        cur.magic = QGUARD_META_MAGIC;
        cur.version = QGUARD_META_VERSION;
        cur.wdt_timeout_sec = QGUARD_DEFAULT_WDT_SEC;
    }
    int target_copy = (sel == 0) ? 1 : 0;

    if (strcmp(cmd, "commit") == 0) {
        int slot = (argc >= 3) ? parse_slot(argv[2]) : -1;
        if (slot < 0) {
            fprintf(stderr, "Usage: %s commit <A|B>\n", argv[0]);
            close(fd);
            return 1;
        }
        /* Always disarm hardware watchdog when committing a healthy slot */
        esb_wdt_t w;
        if (esb_open(&w) == 0) {
            esb_pet(&w);
            esb_disarm(&w);
            esb_close(&w);
        }
        if (cur.state != QGUARD_STATE_CONFIRMED || cur.active_slot != (uint8_t)slot) {
            cur.seq++;
            cur.active_slot = (uint8_t)slot;
            cur.pending_slot = (uint8_t)slot;
            cur.state = QGUARD_STATE_CONFIRMED;
            cur.tries_left = 0;
            cur.crc32 = qguard_meta_compute_crc(&cur);
            if (meta_write_copy(fd, meta_lba, target_copy, &cur) != 0) {
                close(fd);
                return 1;
            }
            printf("[qguard-wdt] COMMITTED Slot %c -> wrote ping-pong copy[%d] seq=%llu (WDT disarmed)\n",
                   slot == QGUARD_SLOT_A ? 'A' : 'B', target_copy, (unsigned long long)cur.seq);
        } else {
            printf("[qguard-wdt] Slot %c already CONFIRMED (seq=%llu, WDT disarmed)\n",
                   slot == QGUARD_SLOT_A ? 'A' : 'B', (unsigned long long)cur.seq);
        }
        close(fd);
        return 0;
    }

    if (strcmp(cmd, "trial") == 0) {
        int slot = (argc >= 3) ? parse_slot(argv[2]) : -1;
        if (slot < 0) {
            fprintf(stderr, "Usage: %s trial <A|B> [tries] [wdt_sec]\n", argv[0]);
            close(fd);
            return 1;
        }
        uint8_t tries = (argc >= 4) ? (uint8_t)atoi(argv[3]) : QGUARD_DEFAULT_TRIES;
        uint32_t wdt = (argc >= 5) ? (uint32_t)atoi(argv[4]) : cur.wdt_timeout_sec;
        if (wdt < QGUARD_MIN_WDT_SEC) wdt = QGUARD_DEFAULT_WDT_SEC;

        cur.seq++;
        cur.pending_slot = (uint8_t)slot;
        cur.state = QGUARD_STATE_TRIAL;
        cur.tries_left = tries;
        cur.wdt_timeout_sec = wdt;
        cur.crc32 = qguard_meta_compute_crc(&cur);
        if (meta_write_copy(fd, meta_lba, target_copy, &cur) != 0) {
            close(fd);
            return 1;
        }
        printf("[qguard-wdt] STAGED TRIAL Slot %c (tries=%u, wdt=%us) -> wrote copy[%d] seq=%llu\n",
               slot == QGUARD_SLOT_A ? 'A' : 'B', tries, wdt, target_copy, (unsigned long long)cur.seq);
        close(fd);
        return 0;
    }

    fprintf(stderr, "Unknown command: %s\n", cmd);
    close(fd);
    return 1;
}
