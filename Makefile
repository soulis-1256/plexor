# Plexor — Power-Cut & Crash-Resilient A/B OS OTA Engine for QNX Neutrino 8.0
#
# Docker is required for all builds and QEMU verification tests.
# Invoking any build/test target from the host transparently executes it inside
# the pinned Plexor container via tools/docker-dev.sh.
SHELL := /bin/bash
BUILD := build
DOCKER_IMAGE ?= plexor-dev:latest
QNX_ENV := /opt/qnx800/qnxsdp-env.sh

LIBMETA_SRCS := qnx/libmeta/plexor_gpt.c qnx/libmeta/plexor_meta_io.c
LIBMETA_HDRS := include/plexor_meta.h include/plexor_gpt.h include/plexor_meta_io.h
CRYPTO_SRCS  := qnx/libmeta/plexor_bundle_crypto.c
BUNDLE_HDRS  := include/plexor_bundle.h
WDT_HAL_SRCS := qnx/wdt/wdt_i6300esb.c
WDT_SRCS     := $(WDT_HAL_SRCS) qnx/wdt/plexor_wdt_cli.c
WDT_HDRS     := include/plexor_wdt_hal.h
AGENT_SRCS   := qnx/agent/plexor_ota.c qnx/agent/plexor_status.c qnx/agent/plexor_resmgr.c qnx/agent/plexord.c
AGENT_HDRS   := qnx/agent/plexor_ota.h qnx/agent/plexor_status.h qnx/agent/plexor_resmgr.h
VERIFY_SRCS  := qnx/verify/plexor_verify.c

.PHONY: all clean image shell uefi tools dev-keys qnx-wdt qnx-agent qnx-verify ifs bundles \
        disk-hang disk-good disk-ota run-hang run-good run-ota console-ui console console-dev smoke

CONSOLE_PORT ?= 3000
VITE_PORT    ?= 5173
OTA_PORT     ?= 8080

ifneq ($(PLEXOR_IN_DOCKER),1)

# --- Host-side entrypoints (automatically dispatched into Docker) ---

all uefi tools dev-keys qnx-wdt qnx-agent qnx-verify ifs bundles disk-hang disk-good disk-ota run-hang run-good console-ui smoke:
	@PLEXOR_DOCKER_NAME="plexor-$@-$$$$" ./tools/docker-dev.sh "make $@"

run-ota:
	@PLEXOR_DOCKER_NAME="plexor-ota-$$$$" PLEXOR_DOCKER_PORTS="127.0.0.1:$(OTA_PORT):8080" \
	    ./tools/docker-dev.sh "make run-ota"

console:
	@rc=0; PLEXOR_DOCKER_NAME="plexor-console-$$$$" PLEXOR_DOCKER_PORTS="127.0.0.1:$(CONSOLE_PORT):$(CONSOLE_PORT)" \
	    ./tools/docker-dev.sh "make console CONSOLE_PORT=$(CONSOLE_PORT)" || rc=$$?; \
	    [ "$$rc" -eq 0 ] || [ "$$rc" -eq 130 ] || exit "$$rc"

console-dev:
	@rc=0; PLEXOR_DOCKER_NAME="plexor-console-dev-$$$$" PLEXOR_DOCKER_PORTS="127.0.0.1:$(CONSOLE_PORT):$(CONSOLE_PORT) 127.0.0.1:$(VITE_PORT):$(VITE_PORT)" \
	    ./tools/docker-dev.sh "make console-dev CONSOLE_PORT=$(CONSOLE_PORT) VITE_PORT=$(VITE_PORT)" || rc=$$?; \
	    [ "$$rc" -eq 0 ] || [ "$$rc" -eq 130 ] || exit "$$rc"

image:
	docker build --network=host -t $(DOCKER_IMAGE) .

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
$(BUILD)/BOOTX64.EFI: uefi/bootx64.c uefi/efi_min.h include/plexor_meta.h | $(BUILD)
	clang --target=x86_64-unknown-windows -ffreestanding -fno-stack-protector \
	      -fno-stack-check -mno-stack-arg-probe -fshort-wchar -mno-red-zone \
	      -Wall -Wextra -Werror -O2 -Iinclude -c uefi/bootx64.c -o $(BUILD)/bootx64.o
	lld-link /subsystem:efi_application /entry:efi_main /nodefaultlib \
	         /out:$(BUILD)/BOOTX64.EFI $(BUILD)/bootx64.o

# 2. Host CLIs: plexor-meta (ping-pong metadata) & plexor-bundle (Ed25519 + SHA-256 signer)
tools: $(BUILD)/plexor-meta $(BUILD)/plexor-bundle

$(BUILD)/plexor-meta: tools/plexor_meta_tool.c $(LIBMETA_SRCS) $(LIBMETA_HDRS) | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude \
	      tools/plexor_meta_tool.c $(LIBMETA_SRCS) -o $@

$(BUILD)/plexor-bundle: tools/plexor_bundle_tool.c $(CRYPTO_SRCS) $(BUNDLE_HDRS) include/plexor_meta.h | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -O2 -Iinclude \
	      tools/plexor_bundle_tool.c $(CRYPTO_SRCS) -lcrypto -o $@

# Ephemeral dev Ed25519 keypair inside build/ (never committed to Git)
dev-keys: $(BUILD)/dev-keys/pub.pem
$(BUILD)/dev-keys/pub.pem: $(BUILD)/plexor-bundle | $(BUILD)
	mkdir -p $(BUILD)/dev-keys
	$(BUILD)/plexor-bundle keygen $(BUILD)/dev-keys/priv.pem $(BUILD)/dev-keys/pub.pem

$(BUILD)/dev-keys/priv.pem: $(BUILD)/dev-keys/pub.pem

# 3. QNX 8.0 target watchdog + GPT/metadata CLI (modular HAL + libmeta)
qnx-wdt: $(BUILD)/plexor-wdt
$(BUILD)/plexor-wdt: $(WDT_SRCS) $(LIBMETA_SRCS) $(LIBMETA_HDRS) $(WDT_HDRS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude \
	    $(WDT_SRCS) $(LIBMETA_SRCS) -lpci -o $@

# 3b. QNX 8.0 target OTA & telemetry daemon (/dev/ota resmgr + HTTP :8080 + Ed25519/SHA-256)
qnx-agent: $(BUILD)/plexord
$(BUILD)/plexord: $(AGENT_SRCS) $(AGENT_HDRS) $(CRYPTO_SRCS) $(BUNDLE_HDRS) \
                  $(WDT_HAL_SRCS) $(LIBMETA_SRCS) $(LIBMETA_HDRS) $(WDT_HDRS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 -Iinclude -Iqnx/agent \
	    $(AGENT_SRCS) $(CRYPTO_SRCS) $(WDT_HAL_SRCS) $(LIBMETA_SRCS) \
	    -lcrypto -lsocket -lpci -o $@

# 3c. QNX 8.0 one-shot deterministic boot verifier (exits cleanly after commit & WDT disarm)
qnx-verify: $(BUILD)/plexor-verify
$(BUILD)/plexor-verify: $(VERIFY_SRCS) | $(BUILD)
	source $(QNX_ENV) && \
	qcc -Vgcc_ntox86_64 -std=gnu11 -Wall -Wextra -Werror -O2 \
	    $(VERIFY_SRCS) -lsocket -lcrypto -o $@

# 4. Slot-agnostic QNX 8.0 UEFI IFS images (v1.0.0 baseline, v2.0.0, v3.0.0, fault hang)
ifs: $(BUILD)/OS_V1.EFI $(BUILD)/OS_V2.EFI $(BUILD)/OS_V3.EFI $(BUILD)/SLOT_B_HANG.EFI

$(BUILD)/os_v1.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/1.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/os_v2.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/2.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/os_v3.build: images/slot_healthy.build.in | $(BUILD)
	sed -e 's/@VERSION@/3.0.0/g' images/slot_healthy.build.in > $@

$(BUILD)/OS_V1.EFI: $(BUILD)/os_v1.build images/slot_init.sh $(BUILD)/plexor-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v1.build $@ > $(BUILD)/os_v1.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v1.sym 2>/dev/null || true

$(BUILD)/OS_V2.EFI: $(BUILD)/os_v2.build images/slot_init.sh $(BUILD)/plexor-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v2.build $@ > $(BUILD)/os_v2.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v2.sym 2>/dev/null || true

$(BUILD)/OS_V3.EFI: $(BUILD)/os_v3.build images/slot_init.sh $(BUILD)/plexor-wdt | $(BUILD)
	source $(QNX_ENV) && mkifs -v $(BUILD)/os_v3.build $@ > $(BUILD)/os_v3.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-v3.sym 2>/dev/null || true

$(BUILD)/SLOT_B_HANG.EFI: images/slot_hang.build | $(BUILD)
	source $(QNX_ENV) && mkifs -v images/slot_hang.build $@ > $(BUILD)/slot_b_hang.mkifs.log 2>&1
	@mv -f procnto-smp-instr.sym $(BUILD)/procnto-slot-b-hang.sym 2>/dev/null || true

# 5. Read-only FAT32 ESP (hosts BOOTX64.EFI ONLY — IFS_A/IFS_B live in raw GPT partitions)
$(BUILD)/esp.img: $(BUILD)/BOOTX64.EFI | $(BUILD)
	rm -f $@
	truncate -s 64M $@
	mkfs.fat -F 32 -n PLEXORESP $@ >/dev/null
	mmd -i $@ ::/EFI ::/EFI/BOOT
	mcopy -i $@ $(BUILD)/BOOTX64.EFI ::/EFI/BOOT/BOOTX64.EFI

# 6. Slot-agnostic QNX6 /system rootfs (io-sock, VirtIO NIC, DHCP, OpenSSL 3, plexord, plexor-verify) + DATA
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
	sed -e 's/^VERSION=@VERSION@/VERSION=2.0.0-badcheck/' -e 's/@VERSION@/2.0.0/g' -e 's/@BUILD@/fault-selftest-fail/g' \
	    images/system.build.in > $@
	printf '\n# Fault-injection verification hook (vetoes trial boot -> WDT rollback)\n[perms=0755] etc/plexor/checks.d/50-app-selftest=images/check_fail_selftest.sh\n' >> $@

$(BUILD)/root_v3_badcheck.build: images/system.build.in | $(BUILD)
	sed -e 's/^VERSION=@VERSION@/VERSION=3.0.0-badcheck/' -e 's/@VERSION@/3.0.0/g' -e 's/@BUILD@/fault-selftest-fail/g' \
	    images/system.build.in > $@
	printf '\n# Fault-injection verification hook (vetoes trial boot -> WDT rollback)\n[perms=0755] etc/plexor/checks.d/50-app-selftest=images/check_fail_selftest.sh\n' >> $@

$(BUILD)/root_v1.img: $(BUILD)/root_v1.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/plexord $(BUILD)/plexor-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v1.build $@

$(BUILD)/root_v2.img: $(BUILD)/root_v2.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/plexord $(BUILD)/plexor-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v2.build $@

$(BUILD)/root_v3.img: $(BUILD)/root_v3.build images/dhcpcd_hook.sh images/check_core_devs.sh \
                      $(BUILD)/plexord $(BUILD)/plexor-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v3.build $@

$(BUILD)/root_v2_badcheck.img: $(BUILD)/root_v2_badcheck.build images/dhcpcd_hook.sh \
                               images/check_core_devs.sh images/check_fail_selftest.sh \
                               $(BUILD)/plexord $(BUILD)/plexor-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v2_badcheck.build $@

$(BUILD)/root_v3_badcheck.img: $(BUILD)/root_v3_badcheck.build images/dhcpcd_hook.sh \
                               images/check_core_devs.sh images/check_fail_selftest.sh \
                               $(BUILD)/plexord $(BUILD)/plexor-verify $(BUILD)/dev-keys/pub.pem | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n $(BUILD)/root_v3_badcheck.build $@

$(BUILD)/data.img: images/data.build | $(BUILD)
	source $(QNX_ENV) && mkqnx6fsimg -n images/data.build $@

# 7. Signed full-OS .pxb update bundles (Ed25519 + SHA-256)
bundles: $(BUILD)/update-v2.0.0.pxb $(BUILD)/update-v3.0.0.pxb $(BUILD)/update-v2-hang.pxb \
         $(BUILD)/update-v3-hang.pxb $(BUILD)/update-v2-badcheck.pxb $(BUILD)/update-v3-badcheck.pxb \
         $(BUILD)/update-v1-downgrade.pxb

$(BUILD)/update-v2.0.0.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V2.EFI $(BUILD)/root_v2.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 2.0.0 --epoch 2 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V2.EFI --root $(BUILD)/root_v2.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v3.0.0.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V3.EFI $(BUILD)/root_v3.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 3.0.0 --epoch 3 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V3.EFI --root $(BUILD)/root_v3.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v2-hang.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/SLOT_B_HANG.EFI $(BUILD)/root_v2.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 2.0.0-hang --epoch 2 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/SLOT_B_HANG.EFI --root $(BUILD)/root_v2.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v3-hang.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/SLOT_B_HANG.EFI $(BUILD)/root_v3.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 3.0.0-hang --epoch 3 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/SLOT_B_HANG.EFI --root $(BUILD)/root_v3.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v2-badcheck.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V2.EFI $(BUILD)/root_v2_badcheck.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 2.0.0-badcheck --epoch 2 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V2.EFI --root $(BUILD)/root_v2_badcheck.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v3-badcheck.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V3.EFI $(BUILD)/root_v3_badcheck.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 3.0.0-badcheck --epoch 3 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V3.EFI --root $(BUILD)/root_v3_badcheck.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

$(BUILD)/update-v1-downgrade.pxb: $(BUILD)/plexor-bundle $(BUILD)/dev-keys/priv.pem $(BUILD)/OS_V1.EFI $(BUILD)/root_v1.img
	$(BUILD)/plexor-bundle sign --priv $(BUILD)/dev-keys/priv.pem \
	    --version 1.0.0 --epoch 1 --tries 1 --wdt 8 \
	    --ifs $(BUILD)/OS_V1.EFI --root $(BUILD)/root_v1.img --out $@
	$(BUILD)/plexor-bundle verify --pub $(BUILD)/dev-keys/pub.pem $@

# 8. Full 7-partition GPT disk images (ESP, PLEXOR_META, IFS_A, IFS_B, ROOT_A, ROOT_B, DATA)
disk-hang: $(BUILD)/plexor-disk-hang.img
$(BUILD)/plexor-disk-hang.img: $(BUILD)/esp.img $(BUILD)/plexor-meta \
                                $(BUILD)/OS_V1.EFI $(BUILD)/SLOT_B_HANG.EFI \
                                $(BUILD)/root_v1.img $(BUILD)/root_v2.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/plexor-meta init $(BUILD)/plexor_meta-hang.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/SLOT_B_HANG.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/plexor_meta-hang.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/SLOT_B_HANG.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v2.img --data $(BUILD)/data.img \
	    --out $@

disk-good: $(BUILD)/plexor-disk-good.img
$(BUILD)/plexor-disk-good.img: $(BUILD)/esp.img $(BUILD)/plexor-meta \
                                $(BUILD)/OS_V1.EFI $(BUILD)/OS_V2.EFI \
                                $(BUILD)/root_v1.img $(BUILD)/root_v2.img $(BUILD)/data.img \
                                tools/make_gpt_disk.py
	$(BUILD)/plexor-meta init $(BUILD)/plexor_meta-good.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/OS_V2.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/plexor_meta-good.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/OS_V2.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v2.img --data $(BUILD)/data.img \
	    --out $@

disk-ota: $(BUILD)/plexor-disk-ota.img
$(BUILD)/plexor-disk-ota.img: $(BUILD)/esp.img $(BUILD)/plexor-meta \
                               $(BUILD)/OS_V1.EFI $(BUILD)/root_v1.img $(BUILD)/data.img \
                               tools/make_gpt_disk.py
	$(BUILD)/plexor-meta init $(BUILD)/plexor_meta-ota.bin A 10 1 \
	    $$(stat -c '%s' $(BUILD)/OS_V1.EFI) $$(stat -c '%s' $(BUILD)/OS_V1.EFI)
	python3 tools/make_gpt_disk.py \
	    --esp $(BUILD)/esp.img --meta $(BUILD)/plexor_meta-ota.bin \
	    --ifs-a $(BUILD)/OS_V1.EFI --ifs-b $(BUILD)/OS_V1.EFI \
	    --root-a $(BUILD)/root_v1.img --root-b $(BUILD)/root_v1.img --data $(BUILD)/data.img \
	    --out $@

run-hang: disk-hang
	cp $(BUILD)/plexor-disk-hang.img $(BUILD)/run-hang.img
	$(BUILD)/plexor-meta trial $(BUILD)/run-hang.img B 1 8
	./tools/run_qemu.sh $(BUILD)/run-hang.img

run-good: disk-good
	cp $(BUILD)/plexor-disk-good.img $(BUILD)/run-good.img
	$(BUILD)/plexor-meta trial $(BUILD)/run-good.img B 1 8
	./tools/run_qemu.sh $(BUILD)/run-good.img

run-ota: disk-ota bundles
	cp $(BUILD)/plexor-disk-ota.img $(BUILD)/run-ota.img
	./tools/run_qemu.sh $(BUILD)/run-ota.img

# 9. SolidJS Mission Control Web Console (Bun 1.4.5, pre-baked offline deps in /opt/console-deps)
CONSOLE_UI_SRCS := $(shell find host/console/src host/console/index.html host/console/package.json host/console/bun.lock host/console/vite.config.ts host/console/tsconfig.json 2>/dev/null)
host/console/node_modules/.installed: host/console/package.json host/console/bun.lock
	@if [ -d /opt/console-deps/node_modules ] && \
	    cmp -s host/console/package.json /opt/console-deps/package.json && \
	    cmp -s host/console/bun.lock /opt/console-deps/bun.lock; then \
	    rm -rf host/console/node_modules && cp -rP --preserve=mode /opt/console-deps/node_modules host/console/node_modules; \
	else \
	    (cd host/console && bun install --frozen-lockfile); \
	fi && touch $@

console-ui: $(BUILD)/console-dist/index.html
$(BUILD)/console-dist/index.html: host/console/node_modules/.installed $(CONSOLE_UI_SRCS) | $(BUILD)
	cd host/console && bun run --bun typecheck && bun run --bun build

console: disk-ota bundles tools console-ui
	python3 host/console/server.py --host 0.0.0.0 --port $(CONSOLE_PORT)

console-dev: disk-ota bundles tools host/console/node_modules/.installed
	CONSOLE_PORT=$(CONSOLE_PORT) VITE_PORT=$(VITE_PORT) bash host/console/dev.sh

$(BUILD)/uefi-meta-test: tests/uefi_meta_test.c uefi/bootx64.c uefi/efi_min.h include/plexor_meta.h | $(BUILD)
	clang -std=c11 -Wall -Wextra -Werror -fno-builtin -Iinclude $< -o $@

smoke: disk-hang disk-good disk-ota bundles $(BUILD)/uefi-meta-test
	$(BUILD)/uefi-meta-test
	python3 tests/smoke_test.py

clean:
	rm -rf $(BUILD)

endif
