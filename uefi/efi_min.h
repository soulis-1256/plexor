/*
 * efi_min.h - Minimal, exact UEFI 2.x x86_64 ABI definitions for freestanding clang/lld-link
 *
 * Avoids any dependency on gnu-efi or EDK2 headers.
 * All UEFI calling conventions use MS x64 ABI (default for --target=x86_64-unknown-windows).
 */

#ifndef EFI_MIN_H
#define EFI_MIN_H

#include <stdint.h>
#include <stddef.h>

#define EFIAPI __attribute__((ms_abi))

typedef uint64_t UINTN;
typedef int64_t  INTN;
typedef uint8_t  UINT8;
typedef uint16_t UINT16;
typedef uint32_t UINT32;
typedef uint64_t UINT64;
typedef uint16_t CHAR16;
typedef uint8_t  BOOLEAN;
typedef void    *EFI_HANDLE;
typedef void    *EFI_EVENT;
typedef UINT64   EFI_LBA;
typedef UINT64   EFI_PHYSICAL_ADDRESS;
typedef UINTN    EFI_STATUS;

#define TRUE  ((BOOLEAN)1)
#define FALSE ((BOOLEAN)0)

#define EFI_ERROR_BIT          (1ULL << 63)
#define EFI_SUCCESS            0ULL
#define EFI_LOAD_ERROR         (EFI_ERROR_BIT | 1ULL)
#define EFI_INVALID_PARAMETER  (EFI_ERROR_BIT | 2ULL)
#define EFI_UNSUPPORTED        (EFI_ERROR_BIT | 3ULL)
#define EFI_BUFFER_TOO_SMALL   (EFI_ERROR_BIT | 5ULL)
#define EFI_NOT_FOUND          (EFI_ERROR_BIT | 14ULL)
#define EFI_ERROR(s)           (((s) & EFI_ERROR_BIT) != 0)

typedef struct {
    UINT32 Data1;
    UINT16 Data2;
    UINT16 Data3;
    UINT8  Data4[8];
} EFI_GUID;

typedef struct {
    UINT64 Signature;
    UINT32 Revision;
    UINT32 HeaderSize;
    UINT32 CRC32;
    UINT32 Reserved;
} EFI_TABLE_HEADER;

/* Simple Text Output Protocol */
typedef struct _EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL;
typedef EFI_STATUS (EFIAPI *EFI_TEXT_STRING)(
    EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL *This,
    CHAR16 *String
);
struct _EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL {
    void           *Reset;
    EFI_TEXT_STRING OutputString;
    void           *TestString;
    void           *QueryMode;
    void           *SetMode;
    void           *SetAttribute;
    void           *ClearScreen;
    void           *SetCursorPosition;
    void           *EnableCursor;
    void           *Mode;
};

/* Device Path Protocol */
typedef struct __attribute__((packed)) {
    UINT8  Type;
    UINT8  SubType;
    UINT8  Length[2];
} EFI_DEVICE_PATH_PROTOCOL;

#define MEDIA_DEVICE_PATH          0x04u
#define MEDIA_HARDDRIVE_DP         0x01u
#define MEDIA_FILEPATH_DP          0x04u
#define END_DEVICE_PATH_TYPE       0x7Fu
#define END_ENTIRE_DP_SUBTYPE      0xFFu

typedef struct __attribute__((packed)) {
    EFI_DEVICE_PATH_PROTOCOL Header;
    UINT32 PartitionNumber;
    UINT64 PartitionStart;
    UINT64 PartitionSize;
    UINT8  Signature[16];
    UINT8  MBRType;       /* 0x02 = GPT */
    UINT8  SignatureType; /* 0x02 = GUID */
} HARDDRIVE_DEVICE_PATH;

/* Memory Allocation */
typedef enum {
    EfiReservedMemoryType = 0,
    EfiLoaderCode         = 1,
    EfiLoaderData         = 2,
    EfiBootServicesCode   = 3,
    EfiBootServicesData   = 4
} EFI_MEMORY_TYPE;

/* Locate Handle Search Type */
typedef enum {
    AllHandles       = 0,
    ByRegisterNotify = 1,
    ByProtocol       = 2
} EFI_LOCATE_SEARCH_TYPE;

/* Reset Type */
typedef enum {
    EfiResetCold     = 0,
    EfiResetWarm     = 1,
    EfiResetShutdown = 2
} EFI_RESET_TYPE;

/* Runtime Services (minimal prefix up to ResetSystem) */
typedef void (EFIAPI *EFI_RESET_SYSTEM)(
    EFI_RESET_TYPE ResetType,
    EFI_STATUS     ResetStatus,
    UINTN          DataSize,
    void          *ResetData
);

typedef struct {
    EFI_TABLE_HEADER Hdr;
    void            *GetTime;
    void            *SetTime;
    void            *GetWakeupTime;
    void            *SetWakeupTime;
    void            *SetVirtualAddressMap;
    void            *ConvertPointer;
    void            *GetVariable;
    void            *GetNextVariableName;
    void            *SetVariable;
    void            *GetNextHighMonotonicCount;
    EFI_RESET_SYSTEM ResetSystem;
} EFI_RUNTIME_SERVICES;

/* Boot Services (exact UEFI 2.x vtable layout!) */
typedef EFI_STATUS (EFIAPI *EFI_ALLOCATE_POOL)(EFI_MEMORY_TYPE PoolType, UINTN Size, void **Buffer);
typedef EFI_STATUS (EFIAPI *EFI_FREE_POOL)(void *Buffer);
typedef EFI_STATUS (EFIAPI *EFI_HANDLE_PROTOCOL)(EFI_HANDLE Handle, EFI_GUID *Protocol, void **Interface);
typedef EFI_STATUS (EFIAPI *EFI_LOCATE_HANDLE_BUFFER)(
    EFI_LOCATE_SEARCH_TYPE SearchType,
    EFI_GUID              *Protocol,
    void                  *SearchKey,
    UINTN                 *NoHandles,
    EFI_HANDLE           **Buffer
);
typedef EFI_STATUS (EFIAPI *EFI_IMAGE_LOAD)(
    BOOLEAN                   BootPolicy,
    EFI_HANDLE                ParentImageHandle,
    EFI_DEVICE_PATH_PROTOCOL *DevicePath,
    void                     *SourceBuffer,
    UINTN                     SourceSize,
    EFI_HANDLE               *ImageHandle
);
typedef EFI_STATUS (EFIAPI *EFI_IMAGE_START)(
    EFI_HANDLE ImageHandle,
    UINTN     *ExitDataSize,
    CHAR16   **ExitData
);
typedef EFI_STATUS (EFIAPI *EFI_STALL)(UINTN Microseconds);

typedef struct {
    EFI_TABLE_HEADER         Hdr;
    /* Task Priority Services (2) */
    void                    *RaiseTPL;
    void                    *RestoreTPL;
    /* Memory Services (5) */
    void                    *AllocatePages;
    void                    *FreePages;
    void                    *GetMemoryMap;
    EFI_ALLOCATE_POOL        AllocatePool;
    EFI_FREE_POOL            FreePool;
    /* Event & Timer Services (6) */
    void                    *CreateEvent;
    void                    *SetTimer;
    void                    *WaitForEvent;
    void                    *SignalEvent;
    void                    *CloseEvent;
    void                    *CheckEvent;
    /* Protocol Handler Services (9) */
    void                    *InstallProtocolInterface;
    void                    *ReinstallProtocolInterface;
    void                    *UninstallProtocolInterface;
    EFI_HANDLE_PROTOCOL      HandleProtocol;
    void                    *Reserved;
    void                    *RegisterProtocolNotify;
    void                    *LocateHandle;
    void                    *LocateDevicePath;
    void                    *InstallConfigurationTable;
    /* Image Services (5) */
    EFI_IMAGE_LOAD           LoadImage;
    EFI_IMAGE_START          StartImage;
    void                    *Exit;
    void                    *UnloadImage;
    void                    *ExitBootServices;
    /* Miscellaneous Services (3) */
    void                    *GetNextMonotonicCount;
    EFI_STALL                Stall;
    void                    *SetWatchdogTimer;
    /* DriverSupport Services (2) */
    void                    *ConnectController;
    void                    *DisconnectController;
    /* Open and Close Protocol Services (3) */
    void                    *OpenProtocol;
    void                    *CloseProtocol;
    void                    *OpenProtocolInformation;
    /* Library Services (5) */
    void                    *ProtocolsPerHandle;
    EFI_LOCATE_HANDLE_BUFFER LocateHandleBuffer;
    void                    *LocateProtocol;
    void                    *InstallMultipleProtocolInterfaces;
    void                    *UninstallMultipleProtocolInterfaces;
} EFI_BOOT_SERVICES;

/* System Table */
typedef struct {
    EFI_TABLE_HEADER                 Hdr;
    CHAR16                          *FirmwareVendor;
    UINT32                           FirmwareRevision;
    EFI_HANDLE                       ConsoleInHandle;
    void                            *ConIn;
    EFI_HANDLE                       ConsoleOutHandle;
    EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL *ConOut;
    EFI_HANDLE                       StandardErrorHandle;
    EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL *StdErr;
    EFI_RUNTIME_SERVICES            *RuntimeServices;
    EFI_BOOT_SERVICES               *BootServices;
} EFI_SYSTEM_TABLE;

/* Loaded Image Protocol */
typedef struct {
    UINT32                    Revision;
    EFI_HANDLE                ParentHandle;
    EFI_SYSTEM_TABLE         *SystemTable;
    EFI_HANDLE                DeviceHandle;
    EFI_DEVICE_PATH_PROTOCOL *FilePath;
    void                     *Reserved;
    UINT32                    LoadOptionsSize;
    void                     *LoadOptions;
    void                     *ImageBase;
    UINT64                    ImageSize;
    EFI_MEMORY_TYPE           ImageCodeType;
    EFI_MEMORY_TYPE           ImageDataType;
    void                     *Unload;
} EFI_LOADED_IMAGE_PROTOCOL;

/* Block I/O Protocol */
typedef struct {
    UINT32  MediaId;
    BOOLEAN RemovableMedia;
    BOOLEAN MediaPresent;
    BOOLEAN LogicalPartition;
    BOOLEAN ReadOnly;
    BOOLEAN WriteCaching;
    UINT32  BlockSize;
    UINT32  IoAlign;
    EFI_LBA LastBlock;
} EFI_BLOCK_IO_MEDIA;

typedef struct _EFI_BLOCK_IO_PROTOCOL EFI_BLOCK_IO_PROTOCOL;
typedef EFI_STATUS (EFIAPI *EFI_BLOCK_READ)(
    EFI_BLOCK_IO_PROTOCOL *This, UINT32 MediaId, EFI_LBA LBA, UINTN BufferSize, void *Buffer
);
typedef EFI_STATUS (EFIAPI *EFI_BLOCK_WRITE)(
    EFI_BLOCK_IO_PROTOCOL *This, UINT32 MediaId, EFI_LBA LBA, UINTN BufferSize, void *Buffer
);
typedef EFI_STATUS (EFIAPI *EFI_BLOCK_FLUSH)(EFI_BLOCK_IO_PROTOCOL *This);

struct _EFI_BLOCK_IO_PROTOCOL {
    UINT64              Revision;
    EFI_BLOCK_IO_MEDIA *Media;
    void               *Reset;
    EFI_BLOCK_READ      ReadBlocks;
    EFI_BLOCK_WRITE     WriteBlocks;
    EFI_BLOCK_FLUSH     FlushBlocks;
};

/* Simple File System & File Protocol */
typedef struct _EFI_FILE_PROTOCOL EFI_FILE_PROTOCOL;
typedef struct _EFI_SIMPLE_FILE_SYSTEM_PROTOCOL EFI_SIMPLE_FILE_SYSTEM_PROTOCOL;

#define EFI_FILE_MODE_READ  0x0000000000000001ULL

typedef struct {
    UINT64 Size;
    UINT64 FileSize;
    UINT64 PhysicalSize;
    UINT8  CreateTime[16];
    UINT8  LastAccessTime[16];
    UINT8  ModificationTime[16];
    UINT64 Attribute;
    CHAR16 FileName[1];
} EFI_FILE_INFO;

typedef EFI_STATUS (EFIAPI *EFI_FILE_OPEN)(
    EFI_FILE_PROTOCOL *This, EFI_FILE_PROTOCOL **NewHandle,
    CHAR16 *FileName, UINT64 OpenMode, UINT64 Attributes
);
typedef EFI_STATUS (EFIAPI *EFI_FILE_CLOSE)(EFI_FILE_PROTOCOL *This);
typedef EFI_STATUS (EFIAPI *EFI_FILE_READ)(EFI_FILE_PROTOCOL *This, UINTN *BufferSize, void *Buffer);
typedef EFI_STATUS (EFIAPI *EFI_FILE_GET_INFO)(
    EFI_FILE_PROTOCOL *This, EFI_GUID *InformationType, UINTN *BufferSize, void *Buffer
);

struct _EFI_FILE_PROTOCOL {
    UINT64            Revision;
    EFI_FILE_OPEN     Open;
    EFI_FILE_CLOSE    Close;
    void             *Delete;
    EFI_FILE_READ     Read;
    void             *Write;
    void             *GetPosition;
    void             *SetPosition;
    EFI_FILE_GET_INFO GetInfo;
    void             *SetInfo;
    void             *Flush;
};

typedef EFI_STATUS (EFIAPI *EFI_SIMPLE_FILE_SYSTEM_OPEN_VOLUME)(
    EFI_SIMPLE_FILE_SYSTEM_PROTOCOL *This, EFI_FILE_PROTOCOL **Root
);

struct _EFI_SIMPLE_FILE_SYSTEM_PROTOCOL {
    UINT64                             Revision;
    EFI_SIMPLE_FILE_SYSTEM_OPEN_VOLUME OpenVolume;
};

/* PCI I/O Protocol */
typedef enum {
    EfiPciIoWidthUint8  = 0,
    EfiPciIoWidthUint16 = 1,
    EfiPciIoWidthUint32 = 2
} EFI_PCI_IO_PROTOCOL_WIDTH;

typedef enum {
    EfiPciIoAttributeOperationGet       = 0,
    EfiPciIoAttributeOperationSet       = 1,
    EfiPciIoAttributeOperationEnable    = 2,
    EfiPciIoAttributeOperationDisable   = 3,
    EfiPciIoAttributeOperationSupported = 4
} EFI_PCI_IO_PROTOCOL_ATTRIBUTE_OPERATION;

#define EFI_PCI_IO_ATTRIBUTE_MEMORY     0x0002ULL
#define EFI_PCI_IO_ATTRIBUTE_BUS_MASTER 0x0004ULL

typedef struct _EFI_PCI_IO_PROTOCOL EFI_PCI_IO_PROTOCOL;

typedef EFI_STATUS (EFIAPI *EFI_PCI_IO_PROTOCOL_IO_MEM)(
    EFI_PCI_IO_PROTOCOL      *This,
    EFI_PCI_IO_PROTOCOL_WIDTH Width,
    UINT8                     BarIndex,
    UINT64                    Offset,
    UINTN                     Count,
    void                     *Buffer
);

typedef EFI_STATUS (EFIAPI *EFI_PCI_IO_PROTOCOL_CONFIG)(
    EFI_PCI_IO_PROTOCOL      *This,
    EFI_PCI_IO_PROTOCOL_WIDTH Width,
    UINT32                    Offset,
    UINTN                     Count,
    void                     *Buffer
);

typedef EFI_STATUS (EFIAPI *EFI_PCI_IO_PROTOCOL_ATTRIBUTES)(
    EFI_PCI_IO_PROTOCOL                    *This,
    EFI_PCI_IO_PROTOCOL_ATTRIBUTE_OPERATION Operation,
    UINT64                                  Attributes,
    UINT64                                 *Result
);

typedef struct {
    EFI_PCI_IO_PROTOCOL_IO_MEM Read;
    EFI_PCI_IO_PROTOCOL_IO_MEM Write;
} EFI_PCI_IO_PROTOCOL_ACCESS;

typedef struct {
    EFI_PCI_IO_PROTOCOL_CONFIG Read;
    EFI_PCI_IO_PROTOCOL_CONFIG Write;
} EFI_PCI_IO_PROTOCOL_CONFIG_ACCESS;

struct _EFI_PCI_IO_PROTOCOL {
    void                             *PollMem;
    void                             *PollIo;
    EFI_PCI_IO_PROTOCOL_ACCESS        Mem;
    EFI_PCI_IO_PROTOCOL_ACCESS        Io;
    EFI_PCI_IO_PROTOCOL_CONFIG_ACCESS Pci;
    void                             *CopyMem;
    void                             *Map;
    void                             *Unmap;
    void                             *AllocateBuffer;
    void                             *FreeBuffer;
    void                             *Flush;
    void                             *GetLocation;
    EFI_PCI_IO_PROTOCOL_ATTRIBUTES    Attributes;
};

/* Standard UEFI Protocol GUIDs */
static EFI_GUID gEfiLoadedImageProtocolGuid =
    { 0x5B1B31A1, 0x9562, 0x11D2, { 0x8E, 0x3F, 0x00, 0xA0, 0xC9, 0x69, 0x72, 0x3B } };

static EFI_GUID gEfiDevicePathProtocolGuid =
    { 0x09576E91, 0x6D3F, 0x11D2, { 0x8E, 0x39, 0x00, 0xA0, 0xC9, 0x69, 0x72, 0x3B } };

static EFI_GUID gEfiBlockIoProtocolGuid =
    { 0x964E5B21, 0x6459, 0x11D2, { 0x8E, 0x39, 0x00, 0xA0, 0xC9, 0x69, 0x72, 0x3B } };

static EFI_GUID gEfiSimpleFileSystemProtocolGuid =
    { 0x0964E5B22, 0x6459, 0x11D2, { 0x8E, 0x39, 0x00, 0xA0, 0xC9, 0x69, 0x72, 0x3B } };

static EFI_GUID gEfiFileInfoGuid =
    { 0x09576E92, 0x6D3F, 0x11D2, { 0x8E, 0x39, 0x00, 0xA0, 0xC9, 0x69, 0x72, 0x3B } };

static EFI_GUID gEfiPciIoProtocolGuid =
    { 0x4CF5B200, 0x68B8, 0x4CA5, { 0x9E, 0xEC, 0xB2, 0x3E, 0x3F, 0x50, 0x02, 0x9A } };

#endif /* EFI_MIN_H */
