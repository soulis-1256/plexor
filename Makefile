# QGuard — Power-Cut & Crash-Resilient A/B OS OTA Engine for QNX Neutrino 8.0
#
# Docker is required for all builds and QEMU verification tests.
# Invoking any build/test target from the host transparently executes it inside
# the pinned QGuard container via tools/docker-dev.sh.
SHELL := /bin/bash
BUILD := build
DOCKER_IMAGE ?= qguard-dev:latest
QNX_ENV := /opt/qnx800/qnxsdp-env.sh

LIBMETA_SRCS := qnx/libmeta/qguard_gpt.c qnx/libmeta/qguard_meta_io.c
LIBMETA_HDRS := include/qguard_meta.h include/qguard_gpt.h include/qguard_meta_io.h
WDT_SRCS     := qnx/wdt/wdt_i6300esb.c qnx/wdt/qguard_wdt_cli.c
WDT_HDRS     := include/qguard_wdt_hal.h

.PHONY: all clean image shell uefi tools qnx-wdt ifs disk-hang disk-good run-hang run-good smoke

ifneq ($(QGUARD_IN_DOCKER),1)

# --- Host-side entrypoints (automatically dispatched into Docker) ---

all uefi tools qnx-wdt ifs disk-hang disk-good run-hang run-good smoke:
	@./tools/docker-dev.sh "make $@"

image:
	docker build -t $(DOCKER_IMAGE) .

shell:
	@./tools/docker-dev.sh

clean:
	rm -rf $(BUILD)

else

# --- Container-side build & verification recipes ---

all: disk-hang

$(BUILD):
	mkdir -p $(BUILD)

# 1. Freestanding UEFI A/B slot switcher (PE32+ x86_64, zero external EFI SDK)
uefi: $(BUILD)/BOOTX64.EFI
$(BUILD)/BOOTX64.EFI: uefi/bootx64.c uefi/efi_min.h include/qguard_meta.h | $(BUILD)
	clang --target=x86_64-unknown-windows -ffreestanding -fno-stack-protector \
	      -fno-stack-check -mno-stack-arg-probe -fshort-wchar -mno-red-zone \
	      -Wall -Wextra -Werror -O2 -Iinclude -c uefi/bootx64.c -o $(BUILD)/bootx64.o
	lld-link /subsystem:efi_application /entry:efi_main /nodefaultlib \
	         /out:$(BUILD)/BOOTX64.EFI $(BUILD)/bootx64.o

# 2. Host QGUARD_META CLI (shares qnx/libmeta implementation with QNX target)
tools: $(BUILD)/qguard-meta
$(BUILD)/qguard-meta: tools/qguard_meta_tool.c $(LIBMETA_SRCS) $(LIBMETA_HDRS) | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude \
	      tools/qguard_meta_tool.c $(LIBMETA_SRCS) -o $(BUILD)/qguard-meta

# 3. QNX 8.0 target watchdog + GPT/metadata CLI (modular HAL + libmeta)
qnx-wdt: $(BUILD)/qguard-wdt
$(BUILD)/qguard-wdt: $(WDT_SRCS) $(LIBMETA_SRCS) $(LIBMETA_HDRS) $(WDT_HDRS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude \
	    $(WDT_SRCS) $(LIBMETA_SRCS) -lpci -o $(BUILD)/qguard-wdt

# 4. QNX 8.0 UEFI IFS images (Slot A healthy v1.0, Slot B healthy v2.0, Slot B hang)
ifs: $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_HANG.EFI $(BUILD)/SLOT_B_GOOD.EFI

$(BUILD)/slot_a.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@SLOT@/A/g' -e 's/@VERSION@/1.0.0/g' -e 's/@ROOT_ROLE@/ROOT_A/g' \
	    images/slot_healthy.build.in > $@

$(BUILD)/slot_b_good.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@SLOT@/B/g' -e 's/@VERSION@/2.0.0/g' -e 's/@ROOT_ROLE@/ROOT_B/g' \
	    images/slot_healthy.build.in > $@

$(BUILD)/SLOT_A.EFI: $(BUILD)/slot_a.build images/slot_init.sh $(BUILD)/qguard-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/slot_a.build $(BUILD)/SLOT_A.EFI > $(BUILD)/slot_a.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-a.sym 2>/dev/null || true

$(BUILD)/SLOT_B_GOOD.EFI: $(BUILD)/slot_b_good.build images/slot_init.sh $(BUILD)/qguard-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/slot_b_good.build $(BUILD)/SLOT_B_GOOD.EFI > $(BUILD)/slot_b_good.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-good.sym 2>/dev/null || true

$(BUILD)/SLOT_B_HANG.EFI: images/slot_hang.build | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_hang.build $(BUILD)/SLOT_B_HANG.EFI > $(BUILD)/slot_b_hang.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-hang.sym 2>/dev/null || true

# 5. Read-only FAT32 ESP (hosts BOOTX64.EFI ONLY — IFS_A/IFS_B live in raw GPT partitions)
$(BUILD)/esp.img: $(BUILD)/BOOTX64.EFI | $(BUILD)
	rm -f $@
	truncate -s 64M $@
	mkfs.fat -F 32 -n QGUARDESP $@ >/dev/null
	mmd -i $@ ::/EFI ::/EFI/BOOT
	mcopy -i $@ $(BUILD)/BOOTX64.EFI ::/EFI/BOOT/BOOTX64.EFI

# 6. Dual-slot QNX6 rootfs + persistent DATA
$(BUILD)/root_a.img: | $(BUILD)
	rm -rf $(BUILD)/rootfs_a && mkdir -p $(BUILD)/rootfs_a/etc
	printf "SLOT=A\nVERSION=1.0.0\nBUILD=healthy-baseline\n" > $(BUILD)/rootfs_a/etc/slot-release
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/rootfs_a $(BUILD)/root_a.img)

$(BUILD)/root_b.img: | $(BUILD)
	rm -rf $(BUILD)/rootfs_b && mkdir -p $(BUILD)/rootfs_b/etc
	printf "SLOT=B\nVERSION=2.0.0\nBUILD=candidate-release\n" > $(BUILD)/rootfs_b/etc/slot-release
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/rootfs_b $(BUILD)/root_b.img)

$(BUILD)/data.img: | $(BUILD)
	rm -rf $(BUILD)/data_fs && mkdir -p $(BUILD)/data_fs/qguard
	printf "persistent-data-ok\n" > $(BUILD)/data_fs/qguard/marker.txt
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/data_fs $(BUILD)/data.img)

# 7. Full 7-partition GPT disk images (ESP, QGUARD_META, IFS_A, IFS_B, ROOT_A, ROOT_B, DATA)
disk-hang: $(BUILD)/qguard-disk-hang.img
$(BUILD)/qguard-disk-hang.img: $(BUILD)/esp.img $(BUILD)/qguard-meta \
                                $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_HANG.EFI \
                                $(BUILD)/root_a.img $(BUILD)/root_b.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/qguard-meta init $(BUILD)/qguard_meta-hang.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/SLOT_A.EFI) $$(stat -c '%s' $(BUILD)/SLOT_B_HANG.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/qguard_meta-hang.bin \
	    --ifs-a $(BUILD)/SLOT_A.EFI --ifs-b $(BUILD)/SLOT_B_HANG.EFI \
	    --root-a $(BUILD)/root_a.img --root-b $(BUILD)/root_b.img --data $(BUILD)/data.img \
	    --out $@

disk-good: $(BUILD)/qguard-disk-good.img
$(BUILD)/qguard-disk-good.img: $(BUILD)/esp.img $(BUILD)/qguard-meta \
                                $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_GOOD.EFI \
                                $(BUILD)/root_a.img $(BUILD)/root_b.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/qguard-meta init $(BUILD)/qguard_meta-good.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/SLOT_A.EFI) $$(stat -c '%s' $(BUILD)/SLOT_B_GOOD.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/qguard_meta-good.bin \
	    --ifs-a $(BUILD)/SLOT_A.EFI --ifs-b $(BUILD)/SLOT_B_GOOD.EFI \
	    --root-a $(BUILD)/root_a.img --root-b $(BUILD)/root_b.img --data $(BUILD)/data.img \
	    --out $@

run-hang: disk-hang
	./tools/run_qemu.sh $(BUILD)/qguard-disk-hang.img

run-good: disk-good
	./tools/run_qemu.sh $(BUILD)/qguard-disk-good.img

smoke: disk-hang disk-good
	python3 tests/smoke_test.py

clean:
	rm -rf $(BUILD)

endif
