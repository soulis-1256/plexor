import { createEffect, createSignal, onCleanup } from 'solid-js';
import { ArrowLeft, ArrowLeftRight, ArrowRight, Check, Lock, ShieldCheck, X } from 'lucide-solid';
import { formatBytes } from '../api';
import { epochToVersion, getActiveSlot } from '../scenarios';
import type { ConsoleSnapshot, SlotName } from '../types';

interface SystemDiagramProps {
  state: ConsoleSnapshot;
}

const BOOT_MILESTONES = [
  { id: 'uefi', label: 'UEFI' },
  { id: 'wdt', label: 'Watchdog' },
  { id: 'kernel', label: 'QNX Boot' },
  { id: 'verify', label: 'Health Check' },
] as const;

export function SystemDiagram(props: SystemDiagramProps) {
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

  const activeSlot = (): SlotName => getActiveSlot(props.state);

  const uefiPointerSlot = (): SlotName => {
    if (bp().booting_slot && (vmState() === 'booting' || bp().stage === 'hang_or_fail')) {
      return bp().booting_slot!;
    }
    if (vmState() === 'booting' && meta()?.state === 'TRIAL') {
      const pend = meta()?.pending_slot;
      if (pend === 'A' || pend === 'B') return pend;
    }
    return activeSlot();
  };

  const flashingSlot = (): SlotName | null => {
    if (transfer().active && transfer().target_slot) return transfer().target_slot as SlotName;
    if (targetOta()?.in_progress && props.state.target?.running_slot) {
      return props.state.target.running_slot === 'A' ? 'B' : 'A';
    }
    return null;
  };

  const wdtCountdown = () => {
    const p = bp();
    if (!p.wdt_armed || !p.wdt_armed_at_ms || p.wdt_window_sec <= 0) return null;
    const elapsed = Math.max(0, (nowMs() - p.wdt_armed_at_ms) / 1000);
    const rem = Math.max(0, p.wdt_window_sec - elapsed);
    const pct = Math.max(0, Math.min(100, (rem / p.wdt_window_sec) * 100));
    return { rem, windowSec: p.wdt_window_sec, pct, critical: rem <= 2.5 };
  };

  const milestoneState = (id: (typeof BOOT_MILESTONES)[number]['id']) => {
    const st = bp().stage;
    const running = vmState() === 'running' && props.state.vm.agent_reachable;
    if (vmState() === 'power_cut' || vmState() === 'off') return 'ms-idle';
    if (running && st !== 'hang_or_fail') return 'ms-done';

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
      committed: 4,
    };
    const idxMap = { uefi: 0, wdt: 1, kernel: 2, verify: 3 };
    const idx = idxMap[id];
    const cur = order[st] ?? -1;

    if (st === 'rollback' && idx === 0) return 'ms-fault';
    if (st === 'hang_or_fail') {
      const failedAtCheck = bp().checks.length > 0;
      if (idx === 0) return 'ms-done';
      if (idx === 1) return 'ms-active';
      if (failedAtCheck) {
        if (idx === 2) return 'ms-done';
        if (idx === 3) return 'ms-fault';
      } else {
        if (idx === 2) return 'ms-fault';
        return 'ms-idle';
      }
    }
    if (idx < cur) return 'ms-done';
    if (idx === cur) return 'ms-active';
    return 'ms-idle';
  };

  const describeBay = (slot: SlotName) => {
    const isFlashing = flashingSlot() === slot;
    const isStained = stain().slot === slot;
    const trialTargetSlot = (): SlotName | null => {
      if (bp().booting_slot && (bp().boot_mode === 'TRIAL' || bp().stage === 'hang_or_fail')) {
        return bp().booting_slot;
      }
      if (vmState() === 'booting' && meta()?.state === 'TRIAL') {
        const pend = meta()?.pending_slot;
        if (pend === 'A' || pend === 'B') return pend;
      }
      return null;
    };

    const isBootingTrial = vmState() === 'booting' && trialTargetSlot() === slot;
    const isFailedTrial = bp().stage === 'hang_or_fail' && bp().booting_slot === slot;
    const isConfirmedActive = activeSlot() === slot;
    const isTrialBootingOther =
      (vmState() === 'booting' || bp().stage === 'hang_or_fail') &&
      trialTargetSlot() !== null &&
      trialTargetSlot() !== slot;

    const minEpoch = meta()?.min_epoch ?? 1;
    const slotEpoch = slot === 'A' ? (meta()?.slot_a_epoch ?? 1) : (meta()?.slot_b_epoch ?? 0);
    const isUncommittedTrialRemnant = !isConfirmedActive && slotEpoch > minEpoch;
    const knownVersion =
      props.state.target?.running_slot === slot
        ? `v${props.state.target.version}`
        : isUncommittedTrialRemnant
          ? 'Rolled Back'
          : slotEpoch > 0
            ? epochToVersion(slotEpoch)
            : 'Empty';

    const tr = transfer();
    const ota = targetOta();
    const bytesDone =
      ota?.in_progress && ota.bytes_written > 0 ? ota.bytes_written : tr.bytes_written || tr.bytes_sent;
    const totalBytes = ota?.in_progress && ota.total_bytes > 0 ? ota.total_bytes : tr.total_bytes;
    const ifsTotal = tr.ifs_size;
    const rootTotal = tr.root_size;
    const overallPct = totalBytes > 0 ? Math.max(0, Math.min(100, (bytesDone / totalBytes) * 100)) : 0;
    const ifsPct = ifsTotal > 0 ? Math.max(0, Math.min(100, (bytesDone / ifsTotal) * 100)) : overallPct;
    const rootPct =
      rootTotal > 0 && bytesDone > ifsTotal
        ? Math.max(0, Math.min(100, ((bytesDone - ifsTotal) / rootTotal) * 100))
        : 0;

    if (isFlashing) {
      return {
        tone: 'flashing',
        flag: 'WRITING UPDATE',
        version: tr.bundle_id ? tr.bundle_id.replace('v2-', 'v2 ') : 'Updating',
        caption: 'Receiving verified QNX 8.0 image while the active OS keeps running uninterrupted.',
        kernelPct: ifsPct,
        kernelVal: ifsPct >= 100 ? 'Written' : `${Math.round(ifsPct)}%`,
        rootPct,
        rootVal: rootPct > 0 ? `${Math.round(rootPct)}%` : 'Queued',
        showMilestones: false,
        ledgerNote: 'Streaming Ed25519-verified payload to inactive partitions',
        footLeft:
          totalBytes > 0
            ? `${formatBytes(bytesDone)} / ${formatBytes(totalBytes)} streamed (${Math.round(overallPct)}%)`
            : 'Preparing transfer...',
        pointerActive: false,
        pointerLabel: '○ UPDATE TARGET',
      };
    }

    if (isFailedTrial) {
      const failedCheck = bp().checks.find((c) => c.status === 'fail');
      return {
        tone: 'cut',
        flag: 'BOOT FAILED',
        version: 'Trial Rejected',
        caption: failedCheck
          ? 'Post-boot app self-test failed. Verifier vetoed commit; watchdog will roll back.'
          : 'New kernel stopped responding. Hardware watchdog timer will force a reset.',
        kernelPct: failedCheck ? 100 : 42,
        kernelVal: failedCheck ? 'Booted' : 'Frozen',
        rootPct: failedCheck ? 100 : 0,
        rootVal: failedCheck ? 'Failed check' : 'Unreached',
        showMilestones: true,
        ledgerNote: '',
        footLeft: failedCheck
          ? 'Health check vetoed commit — awaiting hardware rollback'
          : 'Kernel frozen — awaiting hardware watchdog reset',
        pointerActive: true,
        pointerLabel: '● TRIAL FAULT',
      };
    }

    if (isBootingTrial) {
      const checks = bp().checks;
      const passed = checks.filter((c) => c.status === 'pass').length;
      const cd = wdtCountdown();
      return {
        tone: 'trial',
        flag: 'TESTING NEW OS',
        version: 'Trial Boot',
        caption: 'Booting updated OS under hardware watchdog protection. Must pass health checks to stay active.',
        kernelPct: 100,
        kernelVal: 'Booting',
        rootPct: bp().stage === 'verify' ? 75 : bp().stage === 'kernel' ? 40 : 15,
        rootVal: checks.length > 0 ? `${passed}/${checks.length} checks` : 'Starting',
        showMilestones: true,
        ledgerNote: '',
        footLeft: cd
          ? `Hardware watchdog armed — ${cd.rem.toFixed(1)}s until auto-reset`
          : 'Booting trial slot under watchdog timer...',
        pointerActive: true,
        pointerLabel: '● UEFI TRIAL POINTER',
      };
    }

    if (isStained) {
      const stainPct =
        stain().total_bytes > 0
          ? Math.max(10, Math.min(92, (stain().bytes_written / stain().total_bytes) * 100))
          : 22;
      const ifsCut =
        stain().ifs_size > 0
          ? Math.min(100, (stain().bytes_written / stain().ifs_size) * 100)
          : stainPct;
      const rootCut =
        stain().root_size > 0 && stain().bytes_written > stain().ifs_size
          ? Math.min(100, ((stain().bytes_written - stain().ifs_size) / stain().root_size) * 100)
          : 0;
      return {
        tone: 'cut',
        flag: 'INCOMPLETE WRITE',
        version: 'Interrupted',
        caption: 'Power died mid-flash. Partial corrupted blocks stay strictly isolated from the active OS.',
        kernelPct: ifsCut,
        kernelVal: 'Partial write',
        rootPct: rootCut,
        rootVal: rootCut > 0 ? 'Incomplete' : 'Unwritten',
        showMilestones: false,
        ledgerNote: 'Isolated from boot — ping-pong metadata never flipped',
        footLeft: `Power cut at ${formatBytes(stain().bytes_written)} — ignored on cold boot`,
        pointerActive: false,
        pointerLabel: '✕ ISOLATED CORRUPTION',
      };
    }

    if (isConfirmedActive) {
      const powerCutNote = vmState() === 'power_cut';
      return {
        tone: 'active',
        flag: powerCutNote ? 'ACTIVE · INTACT' : isTrialBootingOther ? 'SAFE FALLBACK' : 'ACTIVE · LOCKED',
        version: knownVersion,
        caption: powerCutNote
          ? 'Untouched by the sudden power cut. Ping-pong metadata still points here for cold boot.'
          : isTrialBootingOther
            ? 'Last confirmed OS kept untouched on disk in case the trial slot fails.'
            : 'Currently running QNX 8.0. Updates never write to this slot.',
        kernelPct: 100,
        kernelVal: 'Verified',
        rootPct: 100,
        rootVal: 'Verified',
        showMilestones: !powerCutNote && !isTrialBootingOther,
        ledgerNote: powerCutNote
          ? 'Confirmed OS intact — safe to cold-boot immediately'
          : 'Protected fallback copy — ready for instant rollback',
        footLeft: powerCutNote
          ? 'Confirmed OS preserved on disk'
          : isTrialBootingOther
            ? 'Ready for automatic hardware rollback'
            : 'Protected — zero writes allowed here',
        pointerActive: uefiPointerSlot() === slot,
        pointerLabel: powerCutNote ? '● UEFI BOOT TARGET' : isTrialBootingOther ? '○ FALLBACK COPY' : '● UEFI ACTIVE POINTER',
      };
    }

    return {
      tone: 'standby',
      flag: isUncommittedTrialRemnant ? 'ROLLED BACK' : 'STANDBY',
      version: knownVersion,
      caption: isUncommittedTrialRemnant
        ? 'Rejected trial image sits inactive here. Ignored by UEFI until overwritten by the next update.'
        : slotEpoch > 0
          ? 'Previous confirmed OS kept as rollback fallback and safe target for the next update.'
          : 'Inactive backup slot. Safe target for streaming the next QNX 8.0 release.',
      kernelPct: slotEpoch > 0 ? 18 : 0,
      kernelVal: isUncommittedTrialRemnant ? 'Rejected' : slotEpoch > 0 ? 'Standby' : 'Empty',
      rootPct: slotEpoch > 0 ? 18 : 0,
      rootVal: isUncommittedTrialRemnant ? 'Rejected' : slotEpoch > 0 ? 'Standby' : 'Empty',
      showMilestones: false,
      ledgerNote: isUncommittedTrialRemnant
        ? 'Failed trial isolated — ready to be overwritten by next update'
        : 'Inactive partition pair — writes here never affect the running OS',
      footLeft: 'Safe target for next OS update',
      pointerActive: false,
      pointerLabel: isUncommittedTrialRemnant ? '○ REJECTED TRIAL' : '○ STANDBY',
    };
  };

  const seamState = () => {
    const f = flashingSlot();
    if (f === 'B') return { dir: 'right' as const, cls: 'seam-hot', title: 'Streaming update A → B' };
    if (f === 'A') return { dir: 'left' as const, cls: 'seam-hot', title: 'Streaming update B → A' };
    if (bp().stage === 'rollback') {
      return {
        dir: activeSlot() === 'A' ? ('left' as const) : ('right' as const),
        cls: 'seam-danger',
        title: `Auto-rollback to Slot ${activeSlot()}`,
      };
    }
    if (vmState() === 'power_cut') return { dir: 'cut' as const, cls: 'seam-danger', title: 'Power cut isolated' };
    if (bp().boot_mode === 'TRIAL' && vmState() === 'booting') {
      return {
        dir: bp().booting_slot === 'B' ? ('right' as const) : ('left' as const),
        cls: 'seam-trial',
        title: `Trial boot on Slot ${bp().booting_slot}`,
      };
    }
    return { dir: 'both' as const, cls: 'seam-idle', title: 'Symmetric A / B OS slots' };
  };

  const watchdogBar = () => {
    if (vmState() === 'power_cut' || vmState() === 'off') {
      return { tone: 'off', text: 'Powered Off', pct: 0 };
    }
    const cd = wdtCountdown();
    if (cd) {
      return {
        tone: cd.critical ? 'danger' : 'warn',
        text: `Armed · ${cd.rem.toFixed(1)}s left`,
        pct: cd.pct,
      };
    }
    if (bp().stage === 'rollback' || (vmState() === 'booting' && bp().wdt_reset_seen)) {
      return { tone: 'danger', text: 'Reset Triggered', pct: 100 };
    }
    return { tone: 'ok', text: 'Ready (Disarmed)', pct: 0 };
  };

  const renderBay = (slot: SlotName) => {
    const info = () => describeBay(slot);
    return (
      <div class={`slot-bay bay-${info().tone}`}>
        <div class="bay-scan-line" />

        <div class="bay-head">
          <div class="bay-identity">
            <span class="bay-letter">{slot}</span>
            <div class="bay-meta">
              <div class="bay-ver-row">
                <span class="bay-ver">{info().version}</span>
                <span class="bay-os-tag">QNX 8.0</span>
              </div>
              <p class="bay-caption">{info().caption}</p>
            </div>
          </div>
          <span class={`bay-flag flag-${info().tone}`}>{info().flag}</span>
        </div>

        <div class="bay-ledger">
          <div class="ledger-row">
            <span class="ledger-key">Boot Kernel</span>
            <div class="ledger-track">
              <div
                class={`ledger-fill fill-${info().tone}`}
                style={{ width: `${info().kernelPct}%` }}
              />
            </div>
            <span class="ledger-val">{info().kernelVal}</span>
          </div>

          <div class="ledger-row">
            <span class="ledger-key">OS /system</span>
            <div class="ledger-track">
              <div
                class={`ledger-fill fill-${info().tone}`}
                style={{ width: `${info().rootPct}%` }}
              />
            </div>
            <span class="ledger-val">{info().rootVal}</span>
          </div>

          <div class="ledger-row ledger-row-gate">
            <span class="ledger-key">Boot Gate</span>
            {info().showMilestones ? (
              <div class="gate-steps">
                {BOOT_MILESTONES.map((m) => {
                  const st = () => milestoneState(m.id);
                  return (
                    <span class={`gate-step ${st()}`}>
                      <span class="gate-mark">
                        {st() === 'ms-done' ? (
                          <Check size={10} />
                        ) : st() === 'ms-fault' ? (
                          <X size={10} />
                        ) : (
                          '·'
                        )}
                      </span>
                      <span>{m.label}</span>
                    </span>
                  );
                })}
              </div>
            ) : (
              <span class="ledger-note">{info().ledgerNote}</span>
            )}
          </div>
        </div>

        <div class="bay-foot">
          <span class="bay-foot-left">{info().footLeft}</span>
          <span class={`bay-pointer ${info().pointerActive ? 'is-live' : ''}`}>
            {info().pointerLabel}
          </span>
        </div>
      </div>
    );
  };

  return (
    <section class="editorial-stage" aria-label="Dual-slot A/B storage architecture">
      <div class="split-bays">
        {renderBay('A')}
        {renderBay('B')}

        <div class={`seam-indicator ${seamState().cls}`} title={seamState().title}>
          {seamState().dir === 'right' && <ArrowRight size={18} class="seam-arrow-r" />}
          {seamState().dir === 'left' && <ArrowLeft size={18} class="seam-arrow-l" />}
          {seamState().dir === 'cut' && <X size={18} />}
          {seamState().dir === 'both' && <ArrowLeftRight size={16} />}
        </div>
      </div>

      <div class="foundation-strip">
        <div class="found-cell">
          <Lock size={13} class="found-icon" />
          <span class="found-key">UEFI Bootloader</span>
          <span class="found-val">Read-only · 0 writes during updates</span>
        </div>
        <div class="found-cell">
          <span class="found-key">Shared /data</span>
          <span class="found-val">Preserved intact across updates &amp; rollbacks</span>
        </div>
        <div class={`found-cell found-wdt wdt-${watchdogBar().tone}`}>
          <ShieldCheck size={13} class="found-icon" />
          <span class="found-key">Hardware Watchdog</span>
          <span class="found-val mono">{watchdogBar().text}</span>
          <div class="wdt-sweep-bar" style={{ width: `${watchdogBar().pct}%` }} />
        </div>
      </div>
    </section>
  );
}
