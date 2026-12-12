/* Exercise the actual firmware persistence path with deterministic Block I/O faults. */
#include <assert.h>
#include "../uefi/bootx64.c"

enum fault { NONE, WRITE_FAIL, FLUSH_FAIL, READ_FAIL, WRONG_BYTES };
static enum fault fault;
static uint8_t disk_block[PLEXOR_META_BLOCK_SIZE];

static EFI_STATUS EFIAPI write_block(EFI_BLOCK_IO_PROTOCOL *bio, UINT32 id, EFI_LBA lba,
                                     UINTN size, void *buf)
{
    assert(id == bio->Media->MediaId && lba == PLEXOR_META_COPY1_LBA && size == sizeof(disk_block));
    if (fault == WRITE_FAIL) return EFI_LOAD_ERROR;
    memcpy(disk_block, buf, size);
    return EFI_SUCCESS;
}

static EFI_STATUS EFIAPI flush(EFI_BLOCK_IO_PROTOCOL *bio)
{
    assert(bio->Media->WriteCaching);
    return fault == FLUSH_FAIL ? EFI_LOAD_ERROR : EFI_SUCCESS;
}

static EFI_STATUS EFIAPI read_block(EFI_BLOCK_IO_PROTOCOL *bio, UINT32 id, EFI_LBA lba,
                                    UINTN size, void *buf)
{
    assert(id == bio->Media->MediaId && lba == PLEXOR_META_COPY1_LBA && size == sizeof(disk_block));
    if (fault == READ_FAIL) return EFI_LOAD_ERROR;
    memcpy(buf, disk_block, size);
    if (fault == WRONG_BYTES) ((uint8_t *)buf)[0] ^= 1;
    return EFI_SUCCESS;
}

int main(void)
{
    EFI_BLOCK_IO_MEDIA media = { .BlockSize = 512, .WriteCaching = TRUE };
    EFI_BLOCK_IO_PROTOCOL bio = {
        .Media = &media, .WriteBlocks = write_block, .ReadBlocks = read_block, .FlushBlocks = flush
    };
    uint8_t scratch[PLEXOR_META_BLOCK_SIZE];
    for (fault = NONE; fault <= WRONG_BYTES; ++fault) {
        int copy = 0;
        plexor_meta_t m = { .magic = PLEXOR_META_MAGIC, .version = PLEXOR_META_VERSION, .seq = 1 };
        EFI_STATUS st = persist_transition(&bio, &copy, &m, scratch);
        assert(EFI_ERROR(st) == (fault != NONE));
        assert(copy == (fault == NONE ? 1 : 0));
        if (fault == NONE) assert(m.seq == 2 && plexor_meta_is_valid(&m));
    }
    return 0;
}
