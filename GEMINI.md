# GEMINI.md — Engineering Rules & Working Agreements for QGuard

Read [SPEC.md](SPEC.md) and [ROADMAP.md](ROADMAP.md) before modifying code. Every agent contributing to this repository must follow these principles without exception.

## 1. Zero Sunk-Cost Fallacy — Reevaluate Honestly & Refactor Cleanly
- **Never preserve a mistake for "backwards compatibility."** If you discover an architectural flaw, fragile assumption, wrong abstraction, or shortcut from earlier work, say so plainly and fix it at the root — even if that means changing an ABI struct, partition layout, buildfile, or earlier module.
- **Stay intellectually honest.** Verify claims against primary sources, compiler output, and live QEMU runs. Never guess register layouts, library behavior, or test outcomes.
- **Keep an open mind.** Challenge earlier assumptions whenever real runtime evidence or cleaner design suggests a better path.

## 2. Spec-First, Pristine Code — Zero Shortcuts
- Every change must conform to [SPEC.md](SPEC.md). If an architectural decision changes, update [SPEC.md](SPEC.md) in the same commit so code and spec never drift apart.
- Keep [SPEC.md](SPEC.md) and [README.md](README.md) timeless and clean — never mix milestone status, TODOs, or progress logs into them; milestone tracking lives exclusively in [ROADMAP.md](ROADMAP.md).
- **Strict compilation:** `-std=c11` (host/UEFI) or `-std=gnu11` (QNX) with `-Wall -Wextra -Werror`. Zero warnings, zero dead code, zero unused structs or fallbacks.
- **Modular & maintainable:** Keep hardware-specific drivers behind clean HAL interfaces (`include/qguard_wdt_hal.h`), share common logic (`qnx/libmeta/`) instead of copy-pasting across host and target tools, and write concise comments explaining *invariants and why*, not obvious syntax.
- **Explicit failure handling:** Check every I/O, allocation, PCI, crypto, and syscall return value. Always fail closed on corrupt CRCs, unknown slots, or invalid headers.

## 3. Terminology & Claims Discipline
- **Never use the word "unbrickable"** in technical docs, code comments, or pitches. State exact guarantees (*power-cut & crash-resilient A/B OS updates*) alongside the explicit threat model in [SPEC.md](SPEC.md#6-explicit-threat-model).
- **Primary identity:** Standalone QNX-native A/B OS updater + freestanding UEFI slot switcher + hardware-watchdog rollback engine. Fleet-manager agnostic via `/dev/ota/*` and HTTP `:8080`.

## 4. Mandatory Docker Workflow & QNX EULA Boundary
- **Docker is mandatory** for all builds, Mission Control Console runs, and QEMU verification (`make smoke`, `make console`, `make run-ota`, `make run-hang`, `make shell`). Never introduce host-distro fallback paths or assume host package versions.
- **Strict QNX EULA boundary:** Never copy `~/qnx800` (QNX SDP) or `~/.qnx` (license files) into Docker images, Git commits, or build artifacts. Host `~/qnx800` and `~/.qnx` must remain strictly read-only mounts (`:ro`). Never commit `.sym`, `.img`, `.efi`, or `build/` artifacts.

## 5. Hardware-in-the-Loop Verification
- Never mark a change complete on compilation alone. Every architectural change must pass the live QEMU + OVMF + `i6300esb` verification suite (`make smoke`) inside Docker before committing.
- Keep commits small, focused, and clean on `main`, with `git status` spotless after every push.
