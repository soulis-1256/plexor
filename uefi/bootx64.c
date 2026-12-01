/*
 * bootx64.c - QGuard Freestanding UEFI A/B Slot Switcher for QNX 8.0
 *
 * Responsibilities:
 *   1. Locate Intel 6300ESB PCI hardware watchdog (8086:25AB) and check/clear
 *      whether the previous boot ended via hardware watchdog reset.
 *   2. Locate raw GPT partition QGUARD_META by unique partition GUID.
 *   3. Read dual ping-pong metadata blocks (Copy 0 @ LBA 0, Copy 1 @ LBA 8),
 *      validating magic, version, bounds, and IEEE CRC32.
 *   4. Execute A/B state transition (trial decrement or automatic rollback),
 *      updating ONLY the older ping-pong copy + flushing disk blocks.
 *   5. Arm i6300esb hardware watchdog BEFORE LoadImage/StartImage on trial boots.
 *   6. Chainload \EFI\QNX\SLOT_A.EFI or \EFI\QNX\SLOT_B.EFI.
 */

#include "efi_min.h"
#include "qguard_meta.h"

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
            /* Ensure PCI memory space decoding is enabled */
            UINT64 supported = 0;
            pci->Attributes(pci, EfiPciIoAttributeOperationSupported, 0, &supported);
            UINT64 enable = supported & (EFI_PCI_IO_ATTRIBUTE_MEMORY | EFI_PCI_IO_ATTRIBUTE_BUS_MASTER);
            if (enable) {
                pci->Attributes(pci, EfiPciIoAttributeOperationEnable, enable, NULL);
            }
            UINT16 cmd = 0;
            if (!EFI_ERROR(pci->Pci.Read(pci, EfiPciIoWidthUint16, I6300ESB_PCI_CMD_REG, 1, &cmd))) {
                cmd |= I6300ESB_PCI_CMD_MEM;
                pci->Pci.Write(pci, EfiPciIoWidthUint16, I6300ESB_PCI_CMD_REG, 1, &cmd);
            }
            found = pci;
            break;
        }
    }
    bs->FreePool(handles);
    return found;
}

static void i6300esb_unlock(EFI_PCI_IO_PROTOCOL *pci)
{
    UINT16 u1 = I6300ESB_UNLOCK1;
    UINT16 u2 = I6300ESB_UNLOCK2;
    pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &u1);
    pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &u2);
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
        i6300esb_unlock(pci);
        pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &clr);
        return 1;
    }
    return 0;
}

static int i6300esb_arm(EFI_PCI_IO_PROTOCOL *pci, uint32_t timeout_sec)
{
    if (!pci) return -1;

    uint32_t preload = qguard_i6300esb_preload_for_sec(timeout_sec);

    /* Ensure disabled first so 0 -> 1 transition cleanly starts stage 1 */
    UINT8 lock_dis = 0x00;
    pci->Pci.Write(pci, EfiPciIoWidthUint8, I6300ESB_LOCK_REG, 1, &lock_dis);

    /* Config: reboot enabled (bit 5 = 0), 1 kHz scale (bit 2 = 0), int none (0x3) */
    UINT16 cfg = I6300ESB_CFG_INT_NONE;
    if (EFI_ERROR(pci->Pci.Write(pci, EfiPciIoWidthUint16, I6300ESB_CONFIG_REG, 1, &cfg))) {
        return -1;
    }

    /* Program stage 1 & stage 2 20-bit preload counters */
    UINT32 p = preload;
    i6300esb_unlock(pci);
    if (EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint32, 0, I6300ESB_MMIO_TIMER1, 1, &p))) {
        return -1;
    }
    i6300esb_unlock(pci);
    if (EFI_ERROR(pci->Mem.Write(pci, EfiPciIoWidthUint32, 0, I6300ESB_MMIO_TIMER2, 1, &p))) {
        return -1;
    }

    /* Enable watchdog (do not set LOCK bit so healthy QNX userspace can disarm/reconfigure) */
    UINT8 lock_en = I6300ESB_LOCK_ENABLE;
    if (EFI_ERROR(pci->Pci.Write(pci, EfiPciIoWidthUint8, I6300ESB_LOCK_REG, 1, &lock_en))) {
        return -1;
    }

    /* Initial reload/ping */
    UINT16 reload = I6300ESB_RELOAD_BIT;
    i6300esb_unlock(pci);
    pci->Mem.Write(pci, EfiPciIoWidthUint16, 0, I6300ESB_MMIO_RELOAD, 1, &reload);
    return 0;
}

/* ---------- GPT QGUARD_META Partition Discovery & Ping-Pong I/O ---------- */

static uint16_t dp_node_len(const EFI_DEVICE_PATH_PROTOCOL *dp)
{
    return (uint16_t)dp->Length[0] | ((uint16_t)dp->Length[1] << 8);
}

static EFI_BLOCK_IO_PROTOCOL *find_meta_partition(EFI_BOOT_SERVICES *bs)
{
    static const uint8_t target_guid[16] = QGUARD_META_PART_GUID_BYTES;
    EFI_HANDLE *handles = NULL;
    UINTN count = 0;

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

static EFI_STATUS meta_read_copy(EFI_BLOCK_IO_PROTOCOL *bio, int copy_idx, qguard_meta_t *out, uint8_t *io_buf)
{
    UINT32 bs_bytes = bio->Media->BlockSize;
    if (bs_bytes == 0 || (QGUARD_META_BLOCK_SIZE % bs_bytes) != 0) {
        return EFI_UNSUPPORTED;
    }
    EFI_LBA lba = (copy_idx == 0) ? (QGUARD_META_COPY0_OFFSET / bs_bytes)
                                  : (QGUARD_META_COPY1_OFFSET / bs_bytes);
    EFI_STATUS st = bio->ReadBlocks(bio, bio->Media->MediaId, lba, QGUARD_META_BLOCK_SIZE, io_buf);
    if (EFI_ERROR(st)) return st;
    memcpy(out, io_buf, sizeof(qguard_meta_t));
    return EFI_SUCCESS;
}

static EFI_STATUS meta_write_copy(EFI_BLOCK_IO_PROTOCOL *bio, int copy_idx, const qguard_meta_t *in, uint8_t *io_buf)
{
    UINT32 bs_bytes = bio->Media->BlockSize;
    if (bs_bytes == 0 || (QGUARD_META_BLOCK_SIZE % bs_bytes) != 0) {
        return EFI_UNSUPPORTED;
    }
    EFI_LBA lba = (copy_idx == 0) ? (QGUARD_META_COPY0_OFFSET / bs_bytes)
                                  : (QGUARD_META_COPY1_OFFSET / bs_bytes);
    memset(io_buf, 0, QGUARD_META_BLOCK_SIZE);
    memcpy(io_buf, in, sizeof(qguard_meta_t));
    EFI_STATUS st = bio->WriteBlocks(bio, bio->Media->MediaId, lba, QGUARD_META_BLOCK_SIZE, io_buf);
    if (EFI_ERROR(st)) return st;
    if (bio->FlushBlocks) {
        bio->FlushBlocks(bio);
    }
    return EFI_SUCCESS;
}

/* ---------- Chainloading QNX .EFI Image from ESP ---------- */

static EFI_DEVICE_PATH_PROTOCOL *build_child_device_path(
    EFI_BOOT_SERVICES *bs,
    const EFI_DEVICE_PATH_PROTOCOL *dev_dp,
    const CHAR16 *rel_path
)
{
    size_t dev_len = 0;
    const EFI_DEVICE_PATH_PROTOCOL *cur = dev_dp;
    while (cur && cur->Type != END_DEVICE_PATH_TYPE) {
        uint16_t nlen = dp_node_len(cur);
        if (nlen < 4) break;
        dev_len += nlen;
        cur = (const EFI_DEVICE_PATH_PROTOCOL *)((const uint8_t *)cur + nlen);
    }

    size_t chars = 0;
    while (rel_path[chars] != 0) chars++;
    size_t path_bytes = (chars + 1) * sizeof(CHAR16);
    uint16_t fp_node_len = (uint16_t)(sizeof(EFI_DEVICE_PATH_PROTOCOL) + path_bytes);
    size_t total_len = dev_len + fp_node_len + sizeof(EFI_DEVICE_PATH_PROTOCOL);

    uint8_t *buf = NULL;
    if (EFI_ERROR(bs->AllocatePool(EfiLoaderData, total_len, (void **)&buf)) || !buf) {
        return NULL;
    }

    size_t off = 0;
    if (dev_len > 0) {
        memcpy(buf, dev_dp, dev_len);
        off += dev_len;
    }

    EFI_DEVICE_PATH_PROTOCOL *fp = (EFI_DEVICE_PATH_PROTOCOL *)(buf + off);
    fp->Type = MEDIA_DEVICE_PATH;
    fp->SubType = MEDIA_FILEPATH_DP;
    fp->Length[0] = (uint8_t)(fp_node_len & 0xFFu);
    fp->Length[1] = (uint8_t)((fp_node_len >> 8) & 0xFFu);
    memcpy(buf + off + sizeof(EFI_DEVICE_PATH_PROTOCOL), rel_path, path_bytes);
    off += fp_node_len;

    EFI_DEVICE_PATH_PROTOCOL *end = (EFI_DEVICE_PATH_PROTOCOL *)(buf + off);
    end->Type = END_DEVICE_PATH_TYPE;
    end->SubType = END_ENTIRE_DP_SUBTYPE;
    end->Length[0] = 4;
    end->Length[1] = 0;

    return (EFI_DEVICE_PATH_PROTOCOL *)buf;
}

static EFI_STATUS load_esp_file(
    EFI_BOOT_SERVICES *bs,
    EFI_HANDLE esp_handle,
    CHAR16 *path,
    void **out_buf,
    UINTN *out_size
)
{
    EFI_SIMPLE_FILE_SYSTEM_PROTOCOL *fs = NULL;
    EFI_STATUS st = bs->HandleProtocol(esp_handle, &gEfiSimpleFileSystemProtocolGuid, (void **)&fs);
    if (EFI_ERROR(st) || !fs) return st;

    EFI_FILE_PROTOCOL *root = NULL;
    st = fs->OpenVolume(fs, &root);
    if (EFI_ERROR(st) || !root) return st;

    EFI_FILE_PROTOCOL *file = NULL;
    st = root->Open(root, &file, path, EFI_FILE_MODE_READ, 0);
    if (EFI_ERROR(st) || !file) {
        root->Close(root);
        return st;
    }

    UINTN info_sz = 0;
    st = file->GetInfo(file, &gEfiFileInfoGuid, &info_sz, NULL);
    if (st != EFI_BUFFER_TOO_SMALL || info_sz == 0) {
        file->Close(file);
        root->Close(root);
        return EFI_ERROR(st) ? st : EFI_LOAD_ERROR;
    }

    EFI_FILE_INFO *info = NULL;
    st = bs->AllocatePool(EfiLoaderData, info_sz, (void **)&info);
    if (EFI_ERROR(st) || !info) {
        file->Close(file);
        root->Close(root);
        return st;
    }

    st = file->GetInfo(file, &gEfiFileInfoGuid, &info_sz, info);
    if (EFI_ERROR(st)) {
        bs->FreePool(info);
        file->Close(file);
        root->Close(root);
        return st;
    }

    UINTN file_size = (UINTN)info->FileSize;
    bs->FreePool(info);

    void *buf = NULL;
    st = bs->AllocatePool(EfiLoaderData, file_size, &buf);
    if (EFI_ERROR(st) || !buf) {
        file->Close(file);
        root->Close(root);
        return st;
    }

    UINTN read_sz = file_size;
    st = file->Read(file, &read_sz, buf);
    file->Close(file);
    root->Close(root);

    if (EFI_ERROR(st) || read_sz != file_size) {
        bs->FreePool(buf);
        return EFI_ERROR(st) ? st : EFI_LOAD_ERROR;
    }

    *out_buf = buf;
    *out_size = file_size;
    return EFI_SUCCESS;
}

/* ---------- Entry Point ---------- */

EFI_STATUS EFIAPI efi_main(EFI_HANDLE ImageHandle, EFI_SYSTEM_TABLE *SystemTable)
{
    EFI_BOOT_SERVICES *bs = SystemTable->BootServices;
    gConOut = SystemTable->ConOut;

    puts_ascii("\n========================================================\n");
    puts_ascii("[QGUARD-UEFI] QNX 8.0 A/B Boot Switcher v0.1\n");
    puts_ascii("========================================================\n");

    /* 1. Locate Intel 6300ESB PCI hardware watchdog */
    EFI_PCI_IO_PROTOCOL *wdt_pci = find_i6300esb(bs);
    int prev_wdt_reset = 0;
    if (wdt_pci) {
        prev_wdt_reset = i6300esb_check_and_clear_prev_reset(wdt_pci);
        puts_ascii("[QGUARD-UEFI] i6300esb PCI watchdog detected (8086:25AB)");
        if (prev_wdt_reset) {
            puts_ascii(" [PREVIOUS BOOT TRIGGERED WDT RESET!]");
        }
        puts_ascii("\n");
    } else {
        puts_ascii("[QGUARD-UEFI] WARNING: i6300esb PCI watchdog not found!\n");
    }

    /* 2. Allocate 4 KiB scratch buffer for ping-pong Block I/O */
    uint8_t *io_buf = NULL;
    if (EFI_ERROR(bs->AllocatePool(EfiLoaderData, QGUARD_META_BLOCK_SIZE, (void **)&io_buf)) || !io_buf) {
        puts_ascii("[QGUARD-UEFI] FATAL: AllocatePool failed\n");
        return EFI_LOAD_ERROR;
    }

    /* 3. Locate raw GPT QGUARD_META partition & read both ping-pong copies */
    EFI_BLOCK_IO_PROTOCOL *meta_bio = find_meta_partition(bs);
    qguard_meta_t c0, c1, meta;
    memset(&c0, 0, sizeof(c0));
    memset(&c1, 0, sizeof(c1));
    memset(&meta, 0, sizeof(meta));

    int active_copy = -1;
    if (meta_bio) {
        meta_read_copy(meta_bio, 0, &c0, io_buf);
        meta_read_copy(meta_bio, 1, &c1, io_buf);
        active_copy = qguard_meta_select(&c0, &c1);
        puts_ascii("[QGUARD-UEFI] QGUARD_META partition found (copy0=");
        puts_ascii(qguard_meta_is_valid(&c0) ? "OK" : "BAD");
        puts_ascii(" seq=");
        put_u64(c0.seq);
        puts_ascii(", copy1=");
        puts_ascii(qguard_meta_is_valid(&c1) ? "OK" : "BAD");
        puts_ascii(" seq=");
        put_u64(c1.seq);
        puts_ascii(")\n");
    } else {
        puts_ascii("[QGUARD-UEFI] WARNING: QGUARD_META partition not found; defaulting to Slot A\n");
    }

    if (active_copy == 0) {
        meta = c0;
    } else if (active_copy == 1) {
        meta = c1;
    } else {
        meta.magic = QGUARD_META_MAGIC;
        meta.version = QGUARD_META_VERSION;
        meta.seq = 0;
        meta.active_slot = QGUARD_SLOT_A;
        meta.pending_slot = QGUARD_SLOT_A;
        meta.state = QGUARD_STATE_CONFIRMED;
        meta.tries_left = 0;
        meta.wdt_timeout_sec = QGUARD_DEFAULT_WDT_SEC;
    }

    /* 4. Execute A/B state transition */
    uint8_t target_slot = meta.active_slot;
    int arm_watchdog = 0;
    int dirty = 0;

    if (meta.state == QGUARD_STATE_TRIAL) {
        if (meta.tries_left > 0) {
            meta.tries_left--;
            meta.last_boot_flags = QGUARD_LBF_TRIAL_BOOT | (prev_wdt_reset ? QGUARD_LBF_WDT_RESET_SEEN : 0u);
            target_slot = meta.pending_slot;
            arm_watchdog = 1;
            dirty = 1;
            puts_ascii("[QGUARD-UEFI] STATE=TRIAL -> booting Slot ");
            puts_ascii(target_slot == QGUARD_SLOT_A ? "A" : "B");
            puts_ascii(" (tries_left now=");
            put_u64(meta.tries_left);
            puts_ascii(", wdt=");
            put_u64(meta.wdt_timeout_sec);
            puts_ascii("s)\n");
        } else {
            /* All trial attempts exhausted -> automatic rollback to confirmed active_slot */
            meta.state = QGUARD_STATE_ROLLBACK;
            meta.rollback_count++;
            meta.last_boot_flags = QGUARD_LBF_ROLLBACK_EVENT | (prev_wdt_reset ? QGUARD_LBF_WDT_RESET_SEEN : 0u);
            target_slot = meta.active_slot;
            dirty = 1;
            puts_ascii("[QGUARD-UEFI] *** TRIAL EXHAUSTED -> AUTOMATIC ROLLBACK TO SLOT ");
            puts_ascii(target_slot == QGUARD_SLOT_A ? "A" : "B");
            puts_ascii(" (rollback_count=");
            put_u64(meta.rollback_count);
            puts_ascii(") ***\n");
        }
    } else {
        target_slot = meta.active_slot;
        if (meta.flags & QGUARD_FLAG_ALWAYS_WDT) {
            arm_watchdog = 1;
        }
        puts_ascii("[QGUARD-UEFI] STATE=");
        puts_ascii(meta.state == QGUARD_STATE_CONFIRMED ? "CONFIRMED" : "ROLLBACK");
        puts_ascii(" -> booting Slot ");
        puts_ascii(target_slot == QGUARD_SLOT_A ? "A" : "B");
        puts_ascii(" (seq=");
        put_u64(meta.seq);
        puts_ascii(", rollbacks=");
        put_u64(meta.rollback_count);
        puts_ascii(")\n");
    }

    /* Ping-pong metadata commit: write ONLY to the older/inactive copy */
    if (dirty && meta_bio) {
        int write_copy = (active_copy == 0) ? 1 : 0;
        meta.seq++;
        meta.crc32 = qguard_meta_compute_crc(&meta);
        EFI_STATUS wst = meta_write_copy(meta_bio, write_copy, &meta, io_buf);
        puts_ascii("[QGUARD-UEFI] Wrote ping-pong copy ");
        put_u64((uint64_t)write_copy);
        puts_ascii(" seq=");
        put_u64(meta.seq);
        puts_ascii(EFI_ERROR(wst) ? " FAILED\n" : " OK\n");
    }

    bs->FreePool(io_buf);

    /* 5. Arm hardware watchdog BEFORE LoadImage/StartImage on trial boots */
    if (arm_watchdog) {
        if (i6300esb_arm(wdt_pci, meta.wdt_timeout_sec) == 0) {
            puts_ascii("[QGUARD-UEFI] Armed i6300esb hardware watchdog (");
            put_u64(meta.wdt_timeout_sec);
            puts_ascii("s) BEFORE QNX chainload\n");
        } else {
            puts_ascii("[QGUARD-UEFI] ERROR: Failed to arm i6300esb watchdog!\n");
        }
    }

    /* 6. Load and start target QNX UEFI IFS (\EFI\QNX\SLOT_A.EFI or SLOT_B.EFI) */
    EFI_LOADED_IMAGE_PROTOCOL *loaded = NULL;
    EFI_STATUS st = bs->HandleProtocol(ImageHandle, &gEfiLoadedImageProtocolGuid, (void **)&loaded);
    if (EFI_ERROR(st) || !loaded) {
        puts_ascii("[QGUARD-UEFI] FATAL: LoadedImage protocol unavailable\n");
        return st;
    }

    CHAR16 *slot_path = (target_slot == QGUARD_SLOT_A) ? L"\\EFI\\QNX\\SLOT_A.EFI"
                                                       : L"\\EFI\\QNX\\SLOT_B.EFI";
    puts_ascii("[QGUARD-UEFI] Chainloading ");
    puts_ascii(target_slot == QGUARD_SLOT_A ? "\\EFI\\QNX\\SLOT_A.EFI" : "\\EFI\\QNX\\SLOT_B.EFI");
    puts_ascii(" (switcher ImageBase=");
    put_hex64((uint64_t)(uintptr_t)loaded->ImageBase);
    puts_ascii(")\n");

    EFI_DEVICE_PATH_PROTOCOL *esp_dp = NULL;
    bs->HandleProtocol(loaded->DeviceHandle, &gEfiDevicePathProtocolGuid, (void **)&esp_dp);
    EFI_DEVICE_PATH_PROTOCOL *child_dp = build_child_device_path(bs, esp_dp, slot_path);
    if (!child_dp) {
        puts_ascii("[QGUARD-UEFI] ERROR: Failed to build child device path\n");
        if (arm_watchdog) {
            for (;;) { bs->Stall(500000); }
        }
        return EFI_LOAD_ERROR;
    }

    /* Let UEFI LoadImage open the ESP file directly (avoids holding a multi-MB pool copy) */
    EFI_HANDLE child_handle = NULL;
    st = bs->LoadImage(FALSE, ImageHandle, child_dp, NULL, 0, &child_handle);
    if (EFI_ERROR(st)) {
        /* Fallback: try loading via SimpleFileSystem buffer with NULL DevicePath */
        puts_ascii("[QGUARD-UEFI] Direct LoadImage returned ");
        put_hex64(st);
        puts_ascii(", trying buffer fallback...\n");
        void *img_buf = NULL;
        UINTN img_size = 0;
        st = load_esp_file(bs, loaded->DeviceHandle, slot_path, &img_buf, &img_size);
        if (!EFI_ERROR(st)) {
            puts_ascii("[QGUARD-UEFI] Read EFI file size=");
            put_u64(img_size);
            puts_ascii(" buf=");
            put_hex64((uint64_t)(uintptr_t)img_buf);
            puts_ascii("\n");
            st = bs->LoadImage(FALSE, ImageHandle, NULL, img_buf, img_size, &child_handle);
            bs->FreePool(img_buf);
        }
    }
    if (EFI_ERROR(st)) {
        puts_ascii("[QGUARD-UEFI] ERROR: LoadImage failed: ");
        put_hex64(st);
        puts_ascii("\n");
        if (arm_watchdog) {
            puts_ascii("[QGUARD-UEFI] Halting for hardware watchdog reset -> rollback...\n");
            for (;;) { bs->Stall(500000); }
        }
        return st;
    }

    st = bs->StartImage(child_handle, NULL, NULL);
    puts_ascii("[QGUARD-UEFI] ERROR: StartImage returned unexpectedly: ");
    put_hex64(st);
    puts_ascii("\n");
    if (arm_watchdog) {
        puts_ascii("[QGUARD-UEFI] Halting for hardware watchdog reset -> rollback...\n");
        for (;;) { bs->Stall(500000); }
    }
    return st;
}
