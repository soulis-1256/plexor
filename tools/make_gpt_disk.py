#!/usr/bin/env python3
"""
make_gpt_disk.py - Deterministic, zero-root UEFI GPT dual-slot QNX 8.0 disk assembler.

Partition layout (512-byte sectors, 1 MiB aligned, matching SPEC.md Section 3):
  1. ESP         (64 MiB) - Read-only EFI System Partition (BOOTX64.EFI only)
  2. QGUARD_META ( 1 MiB) - Raw ping-pong A/B metadata partition
  3. IFS_A       (16 MiB) - Raw Slot A QNX 8.0 UEFI IFS image
  4. IFS_B       (16 MiB) - Raw Slot B QNX 8.0 UEFI IFS image
  5. ROOT_A      (32 MiB) - QNX6 filesystem for Slot A (/system)
  6. ROOT_B      (32 MiB) - QNX6 filesystem for Slot B (/system)
  7. DATA        (32 MiB) - QNX6 persistent shared data (/data)
"""

import argparse
import os
import struct
import uuid
import zlib

SECTOR_SIZE = 512
ALIGN_SECTORS = 2048        # 1 MiB alignment
IFS_PART_BYTES = 16 * 1024 * 1024  # 16 MiB per raw IFS slot

EFI_TYPE_GUID   = uuid.UUID("C12A7328-F81F-11D2-BA4B-00A0C93EC93B").bytes_le
QNX6_TYPE_GUID  = uuid.UUID("CEF5A9AD-73BC-4601-89F3-CDEEEEE321A1").bytes_le
META_TYPE_GUID  = uuid.UUID("51475244-4D45-5441-0000-000000000001").bytes_le
IFS_A_TYPE_GUID = uuid.UUID("51475244-4946-5341-0000-000000000001").bytes_le
IFS_B_TYPE_GUID = uuid.UUID("51475244-4946-5342-0000-000000000002").bytes_le

# Deterministic unique partition GUIDs (matching include/qguard_meta.h)
ESP_PART_GUID    = uuid.UUID("51475244-4D45-5441-5041-525400000001").bytes_le
META_PART_GUID   = uuid.UUID("51475244-4D45-5441-5041-525400000002").bytes_le
IFS_A_PART_GUID  = uuid.UUID("51475244-4D45-5441-5041-525400000003").bytes_le
IFS_B_PART_GUID  = uuid.UUID("51475244-4D45-5441-5041-525400000004").bytes_le
ROOT_A_PART_GUID = uuid.UUID("51475244-4D45-5441-5041-525400000005").bytes_le
ROOT_B_PART_GUID = uuid.UUID("51475244-4D45-5441-5041-525400000006").bytes_le
DATA_PART_GUID   = uuid.UUID("51475244-4D45-5441-5041-525400000007").bytes_le
DISK_GUID        = uuid.UUID("51475244-4D45-5441-4449-534B00000000").bytes_le


def crc32_ieee(data: bytes) -> int:
    return zlib.crc32(data) & 0xFFFFFFFF


def align_up(sectors: int) -> int:
    return ((sectors + ALIGN_SECTORS - 1) // ALIGN_SECTORS) * ALIGN_SECTORS


def make_gpt_entry(type_guid: bytes, part_guid: bytes, first_lba: int, last_lba: int, name: str) -> bytes:
    name_utf16 = name.encode("utf-16le")[:72].ljust(72, b"\x00")
    return struct.pack("<16s16sQQQ72s", type_guid, part_guid, first_lba, last_lba, 0, name_utf16)


def make_gpt_header(my_lba: int, alt_lba: int, first_usable: int, last_usable: int,
                    entries_lba: int, entries_crc: int) -> bytes:
    hdr_no_crc = struct.pack(
        "<8sIIIIQQQQ16sQIII",
        b"EFI PART",
        0x00010000,   # Revision 1.0
        92,           # Header size
        0,            # CRC placeholder
        0,            # Reserved
        my_lba,
        alt_lba,
        first_usable,
        last_usable,
        DISK_GUID,
        entries_lba,
        128,          # Number of partition entries
        128,          # Size of each partition entry
        entries_crc,
    )
    hdr_crc = crc32_ieee(hdr_no_crc)
    hdr = hdr_no_crc[:16] + struct.pack("<I", hdr_crc) + hdr_no_crc[20:]
    return hdr.ljust(SECTOR_SIZE, b"\x00")


def make_protective_mbr(total_sectors: int) -> bytes:
    mbr = bytearray(SECTOR_SIZE)
    size_lba = min(total_sectors - 1, 0xFFFFFFFF)
    struct.pack_into("<B3sB3sII", mbr, 446,
                     0x00, b"\x00\x02\x00", 0xEE, b"\xFF\xFF\xFF", 1, size_lba)
    struct.pack_into("<H", mbr, 510, 0xAA55)
    return bytes(mbr)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--esp", required=True)
    ap.add_argument("--meta", required=True)
    ap.add_argument("--ifs-a", required=True)
    ap.add_argument("--ifs-b", required=True)
    ap.add_argument("--root-a", required=True)
    ap.add_argument("--root-b", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    # Tuple: (name, type_guid, part_guid, source_path, min_partition_bytes)
    parts_spec = [
        ("ESP",         EFI_TYPE_GUID,   ESP_PART_GUID,    args.esp,    0),
        ("QGUARD_META", META_TYPE_GUID,  META_PART_GUID,   args.meta,   0),
        ("IFS_A",       IFS_A_TYPE_GUID, IFS_A_PART_GUID,  args.ifs_a,  IFS_PART_BYTES),
        ("IFS_B",       IFS_B_TYPE_GUID, IFS_B_PART_GUID,  args.ifs_b,  IFS_PART_BYTES),
        ("ROOT_A",      QNX6_TYPE_GUID,  ROOT_A_PART_GUID, args.root_a, 0),
        ("ROOT_B",      QNX6_TYPE_GUID,  ROOT_B_PART_GUID, args.root_b, 0),
        ("DATA",        QNX6_TYPE_GUID,  DATA_PART_GUID,   args.data,   0),
    ]

    cur_lba = ALIGN_SECTORS  # Start P1 at LBA 2048 (1 MiB)
    placed = []
    for name, tguid, pguid, path, min_bytes in parts_spec:
        file_sz = os.path.getsize(path)
        part_sz = max(file_sz, min_bytes)
        if min_bytes > 0 and file_sz > min_bytes:
            raise ValueError(f"{name}: payload ({file_sz} B) exceeds fixed partition size ({min_bytes} B)")
        sectors = (part_sz + SECTOR_SIZE - 1) // SECTOR_SIZE
        first_lba = cur_lba
        last_lba = first_lba + sectors - 1
        placed.append((name, tguid, pguid, path, first_lba, last_lba, part_sz, file_sz))
        cur_lba = align_up(last_lba + 1)

    total_sectors = cur_lba + 33
    first_usable = 34
    last_usable = total_sectors - 34

    entries = bytearray(128 * 128)
    for idx, (name, tguid, pguid, _, first_lba, last_lba, _, _) in enumerate(placed):
        ent = make_gpt_entry(tguid, pguid, first_lba, last_lba, name)
        entries[idx * 128:(idx + 1) * 128] = ent
    entries_bytes = bytes(entries)
    entries_crc = crc32_ieee(entries_bytes)

    primary_hdr = make_gpt_header(1, total_sectors - 1, first_usable, last_usable, 2, entries_crc)
    backup_hdr  = make_gpt_header(total_sectors - 1, 1, first_usable, last_usable, total_sectors - 33, entries_crc)
    mbr = make_protective_mbr(total_sectors)

    with open(args.out, "wb") as out:
        out.truncate(total_sectors * SECTOR_SIZE)
        out.seek(0)
        out.write(mbr)
        out.seek(1 * SECTOR_SIZE)
        out.write(primary_hdr)
        out.seek(2 * SECTOR_SIZE)
        out.write(entries_bytes)

        for idx, (name, _, _, path, first_lba, last_lba, part_sz, file_sz) in enumerate(placed, start=1):
            out.seek(first_lba * SECTOR_SIZE)
            with open(path, "rb") as src:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
            print(f"  P{idx} {name:11s}: LBA {first_lba:6d}..{last_lba:6d} "
                  f"(part={part_sz // 1024:6d} KiB, payload={file_sz // 1024:6d} KiB)")

        out.seek((total_sectors - 33) * SECTOR_SIZE)
        out.write(entries_bytes)
        out.seek((total_sectors - 1) * SECTOR_SIZE)
        out.write(backup_hdr)

    print(f"Created GPT disk image: {args.out} ({(total_sectors * SECTOR_SIZE) // (1024 * 1024)} MiB, {total_sectors} sectors)")


if __name__ == "__main__":
    main()
