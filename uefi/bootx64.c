/*
 * bootx64.c - Plexor Freestanding UEFI A/B Slot Switcher for QNX 8.0
 *
 * Responsibilities:
 *   1. Locate Intel 6300ESB PCI hardware watchdog (8086:25AB) and check/clear
 *      whether the previous boot ended via hardware watchdog reset.
 *   2. Locate raw GPT partition PLEXOR_META by unique partition GUID.
 *   3. Read dual ping-pong metadata blocks (Copy 0 @ LBA 0, Copy 1 @ LBA 8),
 *      validating magic, version, bounds, and IEEE CRC32.
 *   4. Execute A/B state transition (trial decrement or automatic rollback),
 *      updating ONLY the older ping-pong copy + flushing disk blocks.
 *   5. Arm i6300esb hardware watchdog BEFORE LoadImage/StartImage on trial boots.
 *   6. Read the target QNX 8.0 UEFI IFS directly from raw GPT partition IFS_A or IFS_B
 *      (zero FAT32 ESP writes during OTA), validate its PE32+ header, and chainload it.
 */

#include "efi_min.h"
#include "plexor_meta.h"

/* Freestanding memory helpers (clang may emit calls to memcpy/memset) */
void *memset(void *dst, int c, size_t n)
{
    uint8_t *p = (uint8_t *)dst;
    for (size_t i = 0; i < n; i++) p[i] = (uint8_t)c;
    return dst;
}

void *memcpy(void *dst, const void *src, size_t n)
{
    uint8_t *d = (uint8_t *)dst;
    const uint8_t *s = (const uint8_t *)src;
    for (size_t i = 0; i < n; i++) d[i] = s[i];
    return dst;
}

static int mem_eq(const void *a, const void *b, size_t n)
{
    const uint8_t *pa = (const uint8_t *)a;
    const uint8_t *pb = (const uint8_t *)b;
    for (size_t i = 0; i < n; i++) {
        if (pa[i] != pb[i]) return 0;
    }
    return 1;
}

static uint16_t rd_le16(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t rd_le32(const uint8_t *p)
{
    return (uint32_t)p[0]
         | ((uint32_t)p[1] << 8)
         | ((uint32_t)p[2] << 16)
         | ((uint32_t)p[3] << 24);
}

static uint64_t rd_le64(const uint8_t *p)
{
    return (uint64_t)rd_le32(p) | ((uint64_t)rd_le32(p + 4) << 32);
}

/* Console logging helpers (ASCII -> UTF-16LE ConOut) */
static EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL *gConOut = NULL;

static void puts_ascii(const char *s)
{
    CHAR16 buf[128];
    size_t idx = 0;
    if (!gConOut || !s) return;
    while (*s) {
        if (*s == '\n') {
            if (idx >= 125) {
                buf[idx] = 0;
                gConOut->OutputString(gConOut, buf);
                idx = 0;
            }
            buf[idx++] = L'\r';
            buf[idx++] = L'\n';
        } else {
            if (idx >= 126) {
                buf[idx] = 0;
                gConOut->OutputString(gConOut, buf);
                idx = 0;
            }
            buf[idx++] = (CHAR16)(uint8_t)(*s);
        }
        s++;
    }
    if (idx > 0) {
        buf[idx] = 0;
        gConOut->OutputString(gConOut, buf);
    }
}

static void put_u64(uint64_t val)
{
    char tmp[32];
    int i = 0;
    if (val == 0) {
        puts_ascii("0");
        return;
    }
    while (val > 0 && i < 30) {
        tmp[i++] = (char)('0' + (val % 10u));
        val /= 10u;
    }
    char out[32];
    for (int j = 0; j < i; j++) out[j] = tmp[i - 1 - j];
    out[i] = '\0';
    puts_ascii(out);
}

static void put_hex64(uint64_t val)
{
    static const char hex[] = "0123456789ABCDEF";
    char out[19];
    out[0] = '0';
    out[1] = 'x';
    for (int i = 0; i < 16; i++) {
        out[2 + i] = hex[(val >> (60 - i * 4)) & 0xFu];
    }
    out[18] = '\0';
    puts_ascii(out);
}

/* ---------- Intel 6300ESB PCI Watchdog Driver (UEFI PCI I/O) ---------- */

static EFI_PCI_IO_PROTOCOL *find_i6300esb(EFI_BOOT_SERVICES *bs)
{
    EFI_HANDLE *handles = NULL;
    UINTN count = 0;
    EFI_STATUS st = bs->LocateHandleBuffer(
        ByProtocol, &gEfiPciIoProtocolGuid, NULL, &count, &handles
    );
    if (EFI_ERROR(st) || !handles) return NULL;

    EFI_PCI_IO_PROTOCOL *found = NULL;
    for (UINTN i = 0; i < count; i++) {
        EFI_PCI_IO_PROTOCOL *pci = NULL;
        if (EFI_ERROR(bs->HandleProtocol(handles[i], &gEfiPciIoProtocolGuid, (void **)&pci))) {
            continue;
        }
        UINT16 ids[2] = { 0, 0 };
        if (EFI_ERROR(pci->Pci.Read(pci, EfiPciIoWidthUint16, 0x00, 2, ids))) {
            continue;
        }
        if (ids[0] == I6300ESB_PCI_VID && ids[1] == I6300ESB_PCI_DID) {
            /* The watchdog uses BAR0 only. No DMA or bus mastering needed. */
            UINT16 cmd = 0;
            if (EFI_ERROR(pci->Attributes(pci, EfiPciIoAttributeOperationEnable,
                                          EFI_PCI_IO_ATTRIBUTE_MEMORY, NULL)) ||
                EFI_ERROR(pci->Pci.Read(pci, EfiPciIoWidthUint16, I6300ESB_PCI_CMD_REG, 1, &cmd)) ||
                !(cmd & I6300ESB_PCI_CMD_MEM)) {
                continue;
            }
            found = pci;
            break;
        }
    }
    bs->FreePool(handles);
    return found;
}

static int i6300esb_unlock(EFI_PCI_IO_PROTOCOL *pci)
{
    UINT16 u1 = I6300ESB_UNLOCK1;
    UINT16 u2 = I6300ESB_UNLOCK2;
    return EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &u1)) ||
           EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &u2));
}

static int i6300esb_check_and_clear_prev_reset(EFI_PCI_IO_PROTOCOL *pci)
{
    if (!pci) return 0;
    UINT16 val = 0;
    if (EFI_ERROR(pci->Mem.Read(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &val))) {
        return 0;
    }
    if ((val & (I6300ESB_TIMEOUT_BIT | I6300ESB_TIMEOUT_BIT_ALT)) != 0) {
        UINT16 clr = I6300ESB_TIMEOUT_BIT;
        if (i6300esb_unlock(pci) ||
            EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &clr))) {
            puts_ascii("[PLEXOR-UEFI] WARNING: Could not clear previous watchdog reset flag\n");
        }
        return 1;
    }
    return 0;
}

static int i6300esb_arm(EFI_PCI_IO_PROTOCOL *pci, uint32_t timeout_sec)
{
    if (!pci) return -1;

    uint32_t preload = plexor_i6300esb_preload_for_sec(timeout_sec);

    /* Ensure disabled first so 0 -> 1 transition cleanly starts stage 1 */
    UINT8 lock_dis = 0x00;
    if (EFI_ERROR(pci->Pci.Write(pci, EfiPciIoWidthUint8, I6300ESB_LOCK_REG, 1, &lock_dis))) return -1;

    /* Config: reboot enabled (bit 5 = 0), 1 kHz scale (bit 2 = 0), int none (0x3) */
    UINT16 cfg = I6300ESB_CFG_INT_NONE;
    if (EFI_ERROR(pci->Pci.Write(pci, EfiPciIoWidthUint16, I6300ESB_CONFIG_REG, 1, &cfg))) {
        return -1;
    }

    /* Program stage 1 & stage 2 20-bit preload counters */
    UINT32 p = preload;
    if (i6300esb_unlock(pci) ||
        EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint32, 0, I6300ESB_MMIO_TIMER1, 1, &p))) {
        return -1;
    }
    if (i6300esb_unlock(pci) ||
        EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint32, 0, I6300ESB_MMIO_TIMER2, 1, &p))) {
        return -1;
    }

    /* Enable watchdog without setting LOCK so healthy QNX userspace can disarm after checks */
    UINT8 lock_en = I6300ESB_LOCK_ENABLE;
    if (EFI_ERROR(pci->Pci.Write(pci, EfiPciIoWidthUint8, I6300ESB_LOCK_REG, 1, &lock_en))) {
        return -1;
    }

    UINT16 reload = I6300ESB_RELOAD_BIT;
    UINT8 lock = 0;
    if (i6300esb_unlock(pci) ||
        EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &reload)) ||
        EFI_ERROR(pci->Pci.Read(pci, EfiPciIoWidthUint8, I6300ESB_LOCK_REG, 1, &lock)) ||
        EFI_ERROR(pci->Pci.Read(pci, EfiPciIoWidthUint16, I6300ESB_CONFIG_REG, 1, &cfg)) ||
        !(lock & I6300ESB_LOCK_ENABLE) || (lock & I6300ESB_LOCK_LOCKED) ||
        (cfg & I6300ESB_CFG_REBOOT_DIS)) {
        return -1;
    }
    return 0;
}

/* ---------- GPT Partition Discovery (Unique Partition GUID) ---------- */

static uint16_t dp_node_len(const EFI_DEVICE_PATH_PROTOCOL *dp)
{
    return (uint16_t)dp->Length[0] | ((uint16_t)dp->Length[1] << 8);
}

static EFI_BLOCK_IO_PROTOCOL *find_gpt_partition_by_guid(
    EFI_BOOT_SERVICES *bs,
    const uint8_t target_guid[16],
    EFI_DEVICE_PATH_PROTOCOL **out_dp
)
{
    EFI_HANDLE *handles = NULL;
    UINTN count = 0;

    if (out_dp) *out_dp = NULL;

    EFI_STATUS st = bs->LocateHandleBuffer(
        ByProtocol, &gEfiBlockIoProtocolGuid, NULL, &count, &handles
    );
    if (EFI_ERROR(st) || !handles) return NULL;

    EFI_BLOCK_IO_PROTOCOL *found = NULL;
    for (UINTN i = 0; i < count; i++) {
        EFI_BLOCK_IO_PROTOCOL *bio = NULL;
        if (EFI_ERROR(bs->HandleProtocol(handles[i], &gEfiBlockIoProtocolGuid, (void **)&bio))) {
            continue;
        }
        if (!bio || !bio->Media || !bio->Media->MediaPresent || !bio->Media->LogicalPartition) {
            continue;
        }

        EFI_DEVICE_PATH_PROTOCOL *dp = NULL;
        if (EFI_ERROR(bs->HandleProtocol(handles[i], &gEfiDevicePathProtocolGuid, (void **)&dp)) || !dp) {
            continue;
        }

        const EFI_DEVICE_PATH_PROTOCOL *cur = dp;
        while (cur->Type != END_DEVICE_PATH_TYPE) {
            uint16_t len = dp_node_len(cur);
            if (len < 4) break;
            if (cur->Type == MEDIA_DEVICE_PATH && cur->SubType == MEDIA_HARDDRIVE_DP &&
                len >= sizeof(HARDDRIVE_DEVICE_PATH)) {
                const HARDDRIVE_DEVICE_PATH *hd = (const HARDDRIVE_DEVICE_PATH *)cur;
                if (hd->MBRType == 0x02 && hd->SignatureType == 0x02 &&
                    mem_eq(hd->Signature, target_guid, 16)) {
                    found = bio;
                    if (out_dp) *out_dp = dp;
                    break;
                }
            }
            cur = (const EFI_DEVICE_PATH_PROTOCOL *)((const uint8_t *)cur + len);
        }
        if (found) break;
    }

    bs->FreePool(handles);
    return found;
}

/* ---------- Ping-Pong PLEXOR_META Block I/O ---------- */

static EFI_STATUS meta_read_copy(EFI_BLOCK_IO_PROTOCOL *bio, int copy_idx, plexor_meta_t *out, uint8_t *io_buf)
{
    UINT32 bs_bytes = bio->Media->BlockSize;
    if (bs_bytes == 0 || (PLEXOR_META_BLOCK_SIZE % bs_bytes) != 0) {
        return EFI_UNSUPPORTED;
    }
    EFI_LBA lba = (copy_idx == 0) ? (PLEXOR_META_COPY0_OFFSET / bs_bytes)
                                  : (PLEXOR_META_COPY1_OFFSET / bs_bytes);
    EFI_STATUS st = bio->ReadBlocks(bio, bio->Media->MediaId, lba, PLEXOR_META_BLOCK_SIZE, io_buf);
    if (EFI_ERROR(st)) return st;
    memcpy(out, io_buf, sizeof(plexor_meta_t));
    return EFI_SUCCESS;
}

static EFI_STATUS meta_write_copy(EFI_BLOCK_IO_PROTOCOL *bio, int copy_idx, const plexor_meta_t *in, uint8_t *io_buf)
{
    UINT32 bs_bytes = bio->Media->BlockSize;
    if (bs_bytes == 0 || (PLEXOR_META_BLOCK_SIZE % bs_bytes) != 0) {
        return EFI_UNSUPPORTED;
    }
    EFI_LBA lba = (copy_idx == 0) ? (PLEXOR_META_COPY0_OFFSET / bs_bytes)
                                  : (PLEXOR_META_COPY1_OFFSET / bs_bytes);
    memset(io_buf, 0, PLEXOR_META_BLOCK_SIZE);
    memcpy(io_buf, in, sizeof(plexor_meta_t));
    EFI_STATUS st = bio->WriteBlocks(bio, bio->Media->MediaId, lba, PLEXOR_META_BLOCK_SIZE, io_buf);
    if (EFI_ERROR(st)) return st;
    if (!bio->FlushBlocks) return EFI_UNSUPPORTED;
    st = bio->FlushBlocks(bio);
    if (EFI_ERROR(st)) return st;

    /* QNX independently reads the record to pick ROOT. Never boot an IFS
     * unless the exact state it depends on can also be read back. */
    plexor_meta_t check;
    st = meta_read_copy(bio, copy_idx, &check, io_buf);
    if (EFI_ERROR(st)) return st;
    return mem_eq(&check, in, sizeof(check)) ? EFI_SUCCESS : EFI_LOAD_ERROR;
}

static EFI_STATUS persist_transition(EFI_BLOCK_IO_PROTOCOL *bio, int *active_copy,
                                     plexor_meta_t *meta, uint8_t *io_buf)
{
    if (meta->seq == UINT64_MAX) return EFI_LOAD_ERROR;
    int next = 1 - *active_copy;
    meta->seq++;
    meta->crc32 = plexor_meta_compute_crc(meta);
    EFI_STATUS st = meta_write_copy(bio, next, meta, io_buf);
    if (EFI_ERROR(st)) return st;
    *active_copy = next;
    puts_ascii("[PLEXOR-UEFI] Wrote ping-pong copy ");
    put_u64((uint64_t)next);
    puts_ascii(" seq=");
    put_u64(meta->seq);
    puts_ascii(" OK\n");
    return EFI_SUCCESS;
}

/* ---------- Raw GPT IFS_A / IFS_B PE32+ Validation & Loading ---------- */

typedef struct {
    uint64_t image_base;
    uint32_t size_of_image;
    uint32_t raw_file_end;
} pe32p_info_t;

/* Validate minimal PE32+ x86_64 header in first 4 KiB of raw IFS partition */
static int inspect_pe32p_header(const uint8_t hdr[4096], pe32p_info_t *out)
{
    if (hdr[0] != 'M' || hdr[1] != 'Z') return -1;

    uint32_t pe_off = rd_le32(hdr + 0x3C);
    if (pe_off < 0x40u || pe_off > 4096u - 264u) return -1;
    if (rd_le32(hdr + pe_off) != 0x00004550u) return -1; /* "PE\0\0" */

    const uint8_t *coff = hdr + pe_off + 4u;
    uint16_t machine = rd_le16(coff + 0u);
    uint16_t num_sections = rd_le16(coff + 2u);
    uint16_t opt_hdr_size = rd_le16(coff + 16u);
    if (machine != 0x8664u || num_sections == 0u || opt_hdr_size < 112u) return -1;

    uint32_t opt_off = pe_off + 24u;
    uint32_t sec_off = opt_off + opt_hdr_size;
    if (sec_off > 4096u || (uint32_t)num_sections * 40u > 4096u - sec_off) return -1;

    const uint8_t *opt = hdr + opt_off;
    if (rd_le16(opt + 0u) != 0x020Bu) return -1; /* PE32+ magic */

    uint64_t image_base = rd_le64(opt + 24u);
    uint32_t size_of_image = rd_le32(opt + 56u);
    uint32_t size_of_headers = rd_le32(opt + 60u);
    if (size_of_image < 4096u || size_of_headers < 512u) return -1;

    uint32_t raw_end = size_of_headers;
    for (uint16_t i = 0; i < num_sections; i++) {
        const uint8_t *s = hdr + sec_off + (uint32_t)i * 40u;
        uint32_t raw_size = rd_le32(s + 16u);
        uint32_t raw_ptr = rd_le32(s + 20u);
        if (raw_size > 0u) {
            uint64_t end = (uint64_t)raw_ptr + (uint64_t)raw_size;
            if (end > 0xFFFFFFFFULL) return -1;
            if ((uint32_t)end > raw_end) {
                raw_end = (uint32_t)end;
            }
        }
    }

    out->image_base = image_base;
    out->size_of_image = size_of_image;
    out->raw_file_end = raw_end;
    return 0;
}

static int ranges_overlap(uint64_t a_start, uint64_t a_len, uint64_t b_start, uint64_t b_len)
{
    uint64_t a_end = a_start + a_len;
    uint64_t b_end = b_start + b_len;
    return (a_start < b_end) && (b_start < a_end);
}

static EFI_STATUS load_raw_ifs_partition(
    EFI_BOOT_SERVICES *bs,
    EFI_BLOCK_IO_PROTOCOL *bio,
    uint32_t expected_size,
    EFI_PHYSICAL_ADDRESS *out_phys,
    UINTN *out_pages,
    UINTN *out_img_size
)
{
    UINT32 bs_bytes = bio->Media->BlockSize;
    if (bs_bytes == 0 || (4096u % bs_bytes) != 0) {
        return EFI_UNSUPPORTED;
    }

    uint64_t part_bytes = (bio->Media->LastBlock + 1ULL) * (uint64_t)bs_bytes;

    /* Read first 4 KiB to inspect and validate the PE32+ QNX UEFI IFS header */
    uint8_t *hdr_buf = NULL;
    EFI_STATUS st = bs->AllocatePool(EfiLoaderData, 4096u, (void **)&hdr_buf);
    if (EFI_ERROR(st) || !hdr_buf) return EFI_OUT_OF_RESOURCES;

    st = bio->ReadBlocks(bio, bio->Media->MediaId, 0, 4096u, hdr_buf);
    if (EFI_ERROR(st)) {
        bs->FreePool(hdr_buf);
        return st;
    }

    pe32p_info_t pe;
    int pe_ok = inspect_pe32p_header(hdr_buf, &pe);
    bs->FreePool(hdr_buf);
    if (pe_ok != 0) {
        puts_ascii("[PLEXOR-UEFI] ERROR: Raw IFS partition does not contain a valid PE32+ x86_64 image!\n");
        return EFI_LOAD_ERROR;
    }

    uint64_t img_size = pe.raw_file_end;
    if (expected_size != 0u) {
        if (expected_size < pe.raw_file_end || (uint64_t)expected_size > part_bytes) {
            puts_ascii("[PLEXOR-UEFI] ERROR: Recorded IFS size does not match PE32+ header bounds!\n");
            return EFI_LOAD_ERROR;
        }
        img_size = expected_size;
    }
    if (img_size < 4096u || img_size > part_bytes) {
        puts_ascii("[PLEXOR-UEFI] ERROR: Raw IFS size exceeds partition bounds!\n");
        return EFI_LOAD_ERROR;
    }

    uint64_t aligned_bytes = (img_size + (uint64_t)bs_bytes - 1ULL) & ~((uint64_t)bs_bytes - 1ULL);
    UINTN pages = (UINTN)((aligned_bytes + EFI_PAGE_SIZE - 1ULL) / EFI_PAGE_SIZE);

    /*
     * Allocate page-aligned SourceBuffer for LoadImage.
     * QNX UEFI IFS images have IMAGE_FILE_RELOCS_STRIPPED at fixed ImageBase (e.g. 0x4000000),
     * so verify our staging buffer does not collide with [ImageBase, ImageBase + SizeOfImage).
     */
    EFI_PHYSICAL_ADDRESS phys = 0;
    st = bs->AllocatePages(AllocateAnyPages, EfiLoaderData, pages, &phys);
    if (EFI_ERROR(st)) return st;

    if (ranges_overlap(phys, (uint64_t)pages * EFI_PAGE_SIZE, pe.image_base, pe.size_of_image)) {
        EFI_PHYSICAL_ADDRESS alt = 0;
        st = bs->AllocatePages(AllocateAnyPages, EfiLoaderData, pages, &alt);
        bs->FreePages(phys, pages);
        if (EFI_ERROR(st) ||
            ranges_overlap(alt, (uint64_t)pages * EFI_PAGE_SIZE, pe.image_base, pe.size_of_image)) {
            if (!EFI_ERROR(st)) bs->FreePages(alt, pages);
            puts_ascii("[PLEXOR-UEFI] ERROR: Staging buffer collided with fixed QNX ImageBase!\n");
            return EFI_OUT_OF_RESOURCES;
        }
        phys = alt;
    }

    /* Read raw partition in 1 MiB chunks for firmware BlockIo reliability */
    uint8_t *dst = (uint8_t *)(uintptr_t)phys;
    uint64_t done = 0;
    const uint64_t chunk_max = 1024ULL * 1024ULL;
    while (done < aligned_bytes) {
        uint64_t rem = aligned_bytes - done;
        uint64_t chunk = (rem > chunk_max) ? chunk_max : rem;
        EFI_LBA lba = done / (uint64_t)bs_bytes;
        st = bio->ReadBlocks(bio, bio->Media->MediaId, lba, (UINTN)chunk, dst + done);
        if (EFI_ERROR(st)) {
            bs->FreePages(phys, pages);
            return st;
        }
        done += chunk;
    }

    puts_ascii("[PLEXOR-UEFI] Loaded raw IFS PE32+ size=");
    put_u64(img_size);
    puts_ascii(" ImageBase=");
    put_hex64(pe.image_base);
    puts_ascii(" buf=");
    put_hex64(phys);
    puts_ascii("\n");

    *out_phys = phys;
    *out_pages = pages;
    *out_img_size = (UINTN)img_size;
    return EFI_SUCCESS;
}

static void halt_for_watchdog_if_armed(EFI_BOOT_SERVICES *bs, int arm_watchdog)
{
    if (arm_watchdog) {
        puts_ascii("[PLEXOR-UEFI] Halting for hardware watchdog reset -> automatic rollback...\n");
        for (;;) {
            bs->Stall(500000);
        }
    }
}

/* ---------- Entry Point ---------- */

EFI_STATUS EFIAPI efi_main(EFI_HANDLE ImageHandle, EFI_SYSTEM_TABLE *SystemTable)
{
    EFI_BOOT_SERVICES *bs = SystemTable->BootServices;
    gConOut = SystemTable->ConOut;

    puts_ascii("\n========================================================\n");
    puts_ascii("[PLEXOR-UEFI] QNX 8.0 A/B Boot Switcher v0.2 (Raw IFS)\n");
    puts_ascii("========================================================\n");

    /* 1. Locate Intel 6300ESB PCI hardware watchdog */
    EFI_PCI_IO_PROTOCOL *wdt_pci = find_i6300esb(bs);
    int prev_wdt_reset = 0;
    if (wdt_pci) {
        prev_wdt_reset = i6300esb_check_and_clear_prev_reset(wdt_pci);
        puts_ascii("[PLEXOR-UEFI] i6300esb PCI watchdog detected (8086:25AB)");
        if (prev_wdt_reset) {
            puts_ascii(" [PREVIOUS BOOT TRIGGERED WDT RESET!]");
        }
        puts_ascii("\n");
    } else {
        puts_ascii("[PLEXOR-UEFI] WARNING: i6300esb PCI watchdog not found!\n");
    }

    /* 2. Allocate 4 KiB scratch buffer for ping-pong Block I/O */
    uint8_t *io_buf = NULL;
    if (EFI_ERROR(bs->AllocatePool(EfiLoaderData, PLEXOR_META_BLOCK_SIZE, (void **)&io_buf)) || !io_buf) {
        puts_ascii("[PLEXOR-UEFI] FATAL: AllocatePool failed\n");
        return EFI_LOAD_ERROR;
    }

    /* 3. Locate raw GPT PLEXOR_META partition & read both ping-pong copies */
    static const uint8_t meta_guid[16] = PLEXOR_META_PART_GUID_BYTES;
    EFI_BLOCK_IO_PROTOCOL *meta_bio = find_gpt_partition_by_guid(bs, meta_guid, NULL);

    plexor_meta_t c0, c1;
    /* A failed read could hide a newer record that QNX will see. A readable
     * but torn record, in contrast, is rejected by both CRC checks. */
    if (!meta_bio ||
        EFI_ERROR(meta_read_copy(meta_bio, 0, &c0, io_buf)) ||
        EFI_ERROR(meta_read_copy(meta_bio, 1, &c1, io_buf))) {
        puts_ascii("[PLEXOR-UEFI] RECOVERY REQUIRED: boot metadata unavailable\n");
        bs->FreePool(io_buf);
        return EFI_LOAD_ERROR;
    }
    int active_copy = plexor_meta_select(&c0, &c1);
    puts_ascii("[PLEXOR-UEFI] PLEXOR_META partition found (copy0=");
    puts_ascii(plexor_meta_is_valid(&c0) ? "OK" : "BAD");
    puts_ascii(" seq=");
    put_u64(c0.seq);
    puts_ascii(", copy1=");
    puts_ascii(plexor_meta_is_valid(&c1) ? "OK" : "BAD");
    puts_ascii(" seq=");
    put_u64(c1.seq);
    puts_ascii(")\n");
    if (active_copy < 0) {
        puts_ascii("[PLEXOR-UEFI] RECOVERY REQUIRED: no valid boot metadata\n");
        bs->FreePool(io_buf);
        return EFI_LOAD_ERROR;
    }
    plexor_meta_t meta = active_copy == 0 ? c0 : c1;

    /* 4. Execute A/B state transition */
    uint8_t target_slot = meta.active_slot;
    int arm_watchdog = 0;
    int dirty = 0;

    if (meta.state == PLEXOR_STATE_TRIAL) {
        if (meta.tries_left > 0) {
            meta.tries_left--;
            meta.last_boot_flags = PLEXOR_LBF_TRIAL_BOOT | (prev_wdt_reset ? PLEXOR_LBF_WDT_RESET_SEEN : 0u);
            target_slot = meta.pending_slot;
            arm_watchdog = 1;
            dirty = 1;
            puts_ascii("[PLEXOR-UEFI] STATE=TRIAL -> booting Slot ");
            puts_ascii(target_slot == PLEXOR_SLOT_A ? "A" : "B");
            puts_ascii(" (tries_left now=");
            put_u64(meta.tries_left);
            puts_ascii(", wdt=");
            put_u64(meta.wdt_timeout_sec);
            puts_ascii("s)\n");
        } else {
            /* All trial attempts exhausted -> automatic rollback to confirmed active_slot */
            meta.state = PLEXOR_STATE_ROLLBACK;
            meta.rollback_count++;
            meta.last_boot_flags = PLEXOR_LBF_ROLLBACK_EVENT | (prev_wdt_reset ? PLEXOR_LBF_WDT_RESET_SEEN : 0u);
            target_slot = meta.active_slot;
            dirty = 1;
            puts_ascii("[PLEXOR-UEFI] *** TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT ");
            puts_ascii(target_slot == PLEXOR_SLOT_A ? "A" : "B");
            puts_ascii(" (rollback_count=");
            put_u64(meta.rollback_count);
            puts_ascii(") ***\n");
        }
    } else {
        target_slot = meta.active_slot;
        if (meta.flags & PLEXOR_FLAG_ALWAYS_WDT) {
            arm_watchdog = 1;
        }
        puts_ascii("[PLEXOR-UEFI] STATE=");
        puts_ascii(meta.state == PLEXOR_STATE_CONFIRMED ? "CONFIRMED" : "ROLLBACK");
        puts_ascii(" -> booting Slot ");
        puts_ascii(target_slot == PLEXOR_SLOT_A ? "A" : "B");
        puts_ascii(" (seq=");
        put_u64(meta.seq);
        puts_ascii(", rollbacks=");
        put_u64(meta.rollback_count);
        puts_ascii(")\n");
    }

    if (dirty && EFI_ERROR(persist_transition(meta_bio, &active_copy, &meta, io_buf))) {
        puts_ascii("[PLEXOR-UEFI] RECOVERY REQUIRED: boot transition not persisted\n");
        bs->FreePool(io_buf);
        return EFI_LOAD_ERROR;
    }

    /* 5. Arm hardware watchdog BEFORE loading/starting QNX on trial boots */
    if (arm_watchdog) {
        if (i6300esb_arm(wdt_pci, meta.wdt_timeout_sec) == 0) {
            puts_ascii("[PLEXOR-UEFI] Armed i6300esb hardware watchdog (");
            put_u64(meta.wdt_timeout_sec);
            puts_ascii("s) BEFORE QNX chainload\n");
        } else if (meta.state == PLEXOR_STATE_TRIAL) {
            /* Fail closed: never boot an unguarded TRIAL candidate without an armed WDT */
            puts_ascii("[PLEXOR-UEFI] ERROR: Failed to arm i6300esb watchdog -> aborting TRIAL, rolling back!\n");
            meta.state = PLEXOR_STATE_ROLLBACK;
            meta.tries_left = 0;
            meta.rollback_count++;
            meta.last_boot_flags = PLEXOR_LBF_ROLLBACK_EVENT;
            target_slot = meta.active_slot;
            arm_watchdog = 0;
            if (EFI_ERROR(persist_transition(meta_bio, &active_copy, &meta, io_buf))) {
                puts_ascii("[PLEXOR-UEFI] RECOVERY REQUIRED: rollback not persisted\n");
                bs->FreePool(io_buf);
                return EFI_LOAD_ERROR;
            }
        } else {
            puts_ascii("[PLEXOR-UEFI] WARNING: Failed to arm i6300esb watchdog on confirmed boot\n");
            arm_watchdog = 0;
        }
    }

    bs->FreePool(io_buf);

    /* 6. Locate raw GPT partition IFS_A or IFS_B and load QNX UEFI IFS directly */
    static const uint8_t ifs_a_guid[16] = PLEXOR_IFS_A_PART_GUID_BYTES;
    static const uint8_t ifs_b_guid[16] = PLEXOR_IFS_B_PART_GUID_BYTES;
    const uint8_t *slot_guid = (target_slot == PLEXOR_SLOT_A) ? ifs_a_guid : ifs_b_guid;
    uint32_t expected_ifs_size = (target_slot == PLEXOR_SLOT_A) ? meta.slot_a_ifs_size : meta.slot_b_ifs_size;

    puts_ascii("[PLEXOR-UEFI] Chainloading raw GPT partition ");
    puts_ascii(target_slot == PLEXOR_SLOT_A ? "IFS_A" : "IFS_B");
    puts_ascii("\n");

    EFI_DEVICE_PATH_PROTOCOL *ifs_dp = NULL;
    EFI_BLOCK_IO_PROTOCOL *ifs_bio = find_gpt_partition_by_guid(bs, slot_guid, &ifs_dp);
    if (!ifs_bio) {
        puts_ascii("[PLEXOR-UEFI] ERROR: Target raw IFS partition not found!\n");
        halt_for_watchdog_if_armed(bs, arm_watchdog);
        return EFI_NOT_FOUND;
    }

    EFI_PHYSICAL_ADDRESS img_phys = 0;
    UINTN img_pages = 0;
    UINTN img_size = 0;
    EFI_STATUS st = load_raw_ifs_partition(bs, ifs_bio, expected_ifs_size, &img_phys, &img_pages, &img_size);
    if (EFI_ERROR(st)) {
        puts_ascii("[PLEXOR-UEFI] ERROR: Failed to load raw IFS partition: ");
        put_hex64(st);
        puts_ascii("\n");
        halt_for_watchdog_if_armed(bs, arm_watchdog);
        return st;
    }

    EFI_HANDLE child_handle = NULL;
    st = bs->LoadImage(FALSE, ImageHandle, ifs_dp, (void *)(uintptr_t)img_phys, img_size, &child_handle);
    bs->FreePages(img_phys, img_pages);
    if (EFI_ERROR(st)) {
        puts_ascii("[PLEXOR-UEFI] ERROR: LoadImage(SourceBuffer) failed: ");
        put_hex64(st);
        puts_ascii("\n");
        halt_for_watchdog_if_armed(bs, arm_watchdog);
        return st;
    }

    st = bs->StartImage(child_handle, NULL, NULL);
    puts_ascii("[PLEXOR-UEFI] ERROR: StartImage returned unexpectedly: ");
    put_hex64(st);
    puts_ascii("\n");
    halt_for_watchdog_if_armed(bs, arm_watchdog);
    return st;
}
