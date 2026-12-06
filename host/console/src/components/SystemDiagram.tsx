import { createEffect, createSignal, onCleanup } from 'solid-js';
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  Lock,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-solid';
import { formatBytes } from '../api';
import { epochToVersion, getActiveSlot } from '../scenarios';
import type { ConsoleSnapshot, SlotName } from '../types';

export interface SecurityPulse {
  kind: 'forged' | 'downgrade';
  id: number;
}

interface SystemDiagramProps {
  state: ConsoleSnapshot;
  securityPulse: SecurityPulse | null;
}

const BOOT_MILESTONES = [
  { id: 'uefi', label: 'UEFI' },
  { id: 'wdt', label: 'Watchdog' },
  { id: 'kernel', label: 'QNX Boot' },
  { id: 'verify', label: 'Health Check' },
] as const;

type MilestoneId = (typeof BOOT_MILESTONES)[number]['id'];
type BayTone = 'active' | 'standby' | 'flashing' | 'trial' | 'cut';
type GateMode = 'live' | 'ok' | 'idle';

interface BayViewModel {
  tone: BayTone;
  flag: string;
  version: string;
  caption: string;
  kernelPct: number;
  kernelVal: string;
  kernelSub: string;
  kernelTone: BayTone;
  rootPct: number;
  rootVal: string;
  rootSub: string;
  rootTone: BayTone;
  gateMode: GateMode;
  gateSub: string;
  sealKicker: string;
  sealSub: string;
  sealVal: string;
  sealMeta: string;
  sealTone: 'ok' | 'accent' | 'warn' | 'danger' | 'muted';
  sealPulsing: boolean;
  footLeft: string;
  pointerActive: boolean;
  pointerLabel: string;
}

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
    const bootSlot = bp().booting_slot;
    if (bootSlot && (vmState() === 'booting' || bp().stage === 'hang_or_fail')) {
      return bootSlot;
    }
    if (vmState() === 'booting' && meta()?.state === 'TRIAL') {
      const pend = meta()?.pending_slot;
      if (pend === 'A' || pend === 'B') return pend;
    }
    return activeSlot();
  };

  const flashingSlot = (): SlotName | null => {
    const tSlot = transfer().target_slot;
    if (transfer().active && (tSlot === 'A' || tSlot === 'B')) return tSlot;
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

  const milestoneState = (id: MilestoneId): 'pill-ok' | 'pill-warn' | 'pill-cut' | 'pill-idle' => {
    const st = bp().stage;
    const running = vmState() === 'running' && props.state.vm.agent_reachable;
    if (vmState() === 'power_cut' || vmState() === 'off') return 'pill-idle';
    if (running && st !== 'hang_or_fail') return 'pill-ok';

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
    const idxMap: Record<MilestoneId, number> = { uefi: 0, wdt: 1, kernel: 2, verify: 3 };
    const idx = idxMap[id];
    const cur = order[st] ?? -1;

    if (st === 'rollback' && idx === 0) return 'pill-cut';
    if (st === 'hang_or_fail') {
      const failedAtCheck = bp().checks.length > 0;
      if (idx === 0) return 'pill-ok';
      if (idx === 1) return 'pill-warn';
      if (failedAtCheck) {
        if (idx === 2) return 'pill-ok';
        if (idx === 3) return 'pill-cut';
      } else {
        if (idx === 2) return 'pill-cut';
        return 'pill-idle';
      }
    }
    if (idx < cur) return 'pill-ok';
    if (idx === cur) return 'pill-warn';
    return 'pill-idle';
  };

  const gatePillClass = (mode: GateMode, id: MilestoneId): 'pill-ok' | 'pill-warn' | 'pill-cut' | 'pill-idle' => {
    if (mode === 'ok') return 'pill-ok';
    if (mode === 'idle') return 'pill-idle';
    return milestoneState(id);
  };

  const describeBay = (slot: SlotName): BayViewModel => {
    const isFlashing = flashingSlot() === slot;
    const isStained = stain().slot === slot;
    const trialTargetSlot = (): SlotName | null => {
      const bootSlot = bp().booting_slot;
      if (bootSlot && (bp().boot_mode === 'TRIAL' || bp().stage === 'hang_or_fail')) {
        return bootSlot;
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
    const slotIfsSize = slot === 'A' ? (meta()?.slot_a_ifs_size ?? 0) : (meta()?.slot_b_ifs_size ?? 0);
    const ifsSizeLabel = slotIfsSize > 0 ? `${formatBytes(slotIfsSize)} · 16 MiB GPT` : '16 MiB raw GPT';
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
    const rootDone = ifsTotal > 0 ? Math.max(0, bytesDone - ifsTotal) : 0;
    const rootPct =
      rootTotal > 0 && bytesDone > ifsTotal
        ? Math.max(0, Math.min(100, (rootDone / rootTotal) * 100))
        : 0;

    if (isFlashing) {
      const bundle = props.state.bundles.find((b) => b.id === tr.bundle_id);
      const pendingEpoch = bundle?.epoch ?? Math.max(minEpoch + 1, slotEpoch || 2);
      return {
        tone: 'flashing',
        flag: 'WRITING UPDATE',
        version: tr.bundle_id ? tr.bundle_id.replace('v2-', 'v2 ') : 'Updating',
        caption: 'Receiving verified QNX image while the active OS keeps running uninterrupted.',
        kernelPct: ifsPct,
        kernelVal: ifsPct >= 100 ? 'Written' : `${Math.round(ifsPct)}%`,
        kernelSub:
          ifsTotal > 0
            ? `${formatBytes(Math.min(bytesDone, ifsTotal))} / ${formatBytes(ifsTotal)}`
            : '16 MiB raw GPT',
        kernelTone: 'flashing',
        rootPct,
        rootVal: rootPct >= 100 ? 'Written' : rootPct > 0 ? `${Math.round(rootPct)}%` : 'Queued',
        rootSub:
          rootTotal > 0
            ? `${formatBytes(Math.min(rootDone, rootTotal))} / ${formatBytes(rootTotal)}`
            : '32 MiB QNX6',
        rootTone: 'flashing',
        gateMode: 'idle',
        gateSub: 'Staged offline — boots under watchdog next',
        sealKicker: 'Layer 04 · Cryptographic & Rollback Seal',
        sealSub: 'Ed25519 signature & epoch verified before first disk write',
        sealVal: 'Header Verified',
        sealMeta: `Epoch ${pendingEpoch} (Pending)`,
        sealTone: 'accent',
        sealPulsing: false,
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
        kernelSub: ifsSizeLabel,
        kernelTone: failedCheck ? 'trial' : 'cut',
        rootPct: failedCheck ? 100 : 0,
        rootVal: failedCheck ? 'Self-Test Fail' : 'Unreached',
        rootSub: '32 MiB QNX6',
        rootTone: 'cut',
        gateMode: 'live',
        gateSub: failedCheck
          ? 'Health check vetoed commit — awaiting rollback'
          : 'Kernel stalled in early boot — awaiting WDT reset',
        sealKicker: 'Layer 04 · Cryptographic & Rollback Seal',
        sealSub: `Commit vetoed — rollback floor remains locked at Epoch ${minEpoch}`,
        sealVal: 'Uncommitted',
        sealMeta: `Floor Unchanged (${minEpoch})`,
        sealTone: 'danger',
        sealPulsing: false,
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
      const trialEpoch = slotEpoch > 0 ? slotEpoch : minEpoch + 1;
      return {
        tone: 'trial',
        flag: 'TESTING NEW OS',
        version: 'Trial Boot',
        caption: 'Booting updated OS under hardware watchdog protection. Must pass health checks to stay active.',
        kernelPct: 100,
        kernelVal: bp().stage === 'ovmf' || bp().stage === 'uefi' ? 'Loading' : 'Booted',
        kernelSub: ifsSizeLabel,
        kernelTone: 'trial',
        rootPct: bp().stage === 'verify' ? 80 : bp().stage === 'network' ? 55 : bp().stage === 'kernel' ? 35 : 14,
        rootVal: checks.length > 0 ? `${passed}/${checks.length} Checks` : bp().stage === 'verify' ? 'Verifying' : 'Mounting',
        rootSub: '32 MiB QNX6',
        rootTone: 'trial',
        gateMode: 'live',
        gateSub: 'Running live verification checks under hardware watchdog',
        sealKicker: 'Layer 04 · Cryptographic & Rollback Seal',
        sealSub: 'Version floor advances only after all health checks pass',
        sealVal: 'Ed25519 Valid',
        sealMeta: `Epoch ${trialEpoch} (Trial)`,
        sealTone: 'warn',
        sealPulsing: false,
        footLeft: cd
          ? `Hardware watchdog armed — ${cd.rem.toFixed(1)}s until auto-reset`
          : 'Booting trial slot under watchdog timer...',
        pointerActive: true,
        pointerLabel: '● UEFI TRIAL POINTER',
      };
    }

    if (isStained) {
      const st = stain();
      const stainPct =
        st.total_bytes > 0 ? Math.max(10, Math.min(92, (st.bytes_written / st.total_bytes) * 100)) : 22;
      const kCutBytes = st.ifs_size > 0 ? Math.min(st.bytes_written, st.ifs_size) : st.bytes_written;
      const rCutBytes = st.ifs_size > 0 ? Math.max(0, st.bytes_written - st.ifs_size) : 0;
      const ifsCut = st.ifs_size > 0 ? Math.min(100, (kCutBytes / st.ifs_size) * 100) : stainPct;
      const rootCut = st.root_size > 0 && rCutBytes > 0 ? Math.min(100, (rCutBytes / st.root_size) * 100) : 0;
      const kCompleteBeforeCut = st.ifs_size > 0 && kCutBytes >= st.ifs_size && rCutBytes > 0;
      return {
        tone: 'cut',
        flag: 'INCOMPLETE WRITE',
        version: 'Interrupted',
        caption: 'Power died mid-flash. Partial corrupted blocks stay strictly isolated from the active OS.',
        kernelPct: ifsCut,
        kernelVal: kCompleteBeforeCut ? 'Uncommitted' : 'Partial Cut',
        kernelSub:
          st.ifs_size > 0
            ? `${formatBytes(kCutBytes)} / ${formatBytes(st.ifs_size)}`
            : `${formatBytes(kCutBytes)} / 16 MiB GPT`,
        kernelTone: 'cut',
        rootPct: rootCut,
        rootVal: rCutBytes > 0 ? 'Partial Cut' : 'Unwritten',
        rootSub:
          rCutBytes > 0
            ? `${formatBytes(rCutBytes)} / ${st.root_size > 0 ? formatBytes(st.root_size) : '32 MiB QNX6'}`
            : '0 B · 32 MiB QNX6',
        rootTone: 'cut',
        gateMode: 'idle',
        gateSub: 'Aborted before boot switch — never selected by UEFI',
        sealKicker: 'Layer 04 · Cryptographic & Rollback Seal',
        sealSub: 'Ping-pong metadata never flipped — partial write ignored on boot',
        sealVal: 'Uncommitted',
        sealMeta: 'Metadata Untouched',
        sealTone: 'danger',
        sealPulsing: false,
        footLeft: `Power cut at ${formatBytes(st.bytes_written)} — ignored on cold boot`,
        pointerActive: false,
        pointerLabel: '✕ ISOLATED CORRUPTION',
      };
    }

    if (isConfirmedActive) {
      const powerCutNote = vmState() === 'power_cut';
      const pulse = !powerCutNote && !isTrialBootingOther ? props.securityPulse : null;
      const isColdBootingActive = !powerCutNote && !isTrialBootingOther && vmState() === 'booting';

      return {
        tone: 'active',
        flag: powerCutNote ? 'ACTIVE · INTACT' : isTrialBootingOther ? 'SAFE FALLBACK' : 'ACTIVE · LOCKED',
        version: knownVersion,
        caption: powerCutNote
          ? 'Untouched by the sudden power cut. Ping-pong metadata still points here for cold boot.'
          : isTrialBootingOther
            ? 'Last confirmed OS kept untouched on disk in case the trial slot fails.'
            : 'Currently running QNX. Updates never write to this slot.',
        kernelPct: 100,
        kernelVal: isColdBootingActive ? 'Booting' : 'Verified',
        kernelSub: ifsSizeLabel,
        kernelTone: 'active',
        rootPct: 100,
        rootVal: isColdBootingActive ? 'Mounting' : 'Verified',
        rootSub: '32 MiB QNX6 · RO',
        rootTone: 'active',
        gateMode: powerCutNote || isTrialBootingOther ? 'ok' : 'live',
        gateSub: powerCutNote
          ? 'Confirmed boot target — ready for cold boot'
          : isTrialBootingOther
            ? 'Confirmed fallback — instant rollback target'
            : isColdBootingActive
              ? 'Cold-booting confirmed OS image...'
              : 'All boot & health checks confirmed',
        sealKicker: pulse
          ? pulse.kind === 'forged'
            ? 'Layer 04 · Security Gate Blocked'
            : 'Layer 04 · Anti-Rollback Blocked'
          : 'Layer 04 · Cryptographic & Rollback Seal',
        sealSub: pulse
          ? pulse.kind === 'forged'
            ? 'Forged Ed25519 signature rejected from header — 0 bytes written'
            : `Release below Floor Epoch ${minEpoch} rejected — 0 bytes written`
          : 'Pre-write Ed25519 gate + monotonic version floor',
        sealVal: pulse
          ? pulse.kind === 'forged'
            ? 'FORGED SIG · 403'
            : 'DOWNGRADE · 409'
          : 'Ed25519 Verified',
        sealMeta: pulse
          ? pulse.kind === 'forged'
            ? 'Ed25519 Header Gate'
            : `Floor Locked · Epoch ${minEpoch}`
          : `Floor Epoch ${minEpoch}`,
        sealTone: pulse ? 'danger' : 'ok',
        sealPulsing: pulse !== null,
        footLeft: powerCutNote
          ? 'Confirmed OS preserved on disk'
          : isTrialBootingOther
            ? 'Ready for automatic hardware rollback'
            : 'Protected — zero writes allowed here',
        pointerActive: uefiPointerSlot() === slot,
        pointerLabel: powerCutNote
          ? '● UEFI BOOT TARGET'
          : isTrialBootingOther
            ? '○ FALLBACK COPY'
            : '● UEFI ACTIVE POINTER',
      };
    }

    const blockedAtGate = props.securityPulse !== null;
    return {
      tone: 'standby',
      flag: isUncommittedTrialRemnant ? 'ROLLED BACK' : 'STANDBY',
      version: knownVersion,
      caption: isUncommittedTrialRemnant
        ? 'Rejected trial image sits inactive here. Ignored by UEFI until overwritten by the next update.'
        : slotEpoch > 0
          ? 'Previous confirmed OS kept as rollback fallback and safe target for the next update.'
          : 'Inactive backup slot. Safe target for streaming the next QNX release.',
      kernelPct: slotEpoch > 0 ? 100 : 0,
      kernelVal: isUncommittedTrialRemnant ? 'Rejected' : slotEpoch > 0 ? 'Standby' : 'Empty',
      kernelSub: ifsSizeLabel,
      kernelTone: 'standby',
      rootPct: slotEpoch > 0 ? 100 : 0,
      rootVal: isUncommittedTrialRemnant ? 'Rejected' : slotEpoch > 0 ? 'Standby' : 'Empty',
      rootSub: '32 MiB QNX6',
      rootTone: 'standby',
      gateMode: 'idle',
      gateSub: isUncommittedTrialRemnant
        ? 'Previous trial failed gate — ignored by UEFI'
        : 'Runs automatically on next trial boot',
      sealKicker: 'Layer 04 · Cryptographic & Rollback Seal',
      sealSub: blockedAtGate
        ? '0 bytes written — invalid update blocked at active OS gate'
        : 'Pre-write Ed25519 gate + monotonic version floor',
      sealVal: blockedAtGate
        ? 'Untouched (0 B)'
        : isUncommittedTrialRemnant
          ? 'Vetoed Trial'
          : slotEpoch > 0
            ? 'Fallback Copy'
            : 'Unprovisioned',
      sealMeta: isUncommittedTrialRemnant
        ? 'Below Commit'
        : slotEpoch > 0
          ? `Epoch ${slotEpoch}`
          : 'Ready for Update',
      sealTone: 'muted',
      sealPulsing: false,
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
                <span class="bay-os-tag">QNX</span>
              </div>
              <p class="bay-caption">{info().caption}</p>
            </div>
          </div>
          <span class={`bay-flag flag-${info().tone}`}>{info().flag}</span>
        </div>

        {/* 4-Slab OS Architecture Stack — fills bay vertically with live state */}
        <div class="slab-stack">
          {/* Layer 01: Boot Kernel */}
          <div class="os-slab">
            <div
              class={`slab-fill sfill-${info().kernelTone}`}
              style={{ width: `${info().kernelPct}%` }}
            />
            <div class="slab-l">
              <div class="slab-k">Layer 01 · Boot Kernel (IFS_{slot})</div>
              <div class="slab-t">QNX Microkernel &amp; Startup</div>
            </div>
            <div class="slab-r">
              <div class={`slab-big sval-${info().kernelTone}`}>{info().kernelVal}</div>
              <div class="slab-sub">{info().kernelSub}</div>
            </div>
          </div>

          {/* Layer 02: Immutable System */}
          <div class="os-slab">
            <div
              class={`slab-fill sfill-${info().rootTone}`}
              style={{ width: `${info().rootPct}%` }}
            />
            <div class="slab-l">
              <div class="slab-k">Layer 02 · Immutable System (ROOT_{slot})</div>
              <div class="slab-t">Read-Only /system Filesystem &amp; Services</div>
            </div>
            <div class="slab-r">
              <div class={`slab-big sval-${info().rootTone}`}>{info().rootVal}</div>
              <div class="slab-sub">{info().rootSub}</div>
            </div>
          </div>

          {/* Layer 03: Post-Boot Verification Gate */}
          <div class="os-slab os-slab-gate">
            <div class="slab-l">
              <div class="slab-k">Layer 03 · Post-Boot Gate</div>
              <div class="slab-s">{info().gateSub}</div>
            </div>
            <div class="slab-gates">
              {BOOT_MILESTONES.map((m) => {
                const st = () => gatePillClass(info().gateMode, m.id);
                return (
                  <span class={`slab-gate-pill ${st()}`}>
                    {st() === 'pill-ok' && <Check size={10} />}
                    {st() === 'pill-cut' && <X size={10} />}
                    <span>{m.label}</span>
                  </span>
                );
              })}
            </div>
          </div>

          {/* Layer 04: Cryptographic & Rollback Seal */}
          <div class={`os-slab os-slab-seal ${info().sealPulsing ? 'is-pulse-blocked' : ''}`}>
            <div class="slab-l">
              <div class="slab-k slab-k-row">
                {info().sealPulsing && <ShieldAlert size={12} class="seal-alert-icon" />}
                <span>{info().sealKicker}</span>
              </div>
              <div class="slab-s">{info().sealSub}</div>
            </div>
            <div class="slab-r">
              <div class={`slab-big slab-big-sm seal-${info().sealTone}`}>{info().sealVal}</div>
              <div class="slab-sub">{info().sealMeta}</div>
            </div>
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
