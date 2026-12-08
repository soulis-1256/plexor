import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { formatBytes } from '../api';
import { deriveConsolePhase, epochToVersion } from '../scenarios';
import type { ConsoleSnapshot, RejectionStamp, SlotName } from '../types';
import { EventLedger } from './EventLedger';

interface SystemDiagramProps {
  state: ConsoleSnapshot;
  rejectionStamps: RejectionStamp[];
}

type BarTone = 'ok' | 'acc' | 'warn' | 'bad' | 'idle';

interface SlotVisual {
  version: string;
  status: string;
  tone: BarTone;
  ifsPct: number;
  rootPct: number;
  ifsBusy: boolean;
  rootBusy: boolean;
  ifsSub: string;
  rootSub: string;
  cutInIfsPct: number | null;
  cutInRootPct: number | null;
}

function formatMiBCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MiB';
  const mib = bytes / (1024 * 1024);
  if (mib >= 10) return `${mib.toFixed(1)} MiB`;
  return `${mib.toFixed(1)} MiB`;
}

export function SystemDiagram(props: SystemDiagramProps) {
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [clockOffsetMs, setClockOffsetMs] = createSignal(0);

  // Track server-vs-browser clock skew so WDT countdown stays aligned across containers/VMs
  createEffect(() => {
    const srv = props.state.server_now_ms;
    if (srv > 0) {
      setClockOffsetMs(srv - Date.now());
    }
  });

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

  const phase = () => deriveConsolePhase(props.state);
  const meta = () => props.state.target?.meta ?? props.state.disk_meta;
  const bp = () => props.state.boot_pipeline;
  const transfer = () => props.state.transfer;
  const stain = () => props.state.disk_stain;

  const wdtCountdown = () => {
    const p = bp();
    if (!p.wdt_armed || !p.wdt_armed_at_ms || p.wdt_window_sec <= 0) return null;
    const syncedNow = nowMs() + clockOffsetMs();
    const elapsed = Math.max(0, (syncedNow - p.wdt_armed_at_ms) / 1000);
    const rem = Math.max(0, p.wdt_window_sec - elapsed);
    const pct = Math.max(0, Math.min(100, (rem / p.wdt_window_sec) * 100));
    return { rem, windowSec: p.wdt_window_sec, pct, critical: rem <= 2.5 };
  };

  // Quantize to 0.1s so the ledger only updates its text at ~10Hz instead of 60Hz
  const wdtLedgerSec = createMemo<number | null>(() => {
    const cd = wdtCountdown();
    return cd ? Math.round(cd.rem * 10) / 10 : null;
  });

  // Which slot UEFI currently points to (confirmed active, or trial slot during trial/fault)
  const bootPointer = () => {
    const ph = phase();
    if (ph.kind === 'boot_fault' && ph.bootingSlot) {
      return {
        target: ph.bootingSlot,
        tone: 'bad' as const,
        label: 'Trial failed · resetting',
        fallbackSlot: ph.activeSlot,
      };
    }
    if (ph.kind === 'trial_boot' && ph.bootingSlot) {
      return {
        target: ph.bootingSlot,
        tone: 'warn' as const,
        label: 'Boots from here · trial',
        fallbackSlot: ph.activeSlot,
      };
    }
    if (ph.kind === 'rollback') {
      return {
        target: ph.activeSlot,
        tone: 'warn' as const,
        label: 'Rolling back here',
        fallbackSlot: null as SlotName | null,
      };
    }
    if (ph.kind === 'power_cut') {
      return {
        target: ph.activeSlot,
        tone: 'ok' as const,
        label: 'Boots from here · intact',
        fallbackSlot: null as SlotName | null,
      };
    }
    return {
      target: ph.activeSlot,
      tone: 'ok' as const,
      label: 'Boots from here',
      fallbackSlot: null as SlotName | null,
    };
  };

  const describeSlot = (slot: SlotName): SlotVisual => {
    const ph = phase();
    const isActive = ph.activeSlot === slot;
    const isWriting = ph.kind === 'writing' && ph.writingSlot === slot;
    const isTrial = ph.kind === 'trial_boot' && ph.bootingSlot === slot;
    const isFault = ph.kind === 'boot_fault' && ph.bootingSlot === slot;
    const isRollbackHere = ph.kind === 'rollback' && ph.bootingSlot === slot;

    const minEpoch = meta()?.min_epoch ?? 1;
    const slotEpoch = slot === 'A' ? (meta()?.slot_a_epoch ?? 1) : (meta()?.slot_b_epoch ?? 0);
    const slotIfsSize = slot === 'A' ? (meta()?.slot_a_ifs_size ?? 0) : (meta()?.slot_b_ifs_size ?? 0);
    const ifsNominal = slotIfsSize > 0 ? formatBytes(slotIfsSize) : '5.2 MiB';
    const isUncommittedRemnant = !isActive && !isTrial && !isFault && !isWriting && slotEpoch > minEpoch;

    const knownVersion =
      props.state.target?.running_slot === slot
        ? `v${props.state.target.version}`
        : isUncommittedRemnant
          ? 'rolled back'
          : slotEpoch > 0
            ? epochToVersion(slotEpoch)
            : 'empty';

    // 1. Actively writing sectors to spare slot
    if (isWriting) {
      const tr = transfer();
      const done = tr.bytes_written;
      const ifsTot = tr.ifs_size || 5440000;
      const rootTot = tr.root_size || 33554432;
      const ifsDone = Math.min(done, ifsTot);
      const rootDone = Math.max(0, done - ifsTot);
      const ifsPct = Math.max(0, Math.min(100, (ifsDone / ifsTot) * 100));
      const rootPct = rootTot > 0 && done > ifsTot ? Math.max(0, Math.min(100, (rootDone / rootTot) * 100)) : 0;
      const bundle = props.state.bundles.find((b) => b.id === tr.bundle_id);
      const verLabel = bundle?.version && bundle.version !== 'missing'
        ? `v${bundle.version}`
        : tr.bundle_id || 'updating';

      return {
        version: verLabel,
        status: 'receiving update',
        tone: 'acc',
        ifsPct,
        rootPct,
        ifsBusy: ifsPct < 100,
        rootBusy: ifsPct >= 100 && rootPct < 100,
        ifsSub: ifsPct >= 100 ? formatBytes(ifsTot) : `${formatBytes(ifsDone)} / ${formatBytes(ifsTot)}`,
        rootSub:
          rootPct > 0
            ? `${formatBytes(rootDone)} / ${formatBytes(rootTot)}`
            : rootTot > 0
              ? 'Queued · 32 MiB'
              : 'IFS only',
        cutInIfsPct: null,
        cutInRootPct: null,
      };
    }

    // 2. Trial boot fault (frozen kernel or failed self-test)
    if (isFault) {
      const failedCheck = bp().checks.some((c) => c.status === 'fail');
      return {
        version: knownVersion === 'empty' ? 'trial' : knownVersion,
        status: failedCheck ? 'self-test failed' : 'kernel frozen',
        tone: 'bad',
        ifsPct: 100,
        rootPct: 100,
        ifsBusy: false,
        rootBusy: false,
        ifsSub: failedCheck ? ifsNominal : 'Frozen in boot',
        rootSub: failedCheck ? 'Self-test failed' : '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
      };
    }

    // 3. Trial booting under hardware watchdog
    if (isTrial) {
      const bundle = props.state.bundles.find((b) => b.id === transfer().bundle_id);
      const verLabel =
        bundle?.version && bundle.version !== 'missing'
          ? `v${bundle.version}`
          : slotEpoch > 0
            ? epochToVersion(slotEpoch)
            : 'trial';
      return {
        version: verLabel,
        status: bp().stage === 'verify' ? 'running self-test' : 'trial boot',
        tone: 'warn',
        ifsPct: 100,
        rootPct: 100,
        ifsBusy: false,
        rootBusy: false,
        ifsSub: ifsNominal,
        rootSub: '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
      };
    }

    // 4. Mid-flash power cut on this spare slot
    const st = stain();
    if (st.slot === slot && !isActive) {
      const ifsTot = st.ifs_size || 5440000;
      const rootTot = st.root_size || 33554432;
      const ifsDone = Math.min(st.bytes_written, ifsTot);
      const rootDone = Math.max(0, st.bytes_written - ifsTot);
      const ifsPct = Math.max(4, Math.min(100, (ifsDone / ifsTot) * 100));
      const rootPct = rootDone > 0 ? Math.max(3, Math.min(100, (rootDone / rootTot) * 100)) : 0;
      const cutInIfs = rootDone <= 0;
      const isLiveCut = ph.kind === 'power_cut';

      return {
        version: 'incomplete',
        status: isLiveCut ? 'half-written' : 'half-written · ignored',
        tone: isLiveCut ? 'bad' : 'idle',
        ifsPct,
        rootPct,
        ifsBusy: false,
        rootBusy: false,
        ifsSub: cutInIfs ? `Cut at ${formatBytes(ifsDone)}` : `${formatBytes(ifsTot)}`,
        rootSub: rootDone > 0 ? `Cut at ${formatBytes(rootDone)}` : 'Unwritten · 32 MiB',
        cutInIfsPct: cutInIfs ? ifsPct : null,
        cutInRootPct: cutInIfs ? null : rootPct,
      };
    }

    // 5. Confirmed active slot (running / intact / fallback / booting)
    if (isActive) {
      const isTrialOther = ph.kind === 'trial_boot' || ph.kind === 'boot_fault';
      const statusText = isRollbackHere
        ? 'rolling back'
        : ph.kind === 'power_cut'
          ? 'intact'
          : isTrialOther
            ? 'fallback'
            : ph.kind === 'booting'
              ? 'booting'
              : 'running';

      return {
        version: knownVersion,
        status: statusText,
        tone: 'ok',
        ifsPct: 100,
        rootPct: 100,
        ifsBusy: false,
        rootBusy: false,
        ifsSub: ifsNominal,
        rootSub: '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
      };
    }

    // 6. Calm spare slot
    const filled = slotEpoch > 0;
    return {
      version: knownVersion,
      status: isUncommittedRemnant ? 'update failed' : 'spare',
      tone: 'idle',
      ifsPct: filled ? 100 : 0,
      rootPct: filled ? 100 : 0,
      ifsBusy: false,
      rootBusy: false,
      ifsSub: ifsNominal,
      rootSub: '32 MiB',
      cutInIfsPct: null,
      cutInRootPct: null,
    };
  };

  // Telemetry metrics aligned 1-to-1 beneath UEFI (Watchdog), Slot A, and Slot B
  const slotWriteStat = (slot: SlotName) => {
    const ph = phase();
    const tr = transfer();
    const st = stain();
    const isActive = ph.activeSlot === slot;

    if (ph.kind === 'writing' && ph.writingSlot === slot) {
      return {
        val: formatMiBCompact(tr.bytes_written),
        caption: `writing update to Slot ${slot}`,
        tone: 'acc' as const,
        rule: 'acc' as const,
      };
    }
    if (ph.kind === 'power_cut' && st.slot === slot) {
      return {
        val: formatMiBCompact(st.bytes_written),
        caption: `cut mid-write on Slot ${slot}`,
        tone: 'bad' as const,
        rule: 'bad' as const,
      };
    }
    if (
      (ph.kind === 'trial_boot' || ph.kind === 'boot_fault' || ph.kind === 'rollback') &&
      tr.bytes_written > 0 &&
      tr.target_slot === slot
    ) {
      const tone = ph.kind === 'boot_fault' ? ('bad' as const) : ('warn' as const);
      return {
        val: formatMiBCompact(tr.bytes_written),
        caption: `written to trial Slot ${slot}`,
        tone,
        rule: tone,
      };
    }
    if (isActive) {
      const caption =
        ph.kind === 'power_cut'
          ? `untouched · Slot ${slot} intact`
          : ph.kind === 'trial_boot' || ph.kind === 'boot_fault'
            ? `untouched · fallback Slot ${slot}`
            : ph.kind === 'rollback'
              ? `untouched · restoring Slot ${slot}`
              : `written to running Slot ${slot}`;
      return {
        val: '0 MiB',
        caption,
        tone: 'ink' as const,
        rule: 'ok' as const,
      };
    }
    if (st.slot === slot && st.bytes_written > 0) {
      return {
        val: formatMiBCompact(st.bytes_written),
        caption: `partial cut ignored on Slot ${slot}`,
        tone: 'mut' as const,
        rule: 'mut' as const,
      };
    }
    return {
      val: '0 MiB',
      caption: `written to spare Slot ${slot}`,
      tone: 'mut' as const,
      rule: 'mut' as const,
    };
  };

  const wdtStat = () => {
    const ph = phase();
    if (ph.kind === 'power_cut' || ph.kind === 'off') {
      return { val: 'Off', caption: 'hardware watchdog', tone: 'mut' as const, rule: 'mut' as const, pct: 0, armed: false };
    }
    const cd = wdtCountdown();
    if (cd) {
      const tone = cd.critical ? ('bad' as const) : ('warn' as const);
      return {
        val: `${cd.rem.toFixed(1)}s`,
        caption: 'watchdog countdown',
        tone,
        rule: tone,
        pct: cd.pct,
        armed: true,
      };
    }
    if (ph.kind === 'rollback') {
      return { val: 'Fired', caption: 'watchdog reset', tone: 'bad' as const, rule: 'bad' as const, pct: 100, armed: true };
    }
    return { val: 'Disarmed', caption: 'hardware watchdog', tone: 'mut' as const, rule: 'mut' as const, pct: 0, armed: false };
  };

  const renderSlotGroup = (slot: SlotName) => {
    const vis = () => describeSlot(slot);
    const ptr = () => bootPointer();
    const isTarget = () => ptr().target === slot;
    const isFallback = () => ptr().fallbackSlot === slot;

    return (
      <div class={`disk-group slot-group ${isTarget() ? `is-boot-target target-${ptr().tone}` : ''}`}>
        <div class="group-head">
          <div class="slot-title-line">
            <b>Slot {slot}</b>
            <span class="slot-meta">
              {vis().version} · {vis().status}
            </span>
          </div>
          <Show when={isFallback()}>
            <span class="fallback-pill">Fallback</span>
          </Show>
        </div>

        <div class="bars">
          <div class="bar bar-ifs">
            <div
              class={`bar-fill fill-${vis().tone} ${vis().ifsBusy ? 'busy' : ''}`}
              style={{ width: `${vis().ifsPct}%` }}
            />
            <Show when={vis().cutInIfsPct !== null}>
              <div class="cut" style={{ left: `${vis().cutInIfsPct}%` }} />
            </Show>
            <span class="bar-label">
              IFS_{slot}
              <em>{vis().ifsSub}</em>
            </span>
          </div>

          <div class="bar bar-root">
            <div
              class={`bar-fill fill-${vis().tone} ${vis().rootBusy ? 'busy' : ''}`}
              style={{ width: `${vis().rootPct}%` }}
            />
            <Show when={vis().cutInRootPct !== null}>
              <div class="cut" style={{ left: `${vis().cutInRootPct}%` }} />
            </Show>
            <span class="bar-label">
              ROOT_{slot}
              <em>{vis().rootSub}</em>
            </span>
          </div>
        </div>
      </div>
    );
  };

  return (
    <section class="stage-d1" aria-label="Disk strip and live boot state">
      {/* Row 1: UEFI Boot-Path Rail + Full Horizontal Disk Strip */}
      <div class="strip-wrap">
        {/* Explicit UEFI -> Active Slot Boot Pointer Rail */}
        <div class={`boot-rail rail-${bootPointer().tone}`} aria-live="polite">
          <div class="rail-cell rail-origin">
            <span class="rail-origin-dot" aria-hidden="true" />
            <span class="rail-origin-line" aria-hidden="true" />
            <span class="rail-origin-stem" aria-hidden="true" />
          </div>

          <div class="rail-cell rail-track">
            <div class={`rail-carriage ${bootPointer().target === 'B' ? 'is-slot-b' : 'is-slot-a'}`}>
              <div class={`boot-flag flag-${bootPointer().tone}`}>
                <span class="boot-caret" aria-hidden="true">▼</span>
                <span>{bootPointer().label}</span>
              </div>
            </div>
          </div>

          <div class="rail-cell rail-data" />
        </div>

        {/* Disk Strip: UEFI | Slot A (IFS_A + ROOT_A) | Slot B (IFS_B + ROOT_B) | /data */}
        <div class="strip-grid">
          <div class="disk-group">
            <div class="group-head">
              <b>UEFI</b>
            </div>
            <div class="bar plain">
              <span class="bar-label">
                Bootloader
                <em>Never written</em>
              </span>
            </div>
          </div>

          {renderSlotGroup('A')}
          {renderSlotGroup('B')}

          <div class="disk-group">
            <div class="group-head">
              <b>/data</b>
            </div>
            <div class="bar plain">
              <span class="bar-label">
                Shared
                <em>Kept on every update</em>
              </span>
            </div>
          </div>
        </div>
        {/* Row 2: Telemetry aligned directly under UEFI (Watchdog), Slot A, Slot B, and /data (Stamps) */}
        <div class="metrics-row metrics-grid">
          <div class={`num-block num-wdt rule-${wdtStat().rule} ${wdtStat().armed ? 'is-armed' : ''}`}>
            <b class={`num-val tone-${wdtStat().tone}`}>{wdtStat().val}</b>
            <span class="num-cap">{wdtStat().caption}</span>
            <div class="wdt-track" aria-hidden="true">
              <div class={`wdt-fill fill-${wdtStat().tone}`} style={{ width: `${wdtStat().pct}%` }} />
            </div>
          </div>

          <div class={`num-block num-slot-a rule-${slotWriteStat('A').rule}`}>
            <b class={`num-val tone-${slotWriteStat('A').tone}`}>{slotWriteStat('A').val}</b>
            <span class="num-cap">{slotWriteStat('A').caption}</span>
          </div>

          <div class={`num-block num-slot-b rule-${slotWriteStat('B').rule}`}>
            <b class={`num-val tone-${slotWriteStat('B').tone}`}>{slotWriteStat('B').val}</b>
            <span class="num-cap">{slotWriteStat('B').caption}</span>
          </div>

          <div class="metrics-col-data">
            <Show when={props.rejectionStamps.length > 0}>
              <div class="stamps" aria-live="polite">
                <For each={props.rejectionStamps}>
                  {(st) => (
                    <div class="stamp">
                      HTTP {st.code}
                      <small>
                        {st.title}: {st.detail}
                      </small>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </div>

      {/* Row 3: Live Interactive Event Ledger */}
      <EventLedger
        state={props.state}
        wdtRemainingSec={wdtLedgerSec()}
      />
    </section>
  );
}
