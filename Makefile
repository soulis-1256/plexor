# QNX 8.0 Power-Cut & Crash-Resilient A/B OS OTA Engine (QOTA)
#
# Docker is required for all builds and QEMU verification tests.
# Invoking any build/test target from the host transparently executes it inside
# the pinned QOTA container via tools/docker-dev.sh.
SHELL := /bin/bash
BUILD := build
DOCKER_IMAGE ?= qota-dev:latest
QNX_ENV := /opt/qnx800/qnxsdp-env.sh

.PHONY: all clean image shell uefi tools qnx-wdt ifs disk-hang disk-good run-hang run-good smoke

ifneq ($(QOTA_IN_DOCKER),1)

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
$(BUILD)/BOOTX64.EFI: uefi/bootx64.c uefi/efi_min.h include/qota_meta.h | $(BUILD)
	clang --target=x86_64-unknown-windows -ffreestanding -fno-stack-protector \
	      -fno-stack-check -mno-stack-arg-probe -fshort-wchar -mno-red-zone \
	      -Wall -Wextra -Werror -O2 -Iinclude -c uefi/bootx64.c -o $(BUILD)/bootx64.o
	lld-link /subsystem:efi_application /entry:efi_main /nodefaultlib \
	         /out:$(BUILD)/BOOTX64.EFI $(BUILD)/bootx64.o

# 2. Host OTA_META CLI
tools: $(BUILD)/qota_meta_tool
$(BUILD)/qota_meta_tool: tools/qota_meta_tool.c include/qota_meta.h | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude tools/qota_meta_tool.c -o $(BUILD)/qota_meta_tool

# 3. QNX 8.0 target watchdog + OTA_META CLI
qnx-wdt: $(BUILD)/qota_wdt
$(BUILD)/qota_wdt: qnx/wdt/qota_wdt.c include/qota_meta.h | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude \
	    qnx/wdt/qota_wdt.c -lpci -o $(BUILD)/qota_wdt

# 4. QNX 8.0 UEFI IFS images (Slot A healthy, Slot B hang, Slot B healthy)
ifs: $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_HANG.EFI $(BUILD)/SLOT_B_GOOD.EFI

$(BUILD)/SLOT_A.EFI: images/slot_a.build $(BUILD)/qota_wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_a.build $(BUILD)/SLOT_A.EFI > $(BUILD)/slot_a.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-a.sym 2>/dev/null || true

$(BUILD)/SLOT_B_HANG.EFI: images/slot_b_hang.build | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_b_hang.build $(BUILD)/SLOT_B_HANG.EFI > $(BUILD)/slot_b_hang.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-hang.sym 2>/dev/null || true

$(BUILD)/SLOT_B_GOOD.EFI: images/slot_b_good.build $(BUILD)/qota_wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_b_good.build $(BUILD)/SLOT_B_GOOD.EFI > $(BUILD)/slot_b_good.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-good.sym 2>/dev/null || true

# 5. Dual-slot QNX6 rootfs + DATA + FAT32 ESP + raw OTA_META + GPT assembly
$(BUILD)/root_a.img: | $(BUILD)
	rm -rf $(BUILD)/rootfs_a && mkdir -p $(BUILD)/rootfs_a/etc
	printf "SLOT=A\nVERSION=1.0.0\nBUILD=milestone-0-healthy\n" > $(BUILD)/rootfs_a/etc/slot-release
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/rootfs_a $(BUILD)/root_a.img)

$(BUILD)/root_b.img: | $(BUILD)
	rm -rf $(BUILD)/rootfs_b && mkdir -p $(BUILD)/rootfs_b/etc
	printf "SLOT=B\nVERSION=2.0.0\nBUILD=milestone-0-candidate\n" > $(BUILD)/rootfs_b/etc/slot-release
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/rootfs_b $(BUILD)/root_b.img)

$(BUILD)/data.img: | $(BUILD)
	rm -rf $(BUILD)/data_fs && mkdir -p $(BUILD)/data_fs/ota
	printf "persistent-data-ok\n" > $(BUILD)/data_fs/ota/marker.txt
	printf '[num_sectors=65536]\n' | (source $(QNX_ENV) && mkqnx6fsimg -n - $(BUILD)/data_fs $(BUILD)/data.img)

$(BUILD)/ota_meta.bin: $(BUILD)/qota_meta_tool | $(BUILD)
	$(BUILD)/qota_meta_tool init $(BUILD)/ota_meta.bin A 10

# Disk variant with hanging Slot B (proves WDT reset + auto-rollback)
disk-hang: $(BUILD)/qota-disk-hang.img
$(BUILD)/qota-disk-hang.img: $(BUILD)/BOOTX64.EFI $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_HANG.EFI \
                              $(BUILD)/ota_meta.bin $(BUILD)/root_a.img $(BUILD)/root_b.img $(BUILD)/data.img \
                              tools/make_gpt_disk.py
	rm -f $(BUILD)/esp-hang.img
	truncate -s 64M $(BUILD)/esp-hang.img
	mkfs.fat -F 32 -n QOTAESP $(BUILD)/esp-hang.img >/dev/null
	mmd -i $(BUILD)/esp-hang.img ::/EFI ::/EFI/BOOT ::/EFI/QNX
	mcopy -i $(BUILD)/esp-hang.img $(BUILD)/BOOTX64.EFI ::/EFI/BOOT/BOOTX64.EFI
	mcopy -i $(BUILD)/esp-hang.img $(BUILD)/SLOT_A.EFI ::/EFI/QNX/SLOT_A.EFI
	mcopy -i $(BUILD)/esp-hang.img $(BUILD)/SLOT_B_HANG.EFI ::/EFI/QNX/SLOT_B.EFI
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp-hang.img --meta $(BUILD)/ota_meta.bin \
	    --root-a $(BUILD)/root_a.img --root-b $(BUILD)/root_b.img --data $(BUILD)/data.img \
	    --out $(BUILD)/qota-disk-hang.img

# Disk variant with healthy Slot B (proves clean A -> B trial commit)
disk-good: $(BUILD)/qota-disk-good.img
$(BUILD)/qota-disk-good.img: $(BUILD)/BOOTX64.EFI $(BUILD)/SLOT_A.EFI $(BUILD)/SLOT_B_GOOD.EFI \
                              $(BUILD)/ota_meta.bin $(BUILD)/root_a.img $(BUILD)/root_b.img $(BUILD)/data.img \
                              tools/make_gpt_disk.py
	rm -f $(BUILD)/esp-good.img
	truncate -s 64M $(BUILD)/esp-good.img
	mkfs.fat -F 32 -n QOTAESP $(BUILD)/esp-good.img >/dev/null
	mmd -i $(BUILD)/esp-good.img ::/EFI ::/EFI/BOOT ::/EFI/QNX
	mcopy -i $(BUILD)/esp-good.img $(BUILD)/BOOTX64.EFI ::/EFI/BOOT/BOOTX64.EFI
	mcopy -i $(BUILD)/esp-good.img $(BUILD)/SLOT_A.EFI ::/EFI/QNX/SLOT_A.EFI
	mcopy -i $(BUILD)/esp-good.img $(BUILD)/SLOT_B_GOOD.EFI ::/EFI/QNX/SLOT_B.EFI
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp-good.img --meta $(BUILD)/ota_meta.bin \
	    --root-a $(BUILD)/root_a.img --root-b $(BUILD)/root_b.img --data $(BUILD)/data.img \
	    --out $(BUILD)/qota-disk-good.img

run-hang: disk-hang
	./tools/run_qemu.sh $(BUILD)/qota-disk-hang.img

run-good: disk-good
	./tools/run_qemu.sh $(BUILD)/qota-disk-good.img

smoke: disk-hang disk-good
	python3 tests/m0_smoke_test.py

clean:
	rm -rf $(BUILD)

endif
