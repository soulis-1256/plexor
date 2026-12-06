import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import { ArrowLeftRight, Check, Lock, X } from 'lucide-solid';
import { formatBytes } from '../api';
import type { ConsoleSnapshot, SlotName } from '../types';

interface DiskWorkbenchProps {
  state: ConsoleSnapshot;
}

const PIPELINE_STEPS = [
  { id: 'uefi', label: '01 UEFI' },
  { id: 'wdt', label: '02 WDT' },
  { id: 'kernel', label: '03 QNX' },
  { id: 'verify', label: '04 VERIFY' },
  { id: 'commit', label: '05 COMMIT' },
] as const;

export function DiskWorkbench(props: DiskWorkbenchProps) {
  const [nowMs, setNowMs] = createSignal(Date.now());

  createEffect(() => {
    if (!props.state.boot_pipeline.wdt_armed) return;
    let raf = 0;
    const tick = () => {
      setNowMs(Date.now());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    onCleanup(() => cancelAnimationFrame(raf));
  });

  const meta = () => props.state.target?.meta ?? props.state.disk_meta;
  const vmState = () => props.state.vm.state;
  const bp = () => props.state.boot_pipeline;
  const transfer = () => props.state.transfer;
  const targetOta = () => props.state.target?.ota ?? null;
  const stain = () => props.state.disk_stain;

  const displayedSlot = (): SlotName => {
    if (props.state.target?.running_slot) return props.state.target.running_slot;
    if (bp().booting_slot) return bp().booting_slot!;
    return meta()?.active_slot === 'B' ? 'B' : 'A';
  };

  const stampInfo = () => {
    if (vmState() === 'power_cut') return { text: 'POWER CUT · SIGKILL', cls: 'stamp stamp-danger' };
    if (vmState() === 'off') return { text: 'POWERED OFF', cls: 'stamp stamp-off' };
    if (bp().stage === 'hang_or_fail') return { text: 'FAULT · WDT ARMED', cls: 'stamp stamp-danger' };
    if (bp().stage === 'rollback') return { text: 'AUTO ROLLBACK', cls: 'stamp stamp-danger' };
    if (vmState() === 'booting' && bp().boot_mode === 'TRIAL') return { text: 'TRIAL BOOT', cls: 'stamp stamp-trial' };
    if (vmState() === 'booting') return { text: 'BOOTING', cls: 'stamp stamp-trial' };
    const st = meta()?.state;
    if (st === 'CONFIRMED') return { text: 'CONFIRMED', cls: 'stamp stamp-ok' };
    if (st === 'TRIAL') return { text: 'TRIAL', cls: 'stamp stamp-trial' };
    if (st === 'ROLLBACK') return { text: 'ROLLBACK', cls: 'stamp stamp-danger' };
    return { text: 'STANDBY', cls: 'stamp stamp-off' };
  };

  const wdtCountdown = () => {
    const p = bp();
    if (!p.wdt_armed || !p.wdt_armed_at_ms || p.wdt_window_sec <= 0) return null;
    const elapsedSec = Math.max(0, (nowMs() - p.wdt_armed_at_ms) / 1000);
    const remSec = Math.max(0, p.wdt_window_sec - elapsedSec);
    const pct = Math.max(0, Math.min(100, (remSec / p.wdt_window_sec) * 100));
    return { remSec, windowSec: p.wdt_window_sec, pct, critical: remSec <= 2.0 };
  };

  const stepClass = (stepId: (typeof PIPELINE_STEPS)[number]['id']) => {
    const st = bp().stage;
    const running = vmState() === 'running';
    if (st === 'power_cut') return 'stage-node st-fault';
    if (running && st !== 'hang_or_fail') return 'stage-node st-done';

    const order: Record<string, number> = {
      idle: -1,
      ovmf: 0,
      uefi: 0,
      rollback: 0,
      wdt_armed: 1,
      kernel: 2,
      network: 3,
      verify: 3,
      hang_or_fail: 3,
      committed: 5,
    };
    const cur = order[st] ?? -1;
    const idxMap = { uefi: 0, wdt: 1, kernel: 2, verify: 3, commit: 4 };
    const idx = idxMap[stepId];

    if (st === 'rollback' && idx === 0) return 'stage-node st-fault';
    if (st === 'hang_or_fail' && idx === 3) return 'stage-node st-fault';
    if (idx < cur) return 'stage-node st-done';
    if (idx === cur) return 'stage-node st-active';
    return 'stage-node';
  };

  // Compute exact fill percentages for IFS_A/B and ROOT_A/B during live streaming flash
  const activeFlashSlot = (): SlotName | null => {
    if (transfer().active && transfer().target_slot) return transfer().target_slot as SlotName;
    if (targetOta()?.in_progress && props.state.target?.running_slot) {
      return props.state.target.running_slot === 'A' ? 'B' : 'A';
    }
    return null;
  };

  const flashBytesDone = () => {
    const ota = targetOta();
    const tr = transfer();
    if (ota?.in_progress && ota.bytes_written > 0) return ota.bytes_written;
    return tr.bytes_written || tr.bytes_sent;
  };

  const flashTotalBytes = () => {
    const ota = targetOta();
    const tr = transfer();
    if (ota?.in_progress && ota.total_bytes > 0) return ota.total_bytes;
    return tr.total_bytes;
  };

  const partFillPct = (slot: SlotName, kind: 'ifs' | 'root'): number => {
    const fSlot = activeFlashSlot();
    if (fSlot === slot) {
      const done = flashBytesDone();
      const ifsSz = transfer().ifs_size || 5441024;
      const rootSz = transfer().root_size || 33554432;
      if (kind === 'ifs') {
        return Math.min(100, Math.round((done / Math.max(1, ifsSz)) * 100));
      }
      if (done <= ifsSz || rootSz <= 0) return 0;
      return Math.min(100, Math.round(((done - ifsSz) / rootSz) * 100));
    }
    if (stain().slot === slot) {
      const done = stain().bytes_written;
      const ifsSz = stain().ifs_size || 5441024;
      const rootSz = stain().root_size || 33554432;
      if (kind === 'ifs') return Math.min(100, Math.round((done / Math.max(1, ifsSz)) * 100));
      if (done <= ifsSz || rootSz <= 0) return 0;
      return Math.min(100, Math.round(((done - ifsSz) / rootSz) * 100));
    }
    return 0;
  };

  const partClass = (slot: SlotName) => {
    if (stain().slot === slot && activeFlashSlot() !== slot) return 'part-block part-stained';
    if (activeFlashSlot() === slot) return 'part-block part-trial';
    if (displayedSlot() === slot) {
      return meta()?.state === 'TRIAL' ? 'part-block part-trial' : 'part-block part-active';
    }
    return 'part-block';
  };

  const overallFlashPct = () => {
    const tot = flashTotalBytes();
    if (tot <= 0) return 0;
    return Math.min(100, Math.round((flashBytesDone() / tot) * 100));
  };

  const slotCellClass = (slot: SlotName) => {
    if (activeFlashSlot() === slot) return 'slot-strip-cell cell-flashing';
    if (stain().slot === slot) return 'slot-strip-cell cell-stained';
    if (displayedSlot() === slot) return 'slot-strip-cell cell-active';
    return 'slot-strip-cell';
  };

  return (
    <section class="module">
      <div class="module-bar">
        <span class="module-idx">
          <span class="module-num">01 /</span> HARDWARE TOPOLOGY &amp; BOOT PIPELINE
        </span>
        <span class="module-meta">
          GPT 194 MiB · Q35 + OVMF + i6300esb · QEMU PID {props.state.vm.pid ?? '—'}
        </span>
      </div>

      {/* Monumental Hero Identity + Live Boot/Watchdog Pipeline */}
      <div class="hero-split">
        <div class="hero-identity">
          <div>
            <div class="hero-slot-row">
              <span class="hero-slot">SLOT {displayedSlot()}</span>
              <span class={stampInfo().cls}>{stampInfo().text}</span>
            </div>
            <div class="hero-version">
              {props.state.target
                ? `QNX 8.0 · v${props.state.target.version}`
                : vmState() === 'booting'
                  ? `Chainloading IFS_${displayedSlot()}…`
                  : `Active Disk Slot ${meta()?.active_slot ?? 'A'}`}
            </div>
          </div>

          <div class="hero-specs">
            <span>
              ROOT: <strong>ROOT_{displayedSlot()}</strong>
            </span>
            <span>
              SEQ: <strong>#{meta()?.seq ?? '—'}</strong>
            </span>
            <span>
              MIN EPOCH: <strong>{meta()?.min_epoch ?? 1}</strong>
            </span>
            <span>
              BOOTS: <strong>{props.state.vm.boot_count}</strong>
            </span>
          </div>
        </div>

        <div class="hero-pipeline">
          <div class="pipe-head">
            <span class="pipe-label">Live Boot Gate</span>
            <span class="module-meta">
              {bp().wdt_reset_seen
                ? 'PREVIOUS WDT RESET LATCHED'
                : bp().rollback_triggered
                  ? 'UEFI AUTOMATIC ROLLBACK'
                  : 'One-Shot qguard-verify (Zero Idle Daemon)'}
            </span>
          </div>

          <div class="pipe-stages">
            <For each={PIPELINE_STEPS}>
              {(step) => <div class={stepClass(step.id)}>{step.label}</div>}
            </For>
          </div>

          <Show when={wdtCountdown()}>
            {(cd) => (
              <div class={cd().critical ? 'wdt-meter wdt-critical' : 'wdt-meter'}>
                <div class="wdt-meter-top">
                  <span>i6300esb HARDWARE WATCHDOG ARMED</span>
                  <span>
                    {cd().remSec.toFixed(1)}s / {cd().windowSec}s
                  </span>
                </div>
                <div class="wdt-track">
                  <div class="wdt-bar-fill" style={{ width: `${cd().pct}%` }} />
                </div>
              </div>
            )}
          </Show>

          <Show
            when={bp().stage !== 'power_cut'}
            fallback={
              <div class="powercut-callout">
                TARGET HALTED MID-WRITE · ACTIVE SLOT {meta()?.active_slot ?? 'A'} &amp; QGUARD_META INTACT · CLICK COLD BOOT
              </div>
            }
          >
            <Show when={bp().checks.length > 0}>
              <div class="checks-strip">
                <For each={bp().checks}>
                  {(chk) => (
                    <span class={chk.status === 'pass' ? 'chk-chip chk-pass' : 'chk-chip chk-fail'}>
                      {chk.status === 'pass' ? <Check size={14} stroke-width={2.5} /> : <X size={14} stroke-width={2.5} />}
                      {chk.name}
                    </span>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </div>

      {/* Physical 7-Partition GPT Disk Schematic */}
      <div class="disk-schematic">
        <div class="disk-bar-head">
          <span class="disk-bar-title">Raw GPT Partition Map (Zero ESP Writes During OTA)</span>
          <span class="module-meta">
            512B sectors · 1 MiB aligned · Unique Partition GUID lookup
          </span>
        </div>

        <div class="disk-rail">
          <div class="part-block part-esp" style={{ flex: '1.15' }}>
            <span class="part-name">ESP</span>
            <span class="part-sub">64M · FAT32</span>
            <span class="part-tag" style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
              <Lock size={13} stroke-width={2.3} /> RO
            </span>
          </div>

          <div
            class={transfer().active ? 'part-block part-meta part-meta-hot' : 'part-block part-meta'}
            style={{ flex: '0.88' }}
          >
            <span class="part-name">META</span>
            <span class="part-sub" style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
              1M <ArrowLeftRight size={13} stroke-width={2.1} />
            </span>
            <span class="part-tag part-tag-orange">C{meta()?.active_copy ?? 0} #{meta()?.seq ?? 1}</span>
          </div>

          <div class={partClass('A')} style={{ flex: '1.1' }}>
            <Show when={partFillPct('A', 'ifs') > 0}>
              <div
                class={stain().slot === 'A' ? 'part-fill fill-cut' : 'part-fill'}
                style={{ width: `${partFillPct('A', 'ifs')}%` }}
              />
            </Show>
            <span class="part-name">IFS_A</span>
            <span class="part-sub">16M · e{meta()?.slot_a_epoch ?? 1}</span>
            <span
              class={
                stain().slot === 'A'
                  ? 'part-tag part-tag-crimson'
                  : activeFlashSlot() === 'A'
                    ? 'part-tag part-tag-orange'
                    : displayedSlot() === 'A'
                      ? 'part-tag part-tag-ok'
                      : 'part-tag'
              }
            >
              {stain().slot === 'A'
                ? 'INTERRUPTED'
                : activeFlashSlot() === 'A'
                  ? `${partFillPct('A', 'ifs')}%`
                  : displayedSlot() === 'A'
                    ? 'BOOTED'
                    : 'IDLE'}
            </span>
          </div>

          <div class={partClass('B')} style={{ flex: '1.1' }}>
            <Show when={partFillPct('B', 'ifs') > 0}>
              <div
                class={stain().slot === 'B' ? 'part-fill fill-cut' : 'part-fill'}
                style={{ width: `${partFillPct('B', 'ifs')}%` }}
              />
            </Show>
            <span class="part-name">IFS_B</span>
            <span class="part-sub">16M · e{meta()?.slot_b_epoch ?? 1}</span>
            <span
              class={
                stain().slot === 'B'
                  ? 'part-tag part-tag-crimson'
                  : activeFlashSlot() === 'B'
                    ? 'part-tag part-tag-orange'
                    : displayedSlot() === 'B'
                      ? 'part-tag part-tag-ok'
                      : 'part-tag'
              }
            >
              {stain().slot === 'B'
                ? 'INTERRUPTED'
                : activeFlashSlot() === 'B'
                  ? `${partFillPct('B', 'ifs')}%`
                  : displayedSlot() === 'B'
                    ? 'BOOTED'
                    : 'IDLE'}
            </span>
          </div>

          <div class={partClass('A')} style={{ flex: '1.35' }}>
            <Show when={partFillPct('A', 'root') > 0}>
              <div
                class={stain().slot === 'A' ? 'part-fill fill-cut' : 'part-fill'}
                style={{ width: `${partFillPct('A', 'root')}%` }}
              />
            </Show>
            <span class="part-name">ROOT_A</span>
            <span class="part-sub">32M · QNX6</span>
            <span
              class={
                stain().slot === 'A'
                  ? 'part-tag part-tag-crimson'
                  : activeFlashSlot() === 'A'
                    ? 'part-tag part-tag-orange'
                    : displayedSlot() === 'A'
                      ? 'part-tag part-tag-ok'
                      : 'part-tag'
              }
            >
              {stain().slot === 'A'
                ? 'PARTIAL'
                : activeFlashSlot() === 'A'
                  ? `${partFillPct('A', 'root')}%`
                  : displayedSlot() === 'A'
                    ? '/system'
                    : 'STANDBY'}
            </span>
          </div>

          <div class={partClass('B')} style={{ flex: '1.35' }}>
            <Show when={partFillPct('B', 'root') > 0}>
              <div
                class={stain().slot === 'B' ? 'part-fill fill-cut' : 'part-fill'}
                style={{ width: `${partFillPct('B', 'root')}%` }}
              />
            </Show>
            <span class="part-name">ROOT_B</span>
            <span class="part-sub">32M · QNX6</span>
            <span
              class={
                stain().slot === 'B'
                  ? 'part-tag part-tag-crimson'
                  : activeFlashSlot() === 'B'
                    ? 'part-tag part-tag-orange'
                    : displayedSlot() === 'B'
                      ? 'part-tag part-tag-ok'
                      : 'part-tag'
              }
            >
              {stain().slot === 'B'
                ? 'PARTIAL'
                : activeFlashSlot() === 'B'
                  ? `${partFillPct('B', 'root')}%`
                  : displayedSlot() === 'B'
                    ? '/system'
                    : 'STANDBY'}
            </span>
          </div>

          <div class="part-block" style={{ flex: '1.15' }}>
            <span class="part-name">DATA</span>
            <span class="part-sub">32M · QNX6</span>
            <span class="part-tag">/data</span>
          </div>
        </div>

        {/* Concise Slot A / Slot B Summary Strip */}
        <div class="slot-summary-strip">
          <div class={slotCellClass('A')}>
            <span class="mono">
              <strong>SLOT A</strong> · e{meta()?.slot_a_epoch ?? 1} · IFS {formatBytes(meta()?.slot_a_ifs_size ?? 0)}
            </span>
            <span class="mono">
              {stain().slot === 'A'
                ? `PARTIAL ${formatBytes(stain().bytes_written)} · IGNORED`
                : displayedSlot() === 'A'
                  ? 'ACTIVE'
                  : activeFlashSlot() === 'A'
                    ? 'FLASHING'
                    : 'STANDBY'}
            </span>
          </div>

          <div class={slotCellClass('B')}>
            <span class="mono">
              <strong>SLOT B</strong> · e{meta()?.slot_b_epoch ?? 1} · IFS {formatBytes(meta()?.slot_b_ifs_size ?? 0)}
            </span>
            <span class="mono">
              {stain().slot === 'B'
                ? `PARTIAL ${formatBytes(stain().bytes_written)} · IGNORED`
                : displayedSlot() === 'B'
                  ? 'ACTIVE'
                  : activeFlashSlot() === 'B'
                    ? 'FLASHING'
                    : 'STANDBY'}
            </span>
          </div>
        </div>

        <Show when={activeFlashSlot()}>
          {(fSlot) => (
            <div class={transfer().cut_power_at_mb ? 'live-transfer-bar bar-cut' : 'live-transfer-bar'}>
              <div class="live-transfer-top">
                <span>
                  STREAMING → SLOT {fSlot()} · {(targetOta()?.last_result || transfer().phase).replaceAll('_', ' ').toUpperCase()}
                </span>
                <span>
                  {formatBytes(flashBytesDone())} / {formatBytes(flashTotalBytes())} ({overallFlashPct()}%)
                </span>
              </div>
              <div class="progress-track">
                <div
                  class={transfer().cut_power_at_mb ? 'progress-fill fill-danger' : 'progress-fill'}
                  style={{ width: `${overallFlashPct()}%` }}
                />
              </div>
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}
