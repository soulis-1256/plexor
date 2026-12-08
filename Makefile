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
CRYPTO_SRCS  := qnx/libmeta/qguard_bundle_crypto.c
BUNDLE_HDRS  := include/qguard_bundle.h
WDT_HAL_SRCS := qnx/wdt/wdt_i6300esb.c
WDT_SRCS     := $(WDT_HAL_SRCS) qnx/wdt/qguard_wdt_cli.c
WDT_HDRS     := include/qguard_wdt_hal.h
AGENT_SRCS   := qnx/agent/qguard_ota.c qnx/agent/qguard_status.c qnx/agent/qguard_resmgr.c qnx/agent/qguardd.c
AGENT_HDRS   := qnx/agent/qguard_ota.h qnx/agent/qguard_status.h qnx/agent/qguard_resmgr.h
VERIFY_SRCS  := qnx/verify/qguard_verify.c

.PHONY: all clean image shell uefi tools dev-keys qnx-wdt qnx-agent qnx-verify ifs bundles \
        disk-hang disk-good disk-ota run-hang run-good run-ota console-ui console console-dev smoke

CONSOLE_PORT ?= 3000
VITE_PORT    ?= 5173

ifneq ($(QGUARD_IN_DOCKER),1)

# --- Host-side entrypoints (automatically dispatched into Docker) ---

all uefi tools dev-keys qnx-wdt qnx-agent qnx-verify ifs bundles disk-hang disk-good disk-ota run-hang run-good run-ota console-ui smoke:
	@QGUARD_DOCKER_NAME="qguard-$@-$$$$" ./tools/docker-dev.sh "make $@"

console:
	@rc=0; QGUARD_DOCKER_NAME="qguard-console-$$$$" QGUARD_DOCKER_PORTS="$(CONSOLE_PORT):$(CONSOLE_PORT)" \
	    ./tools/docker-dev.sh "make console CONSOLE_PORT=$(CONSOLE_PORT)" || rc=$$?; \
	    [ "$$rc" -eq 0 ] || [ "$$rc" -eq 130 ] || exit "$$rc"

console-dev:
	@rc=0; QGUARD_DOCKER_NAME="qguard-console-dev-$$$$" QGUARD_DOCKER_PORTS="$(CONSOLE_PORT):$(CONSOLE_PORT) $(VITE_PORT):$(VITE_PORT)" \
	    ./tools/docker-dev.sh "make console-dev CONSOLE_PORT=$(CONSOLE_PORT) VITE_PORT=$(VITE_PORT)" || rc=$$?; \
	    [ "$$rc" -eq 0 ] || [ "$$rc" -eq 130 ] || exit "$$rc"

image:
	docker build -t $(DOCKER_IMAGE) .

shell:
	@./tools/docker-dev.sh

clean:
	rm -rf $(BUILD)

else

# --- Container-side build & verification recipes ---

all: disk-ota bundles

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

# 2. Host CLIs: qguard-meta (ping-pong metadata) & qguard-bundle (Ed25519 + SHA-256 signer)
tools: $(BUILD)/qguard-meta $(BUILD)/qguard-bundle

$(BUILD)/qguard-meta: tools/qguard_meta_tool.c $(LIBMETA_SRCS) $(LIBMETA_HDRS) | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude \
	      tools/qguard_meta_tool.c $(LIBMETA_SRCS) -o $@

$(BUILD)/qguard-bundle: tools/qguard_bundle_tool.c $(CRYPTO_SRCS) $(BUNDLE_HDRS) include/qguard_meta.h | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude \
	      tools/qguard_bundle_tool.c $(CRYPTO_SRCS) -lcrypto -o $@

# Ephemeral dev Ed25519 keypair inside build/ (never committed to Git)
dev-keys: $(BUILD)/dev-keys/pub.pem
$(BUILD)/dev-keys/pub.pem: $(BUILD)/qguard-bundle | $(BUILD)
	mkdir -p $(BUILD)/dev-keys
	$(BUILD)/qguard-bundle keygen $(BUILD)/dev-keys/priv.pem $(BUILD)/dev-keys/pub.pem

$(BUILD)/dev-keys/priv.pem: $(BUILD)/dev-keys/pub.pem

# 3. QNX 8.0 target watchdog + GPT/metadata CLI (modular HAL + libmeta)
qnx-wdt: $(BUILD)/qguard-wdt
$(BUILD)/qguard-wdt: $(WDT_SRCS) $(LIBMETA_SRCS) $(LIBMETA_HDRS) $(WDT_HDRS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude \
	    $(WDT_SRCS) $(LIBMETA_SRCS) -lpci -o $@

# 3b. QNX 8.0 target OTA & telemetry daemon (/dev/ota resmgr + HTTP :8080 + Ed25519/SHA-256)
qnx-agent: $(BUILD)/qguardd
$(BUILD)/qguardd: $(AGENT_SRCS) $(AGENT_HDRS) $(CRYPTO_SRCS) $(BUNDLE_HDRS) \
                  $(WDT_HAL_SRCS) $(LIBMETA_SRCS) $(LIBMETA_HDRS) $(WDT_HDRS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude -Iqnx/agent \
	    $(AGENT_SRCS) $(CRYPTO_SRCS) $(WDT_HAL_SRCS) $(LIBMETA_SRCS) \
	    -lcrypto -lsocket -lpci -o $@

# 3c. QNX 8.0 one-shot deterministic boot verifier (exits cleanly after commit & WDT disarm)
qnx-verify: $(BUILD)/qguard-verify
$(BUILD)/qguard-verify: $(VERIFY_SRCS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 \
	    $(VERIFY_SRCS) -lsocket -o $@

# 4. Slot-agnostic QNX 8.0 UEFI IFS images (v1.0.0 baseline, v2.0.0, v3.0.0, fault hang)
ifs: $(BUILD)/OS_V1.EFI $(BUILD)/OS_V2.EFI $(BUILD)/OS_V3.EFI $(BUILD)/SLOT_B_HANG.EFI

$(BUILD)/os_v1.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/1.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/os_v2.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/2.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/os_v3.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/3.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/OS_V1.EFI: $(BUILD)/os_v1.build images/slot_init.sh $(BUILD)/qguard-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v1.build $@ > $(BUILD)/os_v1.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v1.sym 2>/dev/null || true

$(BUILD)/OS_V2.EFI: $(BUILD)/os_v2.build images/slot_init.sh $(BUILD)/qguard-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v2.build $@ > $(BUILD)/os_v2.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v2.sym 2>/dev/null || true

$(BUILD)/OS_V3.EFI: $(BUILD)/os_v3.build images/slot_init.sh $(BUILD)/qguard-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v3.build $@ > $(BUILD)/os_v3.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v3.sym 2>/dev/null || true

$(BUILD)/SLOT_B_HANG.EFI: images/slot_hang.build | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_hang.build $@ > $(BUILD)/slot_b_hang.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-hang.sym 2>/dev/null || true

# 5. Read-only FAT32 ESP (hosts BOOTX64.EFI ONLY — IFS_A/IFS_B live in raw GPT partitions)
$(BUILD)/esp.img: $(BUILD)/BOOTX64.EFI | $(BUILD)
	rm -f $@
	truncate -s 64M $@
	mkfs.fat -F 32 -n QGUARDESP $@ >/dev/null
	mmd -i $@ ::/EFI ::/EFI/BOOT
	mcopy -i $@ $(BUILD)/BOOTX64.EFI ::/EFI/BOOT/BOOTX64.EFI

# 6. Slot-agnostic QNX6 /system rootfs (io-sock, VirtIO NIC, DHCP, OpenSSL 3, qguardd, qguard-verify) + DATA
$(BUILD)/root_v1.build: images/system.build.in | $(BUILD)
	sed -e 's/@VERSION@/1.0.0/g' -e 's/@BUILD@/healthy-baseline/g' \
	    images/system.build.in > $@

$(BUILD)/root_v2.build: images/system.build.in | $(BUILD)
	sed -e 's/@VERSION@/2.0.0/g' -e 's/@BUILD@/candidate-release/g' \
	    images/system.build.in > $@

$(BUILD)/root_v3.build: images/system.build.in | $(BUILD)
	sed -e 's/@VERSION@/3.0.0/g' -e 's/@BUILD@/roundtrip-release/g' \
	    images/system.build.in > $@

$(BUILD)/root_v2_badcheck.build: images/system.build.in | $(BUILD)
	sed -e 's/@VERSION@/2.0.0-badcheck/g' -e 's/@BUILD@/fault-selftest-fail/g' \
	    images/system.build.in > $@
	printf '\n# Fault-injection verification hook (vetoes trial boot -> WDT rollback)\n[perms=0755] etc/qguard/checks.d/50-app-selftest=images/check_fail_selftest.sh\n' >> $@

$(BUILD)/root_v1.img: $(BUILD)/root_v1.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/qguardd $(BUILD)/qguard-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v1.build $@

$(BUILD)/root_v2.img: $(BUILD)/root_v2.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/qguardd $(BUILD)/qguard-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v2.build $@

$(BUILD)/root_v3.img: $(BUILD)/root_v3.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/qguardd $(BUILD)/qguard-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v3.build $@

$(BUILD)/root_v2_badcheck.img: $(BUILD)/root_v2_badcheck.build images/dhcpcd_hook.sh \
                               images/check_core_devs.sh images/check_fail_selftest.sh \
                               $(BUILD)/qguardd $(BUILD)/qguard-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v2_badcheck.build $@

$(BUILD)/data.img: images/data.build | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n images/data.build $@

# 7. Signed full-OS .qgb update bundles (Ed25519 + SHA-256)
bundles: $(BUILD)/update-v2.0.0.qgb $(BUILD)/update-v3.0.0.qgb $(BUILD)/update-v2-hang.qgb \
         $(BUILD)/update-v2-badcheck.qgb $(BUILD)/update-v1-downgrade.qgb

$(BUILD)/update-v2.0.0.qgb: $(BUILD)/qguard-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V2.EFI $(BUILD)/root_v2.img
	$(BUILD)/qguard-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 2.0.0 --epoch 2 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V2.EFI --root $(BUILD)/root_v2.img --out $@
	$(BUILD)/qguard-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v3.0.0.qgb: $(BUILD)/qguard-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V3.EFI $(BUILD)/root_v3.img
	$(BUILD)/qguard-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 3.0.0 --epoch 3 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V3.EFI --root $(BUILD)/root_v3.img --out $@
	$(BUILD)/qguard-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v2-hang.qgb: $(BUILD)/qguard-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/SLOT_B_HANG.EFI $(BUILD)/root_v3.img
	$(BUILD)/qguard-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 3.0.0-hang --epoch 3 --tries 1 --wdt 6 \
	    --ifs $(BUILD)/SLOT_B_HANG.EFI --root $(BUILD)/root_v3.img --out $@
	$(BUILD)/qguard-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v2-badcheck.qgb: $(BUILD)/qguard-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V2.EFI $(BUILD)/root_v2_badcheck.img
	$(BUILD)/qguard-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 2.0.0-badcheck --epoch 3 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V2.EFI --root $(BUILD)/root_v2_badcheck.img --out $@
	$(BUILD)/qguard-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v1-downgrade.qgb: $(BUILD)/qguard-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V1.EFI $(BUILD)/root_v1.img
	$(BUILD)/qguard-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 1.0.0 --epoch 1 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V1.EFI --root $(BUILD)/root_v1.img --out $@
	$(BUILD)/qguard-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

# 8. Full 7-partition GPT disk images (ESP, QGUARD_META, IFS_A, IFS_B, ROOT_A, ROOT_B, DATA)
disk-hang: $(BUILD)/qguard-disk-hang.img
$(BUILD)/qguard-disk-hang.img: $(BUILD)/esp.img $(BUILD)/qguard-meta \
                                $(BUILD)/OS_V1.EFI $(BUILD)/SLOT_B_HANG.EFI \
                                $(BUILD)/root_v1.img $(BUILD)/root_v2.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/qguard-meta init $(BUILD)/qguard_meta-hang.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/SLOT_B_HANG.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/qguard_meta-hang.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/SLOT_B_HANG.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v2.img --data $(BUILD)/data.img \
	    --out $@

disk-good: $(BUILD)/qguard-disk-good.img
$(BUILD)/qguard-disk-good.img: $(BUILD)/esp.img $(BUILD)/qguard-meta \
                                $(BUILD)/OS_V1.EFI $(BUILD)/OS_V2.EFI \
                                $(BUILD)/root_v1.img $(BUILD)/root_v2.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/qguard-meta init $(BUILD)/qguard_meta-good.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/OS_V2.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/qguard_meta-good.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/OS_V2.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v2.img --data $(BUILD)/data.img \
	    --out $@

disk-ota: $(BUILD)/qguard-disk-ota.img
$(BUILD)/qguard-disk-ota.img: $(BUILD)/esp.img $(BUILD)/qguard-meta \
                               $(BUILD)/OS_V1.EFI $(BUILD)/root_v1.img $(BUILD)/data.img \
                               tools/make_gpt_disk.py
	$(BUILD)/qguard-meta init $(BUILD)/qguard_meta-ota.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/OS_V1.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/qguard_meta-ota.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/OS_V1.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v1.img --data $(BUILD)/data.img \
	    --out $@

run-hang: disk-hang
	./tools/run_qemu.sh $(BUILD)/qguard-disk-hang.img

run-good: disk-good
	./tools/run_qemu.sh $(BUILD)/qguard-disk-good.img

run-ota: disk-ota bundles
	./tools/run_qemu.sh $(BUILD)/qguard-disk-ota.img

# 9. SolidJS Mission Control Web Console
CONSOLE_UI_SRCS := $(shell find host/console/src host/console/index.html host/console/package.json host/console/package-lock.json host/console/vite.config.ts host/console/tsconfig.json 2>/dev/null)
host/console/node_modules/.installed: host/console/package.json $(wildcard host/console/package-lock.json)
	cd host/console && ( [ -f package-lock.json ] && npm ci --no-audit --no-fund || npm install --no-audit --no-fund ) && touch node_modules/.installed

console-ui: $(BUILD)/console-dist/index.html
$(BUILD)/console-dist/index.html: host/console/node_modules/.installed $(CONSOLE_UI_SRCS) | $(BUILD)
	cd host/console && npm run typecheck && npm run build

console: disk-ota bundles tools console-ui
	python3 host/console/server.py --host 0.0.0.0 --port $(CONSOLE_PORT)

console-dev: disk-ota bundles tools host/console/node_modules/.installed
	CONSOLE_PORT=$(CONSOLE_PORT) VITE_PORT=$(VITE_PORT) bash host/console/dev.sh

smoke: disk-hang disk-good disk-ota bundles
	python3 tests/smoke_test.py

clean:
	rm -rf $(BUILD)

endif
