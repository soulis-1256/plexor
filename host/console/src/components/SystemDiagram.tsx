import { createEffect, createSignal, onCleanup } from 'solid-js';
import {
  ArrowLeft,
  ArrowRight,
  ArrowLeftRight,
  Check,
  Clock,
  HardDrive,
  Lock,
  PowerOff,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-solid';
import { formatBytes } from '../api';
import { epochToVersion, getActiveSlot } from '../scenarios';
import type { ConsoleSnapshot, SlotName } from '../types';

interface SystemDiagramProps {
  state: ConsoleSnapshot;
}

const LIFECYCLE_STAGES = [
  { id: 'uefi', num: '1', title: 'UEFI Switcher', desc: 'Selects healthy slot' },
  { id: 'wdt', num: '2', title: 'Hardware Watchdog', desc: 'Guards trial boots' },
  { id: 'kernel', num: '3', title: 'QNX 8.0 Boot', desc: 'Starts OS & network' },
  { id: 'verify', num: '4', title: 'Health Check', desc: 'Verifies & commits' },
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

  const flashingSlot = (): SlotName | null => {
    if (transfer().active && transfer().target_slot) return transfer().target_slot as SlotName;
    if (targetOta()?.in_progress && props.state.target?.running_slot) {
      return props.state.target.running_slot === 'A' ? 'B' : 'A';
    }
    return null;
  };

  const flashPct = (): number => {
    const ota = targetOta();
    const tr = transfer();
    const done = ota?.in_progress && ota.bytes_written > 0 ? ota.bytes_written : tr.bytes_written || tr.bytes_sent;
    const total = ota?.in_progress && ota.total_bytes > 0 ? ota.total_bytes : tr.total_bytes;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, (done / total) * 100));
  };

  const flashLabel = (): string => {
    const ota = targetOta();
    const tr = transfer();
    const done = ota?.in_progress && ota.bytes_written > 0 ? ota.bytes_written : tr.bytes_written || tr.bytes_sent;
    const total = ota?.in_progress && ota.total_bytes > 0 ? ota.total_bytes : tr.total_bytes;
    if (total <= 0) return 'Preparing transfer...';
    return `${formatBytes(done)} / ${formatBytes(total)}`;
  };

  const wdtCountdown = () => {
    const p = bp();
    if (!p.wdt_armed || !p.wdt_armed_at_ms || p.wdt_window_sec <= 0) return null;
    const elapsed = Math.max(0, (nowMs() - p.wdt_armed_at_ms) / 1000);
    const rem = Math.max(0, p.wdt_window_sec - elapsed);
    return { rem, windowSec: p.wdt_window_sec, critical: rem <= 2.5 };
  };

  const watchdogSummary = () => {
    if (vmState() === 'power_cut' || vmState() === 'off') {
      return { tone: 'wdt-off', value: 'Powered Off', icon: 'off' as const };
    }
    const cd = wdtCountdown();
    if (cd) {
      return {
        tone: cd.critical ? 'wdt-danger' : 'wdt-armed',
        value: `Armed · ${cd.rem.toFixed(1)}s left`,
        icon: 'armed' as const,
      };
    }
    if (bp().stage === 'rollback' || bp().wdt_reset_seen) {
      return { tone: 'wdt-danger', value: 'Reset Triggered', icon: 'rollback' as const };
    }
    return { tone: 'wdt-ready', value: 'Ready (Disarmed)', icon: 'ready' as const };
  };

  const describeSlot = (slot: SlotName) => {
    const isFlashing = flashingSlot() === slot;
    const isStained = stain().slot === slot;
    const isBootingTrial =
      vmState() === 'booting' && bp().booting_slot === slot && bp().boot_mode === 'TRIAL';
    const isFailedTrial =
      bp().stage === 'hang_or_fail' && bp().booting_slot === slot;
    const isConfirmedActive = activeSlot() === slot;
    const isTrialBootingOther =
      (vmState() === 'booting' || bp().stage === 'hang_or_fail') &&
      bp().booting_slot !== null &&
      bp().booting_slot !== slot;

    const slotEpoch =
      slot === 'A' ? (meta()?.slot_a_epoch ?? 1) : (meta()?.slot_b_epoch ?? 0);
    const knownVersion =
      props.state.target?.running_slot === slot
        ? `QNX 8.0 · v${props.state.target.version}`
        : slotEpoch > 0
          ? `QNX 8.0 · ${epochToVersion(slotEpoch)}`
          : 'Empty Standby';

    const tr = transfer();
    const ota = targetOta();
    const bytesDone = ota?.in_progress && ota.bytes_written > 0 ? ota.bytes_written : tr.bytes_written || tr.bytes_sent;
    const ifsTotal = ota?.in_progress && tr.ifs_size > 0 ? tr.ifs_size : tr.ifs_size;
    const rootTotal = tr.root_size;
    const ifsPct = ifsTotal > 0 ? Math.max(0, Math.min(100, (bytesDone / ifsTotal) * 100)) : 0;
    const rootPct =
      rootTotal > 0 && bytesDone > ifsTotal
        ? Math.max(0, Math.min(100, ((bytesDone - ifsTotal) / rootTotal) * 100))
        : 0;

    if (isFlashing) {
      return {
        cardTone: 'slot-updating',
        badge: 'WRITING UPDATE',
        badgeTone: 'pill-accent',
        title: transfer().label ? `Receiving ${transfer().label}` : 'Receiving Update',
        role: 'Streaming verified OS image here while the active OS keeps running.',
        layers: [
          { name: 'Boot Kernel', status: ifsPct >= 100 ? 'Written' : `${Math.round(ifsPct)}%`, tone: 'accent' as const },
          { name: 'OS System (/system)', status: rootPct > 0 ? `${Math.round(rootPct)}%` : 'Queued', tone: rootPct > 0 ? ('accent' as const) : ('idle' as const) },
        ],
        trackKind: 'progress' as const,
        trackPct: flashPct(),
        trackText: flashLabel(),
      };
    }

    if (isFailedTrial) {
      const checks = bp().checks;
      const failedCheck = checks.find((c) => c.status === 'fail');
      return {
        cardTone: 'slot-danger',
        badge: 'BOOT FAILED',
        badgeTone: 'pill-danger',
        title: 'Trial OS Rejected',
        role: failedCheck
          ? 'Post-boot app self-test failed. Verifier refused commit; rolling back.'
          : 'New kernel stopped responding. Hardware watchdog will reset and roll back.',
        layers: [
          { name: 'Boot Kernel', status: failedCheck ? 'Booted' : 'Frozen', tone: failedCheck ? ('warn' as const) : ('danger' as const) },
          { name: 'OS System (/system)', status: failedCheck ? 'Self-test failed' : 'Unreached', tone: 'danger' as const },
        ],
        trackKind: 'danger' as const,
        trackPct: 100,
        trackText: failedCheck
          ? 'Health check failed — watchdog rollback armed'
          : 'Frozen boot — awaiting watchdog reset',
      };
    }

    if (isBootingTrial) {
      const checks = bp().checks;
      const passed = checks.filter((c) => c.status === 'pass').length;
      return {
        cardTone: 'slot-trial',
        badge: 'TESTING NEW OS',
        badgeTone: 'pill-warn',
        title: 'Trial Boot in Progress',
        role: 'Booting updated OS under hardware watchdog. Must pass health checks to stay active.',
        layers: [
          { name: 'Boot Kernel', status: 'Starting', tone: 'warn' as const },
          { name: 'OS System (/system)', status: checks.length > 0 ? `${passed}/${checks.length} checks` : 'Verifying', tone: 'warn' as const },
        ],
        trackKind: 'trial' as const,
        trackPct: bp().stage === 'verify' ? 75 : bp().stage === 'kernel' ? 50 : 25,
        trackText:
          checks.length > 0
            ? `Verifying system health (${passed}/${checks.length} checks passed)...`
            : 'Booting trial slot under watchdog timer...',
      };
    }

    if (isStained) {
      const stainPct =
        stain().total_bytes > 0
          ? Math.max(8, Math.min(95, (stain().bytes_written / stain().total_bytes) * 100))
          : 22;
      return {
        cardTone: 'slot-danger',
        badge: 'INCOMPLETE WRITE',
        badgeTone: 'pill-danger',
        title: 'Interrupted Update',
        role: 'Power died mid-flash. This partial write stays completely isolated from the active OS.',
        layers: [
          { name: 'Boot Kernel', status: 'Partial write', tone: 'danger' as const },
          { name: 'OS System (/system)', status: 'Incomplete', tone: 'danger' as const },
        ],
        trackKind: 'stain' as const,
        trackPct: stainPct,
        trackText: `Cut at ${formatBytes(stain().bytes_written)} — ignored on reboot`,
      };
    }

    if (isConfirmedActive) {
      const powerCutNote = vmState() === 'power_cut';
      return {
        cardTone: 'slot-active',
        badge: powerCutNote ? 'ACTIVE · INTACT' : isTrialBootingOther ? 'SAFE FALLBACK' : 'ACTIVE OS',
        badgeTone: 'pill-ok',
        title: knownVersion,
        role: powerCutNote
          ? 'Untouched by the mid-flash power cut. Safe to cold-boot immediately.'
          : isTrialBootingOther
            ? 'Last confirmed OS kept untouched on disk in case the trial slot fails.'
            : 'Currently running QNX 8.0. Updates never write to this slot.',
        layers: [
          { name: 'Boot Kernel', status: 'Verified', tone: 'ok' as const },
          { name: 'OS System (/system)', status: 'Verified', tone: 'ok' as const },
        ],
        trackKind: 'ok' as const,
        trackPct: 100,
        trackText: powerCutNote
          ? 'Confirmed OS preserved on disk'
          : isTrialBootingOther
            ? 'Ready for instant hardware rollback'
            : 'Confirmed & protected from writes',
      };
    }

    return {
      cardTone: 'slot-standby',
      badge: 'STANDBY',
      badgeTone: 'pill-neutral',
      title: knownVersion,
      role:
        slotEpoch > 0
          ? 'Previous confirmed OS kept as instant rollback fallback and next update target.'
          : 'Inactive backup slot. Receives OS updates safely without touching the running system.',
      layers: [
        { name: 'Boot Kernel', status: slotEpoch > 0 ? 'Standby copy' : 'Empty', tone: 'idle' as const },
        { name: 'OS System (/system)', status: slotEpoch > 0 ? 'Standby copy' : 'Empty', tone: 'idle' as const },
      ],
      trackKind: 'idle' as const,
      trackPct: 0,
      trackText: 'Safe target for next OS update',
    };
  };

  const bridgeState = () => {
    const f = flashingSlot();
    if (f === 'B') return { dir: 'right' as const, tone: 'bridge-accent', title: 'Writing update to Slot B' };
    if (f === 'A') return { dir: 'left' as const, tone: 'bridge-accent', title: 'Writing update to Slot A' };
    if (bp().stage === 'rollback') {
      return {
        dir: activeSlot() === 'A' ? ('left' as const) : ('right' as const),
        tone: 'bridge-danger',
        title: `Rolling back to Slot ${activeSlot()}`,
      };
    }
    return { dir: 'both' as const, tone: 'bridge-idle', title: 'Symmetric A/B slot pair' };
  };

  const stageState = (id: (typeof LIFECYCLE_STAGES)[number]['id']) => {
    const st = bp().stage;
    const running = vmState() === 'running' && props.state.vm.agent_reachable;
    if (vmState() === 'power_cut' || vmState() === 'off') return 'lc-idle';
    if (running && st !== 'hang_or_fail') return 'lc-done';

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

    if (st === 'rollback' && idx === 0) return 'lc-fault';
    if (st === 'hang_or_fail' && (idx === 1 || idx === 3)) return idx === 3 ? 'lc-fault' : 'lc-warn';
    if (idx < cur) return 'lc-done';
    if (idx === cur) return 'lc-active';
    return 'lc-idle';
  };

  const renderSlotCard = (slot: SlotName) => {
    const info = () => describeSlot(slot);
    return (
      <div class={`slot-card ${info().cardTone}`}>
        <div class="slot-card-top">
          <span class="slot-name">Slot {slot}</span>
          <span class={`slot-pill ${info().badgeTone}`}>{info().badge}</span>
        </div>

        <div class="slot-version-block">
          <div class="slot-version">{info().title}</div>
        </div>

        <p class="slot-role">{info().role}</p>

        <div class="slot-layers">
          {info().layers.map((layer) => (
            <div class={`slot-layer layer-${layer.tone}`}>
              <span class="layer-name">{layer.name}</span>
              <span class="layer-status">{layer.status}</span>
            </div>
          ))}
        </div>

        {/* Permanently reserved 54px bottom track — zero height change across every state */}
        <div class={`slot-track track-${info().trackKind}`}>
          <div class="slot-track-meta">
            <span class="slot-track-text">{info().trackText}</span>
            {info().trackKind === 'progress' && (
              <span class="slot-track-pct">{Math.round(info().trackPct)}%</span>
            )}
          </div>
          <div class="slot-bar-bg">
            <div
              class={`slot-bar-fill fill-${info().trackKind}`}
              style={{ width: `${info().trackPct}%` }}
            />
          </div>
        </div>
      </div>
    );
  };

  return (
    <section class="diagram-column">
      <div class="diagram-intro-row">
        <div class="diagram-intro-copy">
          <h1 class="diagram-heading">How Dual-Slot (A/B) Storage Protects QNX</h1>
          <p class="diagram-explainer">
            The device holds two full OS slots. Updates only write to the inactive <strong>Standby</strong> slot—so a crash, bad build, or power cut can never harm the running OS.
          </p>
        </div>

        <div class={`wdt-card ${watchdogSummary().tone}`}>
          <div class="wdt-icon-box">
            {watchdogSummary().icon === 'armed' && <Clock size={18} />}
            {watchdogSummary().icon === 'rollback' && <RotateCcw size={18} />}
            {watchdogSummary().icon === 'off' && <PowerOff size={18} />}
            {watchdogSummary().icon === 'ready' && <ShieldCheck size={18} />}
          </div>
          <div class="wdt-copy">
            <span class="wdt-label">Hardware Watchdog</span>
            <span class="wdt-value">{watchdogSummary().value}</span>
          </div>
        </div>
      </div>

      <div class="ab-stage-card">
        <div class="ab-slots-grid">
          {renderSlotCard('A')}

          <div class={`slot-bridge ${bridgeState().tone}`} title={bridgeState().title}>
            {bridgeState().dir === 'right' && <ArrowRight size={18} />}
            {bridgeState().dir === 'left' && <ArrowLeft size={18} />}
            {bridgeState().dir === 'both' && <ArrowLeftRight size={16} />}
          </div>

          {renderSlotCard('B')}
        </div>

        <div class="ab-foundation-row">
          <div class="foundation-pill">
            <Lock size={15} class="foundation-icon" />
            <div class="foundation-copy">
              <span class="foundation-title">Read-Only Bootloader (UEFI)</span>
              <span class="foundation-desc">Never modified during updates; picks the healthy slot &amp; arms the watchdog.</span>
            </div>
          </div>
          <div class="foundation-pill">
            <HardDrive size={15} class="foundation-icon" />
            <div class="foundation-copy">
              <span class="foundation-title">Shared User Data (/data)</span>
              <span class="foundation-desc">Separate from both OS slots so application data survives updates &amp; rollbacks.</span>
            </div>
          </div>
        </div>
      </div>

      <div class="lifecycle-card" aria-label="Hardware boot lifecycle">
        <div class="lifecycle-grid">
          {LIFECYCLE_STAGES.map((stage) => {
            const cls = () => stageState(stage.id);
            return (
              <div class={`lifecycle-step ${cls()}`}>
                <div class="lc-head">
                  <span class="lc-num">
                    {cls() === 'lc-done' ? (
                      <Check size={12} />
                    ) : cls() === 'lc-fault' ? (
                      <X size={12} />
                    ) : (
                      stage.num
                    )}
                  </span>
                  <span class="lc-title">{stage.title}</span>
                </div>
                <div class="lc-desc">
                  {stage.id === 'uefi' && bp().stage === 'rollback'
                    ? `Rolling back to Slot ${activeSlot()}`
                    : stage.id === 'wdt' && wdtCountdown()
                      ? `${(wdtCountdown()?.rem ?? 0).toFixed(1)}s until auto-reset`
                      : stage.id === 'verify' && bp().stage === 'hang_or_fail'
                        ? 'Self-test failed — vetoed'
                        : stage.desc}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
