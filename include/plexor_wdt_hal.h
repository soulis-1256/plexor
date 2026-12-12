/*
 * plexor_wdt_hal.h - Pluggable Hardware Watchdog HAL for Plexor (QNX 8.0)
 *
 * Decouples all platform-independent Plexor services (plexor-wdt, plexord,
 * plexor-verify) from specific watchdog silicon. Adding a new board driver
 * (Intel TCO, AMD SP5100, BCM2712, IMX WDOG) requires only implementing
 * plexor_wdt_ops_t without touching the OTA core.
 */

#ifndef PLEXOR_WDT_HAL_H
#define PLEXOR_WDT_HAL_H

#include <stdint.h>

typedef struct {
    const char *driver_name;
    uint8_t     enabled;         /* 1 if hardware watchdog timer is active */
    uint8_t     locked;          /* 1 if watchdog config is locked until reset */
    uint8_t     reboot_enabled;  /* 1 if timeout triggers a hardware reset */
    uint8_t     prev_wdt_reset;  /* 1 if hardware latched a previous WDT reset */
    uint32_t    raw_config;      /* Driver-specific raw config register snapshot */
    uint32_t    raw_status;      /* Driver-specific raw lock/status snapshot */
} plexor_wdt_info_t;

typedef struct plexor_wdt_handle plexor_wdt_t;

typedef struct {
    const char *name;
    int  (*open)(plexor_wdt_t **out_handle);
    int  (*arm)(plexor_wdt_t *handle, uint32_t timeout_sec);
    int  (*pet)(plexor_wdt_t *handle);
    int  (*disarm)(plexor_wdt_t *handle);
    int  (*get_info)(plexor_wdt_t *handle, plexor_wdt_info_t *out_info);
    void (*close)(plexor_wdt_t *handle);
} plexor_wdt_ops_t;

/* Reference x86_64 PCI hardware watchdog driver (Intel 6300ESB / QEMU i6300esb) */
extern const plexor_wdt_ops_t plexor_wdt_i6300esb_ops;

/* Probe and open the first available hardware watchdog driver on this platform */
int plexor_wdt_open_default(const plexor_wdt_ops_t **out_ops, plexor_wdt_t **out_handle);

#endif /* PLEXOR_WDT_HAL_H */
