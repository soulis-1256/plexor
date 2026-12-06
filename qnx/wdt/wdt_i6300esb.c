/*
 * wdt_i6300esb.c - Intel 6300ESB PCI Hardware Watchdog HAL Driver (QNX 8.0)
 *
 * Uses QNX libpci for PCI BDF discovery and BAR0 MMIO mapping, paired with exact
 * 8-bit / 16-bit x86 PCI Configuration Mechanism #1 accesses (<hw/inout.h>) for
 * ESB_CONFIG_REG (0x60) and ESB_LOCK_REG (0x68).
 *
 * Why direct CF8/CFC config I/O is required:
 *   QNX's pci_hw-Intel_x86.so widens pci_device_cfg_rd8/wr8/rd16 to 32-bit DWORD
 *   transactions, which QEMU's hw/watchdog/wdt_i6300esb.c ignores because it checks
 *   strict access widths (len == 2 on 0x60, len == 1 on 0x68). Isolating that quirk
 *   inside this HAL driver keeps the rest of QGuard 100% portable.
 */

#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <hw/inout.h>
#include <pci/pci.h>

#include "qguard_meta.h"
#include "qguard_wdt_hal.h"

/*
 * Serialize libpci attach/detach and two-step 0xCF8/0xCFC x86 PCI config cycles
 * across qguardd's concurrent HTTP workers and /dev/ota resource manager thread.
 */
static pthread_mutex_t g_esb_lock = PTHREAD_MUTEX_INITIALIZER;

struct qguard_wdt_handle {
    pci_bdf_t         bdf;
    pci_devhdl_t      hdl;
    volatile uint8_t *mmio;
    size_t            mmio_len;
};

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

static void esb_cfg_wr16(pci_bdf_t bdf, uint8_t reg, uint16_t val)
{
    out32(0xCF8u, pci_cf8_addr(bdf, reg));
    out16(0xCFCu + (reg & 2u), val);
}

static inline void esb_mmio_wr16(qguard_wdt_t *w, uint32_t off, uint16_t val)
{
    *(volatile uint16_t *)(w->mmio + off) = val;
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
}

static inline uint16_t esb_mmio_rd16(qguard_wdt_t *w, uint32_t off)
{
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
    return *(volatile uint16_t *)(w->mmio + off);
}

static inline void esb_mmio_wr32(qguard_wdt_t *w, uint32_t off, uint32_t val)
{
    *(volatile uint32_t *)(w->mmio + off) = val;
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
}

static void esb_unlock(qguard_wdt_t *w)
{
    esb_mmio_wr16(w, I6300ESB_MMIO_RELOAD, I6300ESB_UNLOCK1);
    esb_mmio_wr16(w, I6300ESB_MMIO_RELOAD, I6300ESB_UNLOCK2);
}

static int i6300esb_open(qguard_wdt_t **out_handle)
{
    if (!out_handle) {
        errno = EINVAL;
        return -1;
    }

    pthread_mutex_lock(&g_esb_lock);

    if (ThreadCtl(_NTO_TCTL_IO_PRIV, 0) == -1) {
        int saved = errno;
        pthread_mutex_unlock(&g_esb_lock);
        errno = saved;
        return -1;
    }

    pci_bdf_t bdf = pci_device_find(0, I6300ESB_PCI_VID, I6300ESB_PCI_DID, PCI_CCODE_ANY);
    if (bdf == PCI_BDF_NONE) {
        pthread_mutex_unlock(&g_esb_lock);
        errno = ENODEV;
        return -1;
    }

    pci_err_t err = PCI_ERR_OK;
    pci_devhdl_t hdl = pci_device_attach(bdf, pci_attachFlags_DEFAULT, &err);
    if (!hdl) {
        pthread_mutex_unlock(&g_esb_lock);
        errno = EIO;
        return -1;
    }

    pci_ba_t ba[6];
    int_t nba = 6;
    err = pci_device_read_ba(hdl, &nba, ba, pci_reqType_e_UNSPECIFIED);
    if (err != PCI_ERR_OK || nba < 1) {
        pci_device_detach(hdl);
        pthread_mutex_unlock(&g_esb_lock);
        errno = EIO;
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
        pci_device_detach(hdl);
        pthread_mutex_unlock(&g_esb_lock);
        errno = ENODEV;
        return -1;
    }
    if (sz < 0x1000u) sz = 0x1000u;

    void *ptr = mmap_device_memory(NULL, sz, PROT_READ | PROT_WRITE | PROT_NOCACHE, 0, phys);
    if (ptr == MAP_FAILED) {
        int saved = errno;
        pci_device_detach(hdl);
        pthread_mutex_unlock(&g_esb_lock);
        errno = saved;
        return -1;
    }

    qguard_wdt_t *w = (qguard_wdt_t *)calloc(1, sizeof(*w));
    if (!w) {
        int saved = errno;
        munmap_device_memory(ptr, sz);
        pci_device_detach(hdl);
        pthread_mutex_unlock(&g_esb_lock);
        errno = saved;
        return -1;
    }

    w->bdf = bdf;
    w->hdl = hdl;
    w->mmio = (volatile uint8_t *)ptr;
    w->mmio_len = sz;
    *out_handle = w;
    return 0;
}

static int i6300esb_arm(qguard_wdt_t *w, uint32_t timeout_sec)
{
    if (!w) {
        errno = EINVAL;
        return -1;
    }

    uint32_t preload = qguard_i6300esb_preload_for_sec(timeout_sec);

    /* Disable first so the 0 -> 1 enable transition starts cleanly at stage 1 */
    esb_cfg_wr8(w->bdf, I6300ESB_LOCK_REG, 0x00u);
    esb_cfg_wr16(w->bdf, I6300ESB_CONFIG_REG, I6300ESB_CFG_INT_NONE);

    esb_unlock(w);
    esb_mmio_wr32(w, I6300ESB_MMIO_TIMER1, preload);
    esb_unlock(w);
    esb_mmio_wr32(w, I6300ESB_MMIO_TIMER2, preload);

    esb_cfg_wr8(w->bdf, I6300ESB_LOCK_REG, I6300ESB_LOCK_ENABLE);

    /* Verify hardware accepted the enable bit */
    if ((esb_cfg_rd8(w->bdf, I6300ESB_LOCK_REG) & I6300ESB_LOCK_ENABLE) == 0) {
        errno = EIO;
        return -1;
    }

    esb_unlock(w);
    esb_mmio_wr16(w, I6300ESB_MMIO_RELOAD, I6300ESB_RELOAD_BIT);
    return 0;
}

static int i6300esb_pet(qguard_wdt_t *w)
{
    if (!w) {
        errno = EINVAL;
        return -1;
    }
    esb_unlock(w);
    esb_mmio_wr16(w, I6300ESB_MMIO_RELOAD, I6300ESB_RELOAD_BIT);
    return 0;
}

static int i6300esb_disarm(qguard_wdt_t *w)
{
    if (!w) {
        errno = EINVAL;
        return -1;
    }
    esb_cfg_wr8(w->bdf, I6300ESB_LOCK_REG, 0x00u);
    uint8_t verify = esb_cfg_rd8(w->bdf, I6300ESB_LOCK_REG);
    if ((verify & I6300ESB_LOCK_ENABLE) != 0) {
        errno = EBUSY;
        return -1;
    }
    return 0;
}

static int i6300esb_get_info(qguard_wdt_t *w, qguard_wdt_info_t *out)
{
    if (!w || !out) {
        errno = EINVAL;
        return -1;
    }
    uint16_t cfg = esb_cfg_rd16(w->bdf, I6300ESB_CONFIG_REG);
    uint8_t lock = esb_cfg_rd8(w->bdf, I6300ESB_LOCK_REG);
    uint16_t reload = esb_mmio_rd16(w, I6300ESB_MMIO_RELOAD);

    out->driver_name = "i6300esb";
    out->enabled = (lock & I6300ESB_LOCK_ENABLE) ? 1u : 0u;
    out->locked = (lock & I6300ESB_LOCK_LOCKED) ? 1u : 0u;
    out->reboot_enabled = (cfg & I6300ESB_CFG_REBOOT_DIS) ? 0u : 1u;
    out->prev_wdt_reset = (reload & (I6300ESB_TIMEOUT_BIT | I6300ESB_TIMEOUT_BIT_ALT)) ? 1u : 0u;
    out->raw_config = cfg;
    out->raw_status = ((uint32_t)reload << 16) | lock;
    return 0;
}

static void i6300esb_close(qguard_wdt_t *w)
{
    if (!w) return;
    if (w->mmio) {
        munmap_device_memory((void *)w->mmio, w->mmio_len);
    }
    if (w->hdl) {
        pci_device_detach(w->hdl);
    }
    free(w);
    pthread_mutex_unlock(&g_esb_lock);
}

const qguard_wdt_ops_t qguard_wdt_i6300esb_ops = {
    .name     = "i6300esb",
    .open     = i6300esb_open,
    .arm      = i6300esb_arm,
    .pet      = i6300esb_pet,
    .disarm   = i6300esb_disarm,
    .get_info = i6300esb_get_info,
    .close    = i6300esb_close,
};

int qguard_wdt_open_default(const qguard_wdt_ops_t **out_ops, qguard_wdt_t **out_handle)
{
    if (!out_ops || !out_handle) {
        errno = EINVAL;
        return -1;
    }
    if (qguard_wdt_i6300esb_ops.open(out_handle) == 0) {
        *out_ops = &qguard_wdt_i6300esb_ops;
        return 0;
    }
    return -1;
}
