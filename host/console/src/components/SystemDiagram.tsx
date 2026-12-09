import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { formatBytes } from '../api';
import { deriveConsolePhase, epochToVersion, formatShortVersion } from '../scenarios';
import type { ConsoleSnapshot, RejectionStamp, SlotName } from '../types';
import { EventLedger } from './EventLedger';

export type FocusLevel = 'focus' | 'secondary' | 'dim';

export interface DemoFocusOverride {
  rail?: FocusLevel;
  uefi?: FocusLevel;
  wdt?: FocusLevel;
  slotA?: FocusLevel;
  slotB?: FocusLevel;
  data?: FocusLevel;
  ledger?: FocusLevel;
  spotlight?: boolean;
}

interface SystemDiagramProps {
  state: ConsoleSnapshot;
  rejectionStamps: RejectionStamp[];
  focusOverride?: DemoFocusOverride | null;
}

type BarTone = 'ok' | 'acc' | 'warn' | 'bad' | 'idle';
type PulseTone = 'ok' | 'acc' | 'warn' | 'bad' | null;

interface SlotVisual {
  version: string;
  status: string;
  tone: BarTone;
  pulse: PulseTone;
  ifsPct: number;
  rootPct: number;
  ifsWritePct: number | null;
  rootWritePct: number | null;
  ifsBusy: boolean;
  rootBusy: boolean;
  bootSweep: boolean;
  ifsSub: string;
  rootSub: string;
  cutInIfsPct: number | null;
  cutInRootPct: number | null;
  isCutLayer: boolean;
  liveCut: boolean;
  frozenPulse: boolean;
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

  // Semantic phase spotlight: dim inactive regions so the viewer's eye locks onto what changes
  const focusMap = createMemo(() => {
    const ov = props.focusOverride;
    if (ov) {
      const def: FocusLevel = ov.spotlight === false ? 'focus' : 'dim';
      return {
        rail: ov.rail ?? def,
        uefi: ov.uefi ?? def,
        wdt: ov.wdt ?? def,
        slotA: ov.slotA ?? def,
        slotB: ov.slotB ?? def,
        data: ov.data ?? def,
        ledger: ov.ledger ?? def,
        ledgerSpotlight: ov.spotlight !== false,
      };
    }

    const ph = phase();
    const st = stain();
    const hasStamps = props.rejectionStamps.length > 0;

    if (ph.kind === 'writing' && ph.writingSlot) {
      return {
        rail: 'dim' as FocusLevel,
        uefi: 'dim' as FocusLevel,
        wdt: 'dim' as FocusLevel,
        slotA: (ph.writingSlot === 'A' ? 'focus' : 'secondary') as FocusLevel,
        slotB: (ph.writingSlot === 'B' ? 'focus' : 'secondary') as FocusLevel,
        data: (hasStamps ? 'focus' : 'dim') as FocusLevel,
        ledger: 'focus' as FocusLevel,
        ledgerSpotlight: true,
      };
    }

    if (ph.kind === 'trial_boot' || ph.kind === 'boot_fault') {
      const target = ph.bootingSlot ?? (ph.activeSlot === 'A' ? 'B' : 'A');
      return {
        rail: 'focus' as FocusLevel,
        uefi: 'focus' as FocusLevel,
        wdt: 'focus' as FocusLevel,
        slotA: (target === 'A' ? 'focus' : 'secondary') as FocusLevel,
        slotB: (target === 'B' ? 'focus' : 'secondary') as FocusLevel,
        data: 'dim' as FocusLevel,
        ledger: 'focus' as FocusLevel,
        ledgerSpotlight: true,
      };
    }

    if (ph.kind === 'rollback') {
      return {
        rail: 'focus' as FocusLevel,
        uefi: 'focus' as FocusLevel,
        wdt: 'focus' as FocusLevel,
        slotA: (ph.activeSlot === 'A' ? 'focus' : 'dim') as FocusLevel,
        slotB: (ph.activeSlot === 'B' ? 'focus' : 'dim') as FocusLevel,
        data: 'dim' as FocusLevel,
        ledger: 'focus' as FocusLevel,
        ledgerSpotlight: true,
      };
    }

    if (ph.kind === 'power_cut') {
      const cutSlot = st.slot ?? (ph.activeSlot === 'A' ? 'B' : 'A');
      return {
        rail: 'secondary' as FocusLevel,
        uefi: 'dim' as FocusLevel,
        wdt: 'dim' as FocusLevel,
        slotA: (cutSlot === 'A' ? 'focus' : 'secondary') as FocusLevel,
        slotB: (cutSlot === 'B' ? 'focus' : 'secondary') as FocusLevel,
        data: 'dim' as FocusLevel,
        ledger: 'focus' as FocusLevel,
        ledgerSpotlight: true,
      };
    }

    if (ph.kind === 'booting') {
      const target = ph.bootingSlot ?? ph.activeSlot;
      return {
        rail: 'focus' as FocusLevel,
        uefi: 'focus' as FocusLevel,
        wdt: 'dim' as FocusLevel,
        slotA: (target === 'A' ? 'focus' : 'dim') as FocusLevel,
        slotB: (target === 'B' ? 'focus' : 'dim') as FocusLevel,
        data: 'dim' as FocusLevel,
        ledger: 'focus' as FocusLevel,
        ledgerSpotlight: true,
      };
    }

    // Calm resting state ('online' / 'off'): full diagram comfortably legible, running slot leads
    return {
      rail: 'focus' as FocusLevel,
      uefi: 'secondary' as FocusLevel,
      wdt: 'secondary' as FocusLevel,
      slotA: (ph.activeSlot === 'A' ? 'focus' : 'secondary') as FocusLevel,
      slotB: (ph.activeSlot === 'B' ? 'focus' : 'secondary') as FocusLevel,
      data: (hasStamps ? 'focus' : 'secondary') as FocusLevel,
      ledger: 'focus' as FocusLevel,
      ledgerSpotlight: false,
    };
  });

  const isBootRailFlowing = () => {
    const k = phase().kind;
    return k === 'booting' || k === 'trial_boot' || k === 'rollback';
  };

  const ledgerLivePulse = (): PulseTone => {
    const k = phase().kind;
    if (k === 'writing' || k === 'booting') return 'acc';
    if (k === 'trial_boot' || k === 'rollback') return 'warn';
    if (k === 'boot_fault' || k === 'power_cut') return 'bad';
    if (k === 'online') return 'ok';
    return null;
  };

  const ledgerActivityTone = (): 'acc' | 'warn' | 'bad' | null => {
    const k = phase().kind;
    if (k === 'booting') return 'acc';
    if (k === 'trial_boot' || k === 'rollback') return 'warn';
    if (k === 'power_cut') return 'bad';
    return null;
  };

  // Which slot UEFI currently points to (confirmed active, or trial slot during trial/fault)
  const bootPointer = () => {
    const ph = phase();
    if (ph.kind === 'power_cut' || ph.kind === 'off') {
      return {
        target: null as SlotName | null,
        tone: 'ok' as const,
        label: null as string | null,
        fallbackSlot: null as SlotName | null,
        poweredOff: true,
      };
    }
    if (ph.kind === 'boot_fault' && ph.bootingSlot) {
      return {
        target: ph.bootingSlot,
        tone: 'bad' as const,
        label: 'Trial failed · resetting',
        fallbackSlot: ph.activeSlot !== ph.bootingSlot ? ph.activeSlot : null,
        poweredOff: false,
      };
    }
    if (ph.kind === 'trial_boot' && ph.bootingSlot) {
      return {
        target: ph.bootingSlot,
        tone: 'warn' as const,
        label: 'Watching new update',
        fallbackSlot: ph.activeSlot !== ph.bootingSlot ? ph.activeSlot : null,
        poweredOff: false,
      };
    }
    if (ph.kind === 'rollback') {
      const m = meta();
      const restoredEpoch = ph.activeSlot === 'A' ? (m?.slot_a_epoch ?? 1) : (m?.slot_b_epoch ?? 1);
      const ver = restoredEpoch > 0 ? epochToVersion(restoredEpoch) : `Slot ${ph.activeSlot}`;
      return {
        target: ph.activeSlot,
        tone: 'warn' as const,
        label: `Rolling back to ${ver}`,
        fallbackSlot: null as SlotName | null,
        poweredOff: false,
      };
    }
    if (ph.kind === 'booting') {
      const recoveringCut = stain().slot !== null;
      return {
        target: ph.bootingSlot ?? ph.activeSlot,
        tone: 'acc' as const,
        label: recoveringCut ? 'Power restored · booting' : 'Booting from here',
        fallbackSlot: null as SlotName | null,
        poweredOff: false,
      };
    }
    return {
      target: ph.activeSlot,
      tone: 'ok' as const,
      label: 'Boots from here',
      fallbackSlot: null as SlotName | null,
      poweredOff: false,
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
    const isStagedPending =
      !isActive &&
      !isTrial &&
      !isFault &&
      !isWriting &&
      meta()?.state === 'TRIAL' &&
      meta()?.pending_slot === slot;
    const isUncommittedRemnant =
      !isActive && !isTrial && !isFault && !isWriting && !isStagedPending && slotEpoch > minEpoch;

    const knownVersion =
      props.state.target?.running_slot === slot
        ? formatShortVersion(props.state.target.version)
        : slotEpoch > 0
          ? epochToVersion(slotEpoch)
          : 'empty';

    // 1. Actively writing sectors to spare slot (mount fresh cyan write layer at 0% over dim base)
    if (isWriting) {
      const tr = transfer();
      const done = tr.bytes_written;
      const ifsTot = tr.ifs_size || 5440000;
      const rootTot = tr.root_size || 0;
      const ifsDone = Math.min(done, ifsTot);
      const rootDone = Math.max(0, done - ifsTot);
      const ifsWritePct = Math.max(0, Math.min(100, (ifsDone / ifsTot) * 100));
      const rootWritePct =
        rootTot > 0 && done > ifsTot ? Math.max(0, Math.min(100, (rootDone / rootTot) * 100)) : 0;
      const bundle = props.state.bundles.find((b) => b.id === tr.bundle_id);
      const verLabel = bundle?.version && bundle.version !== 'missing'
        ? formatShortVersion(bundle.version)
        : tr.bundle_id || 'updating';
      const hadPrior = slotEpoch > 0;

      return {
        version: verLabel,
        status: 'receiving update',
        tone: 'idle',
        pulse: 'acc',
        ifsPct: hadPrior ? 100 : 0,
        rootPct: hadPrior ? 100 : 0,
        ifsWritePct,
        rootWritePct: rootTot > 0 ? rootWritePct : null,
        ifsBusy: ifsWritePct < 100,
        rootBusy: rootTot > 0 && ifsWritePct >= 100 && rootWritePct < 100,
        bootSweep: false,
        ifsSub: ifsWritePct >= 100 ? formatBytes(ifsTot) : `${formatBytes(ifsDone)} / ${formatBytes(ifsTot)}`,
        rootSub:
          rootTot <= 0
            ? 'Kept · 32 MiB'
            : rootWritePct > 0
              ? `${formatBytes(rootDone)} / ${formatBytes(rootTot)}`
              : 'Queued · 32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
        isCutLayer: false,
        liveCut: false,
        frozenPulse: false,
      };
    }

    // 2. Trial boot fault (frozen kernel or failed self-test)
    if (isFault) {
      const failedCheck = bp().checks.some((c) => c.status === 'fail');
      return {
        version: knownVersion === 'empty' ? 'trial' : knownVersion,
        status: failedCheck ? 'self-test failed' : 'kernel frozen',
        tone: 'bad',
        pulse: 'bad',
        ifsPct: 100,
        rootPct: 100,
        ifsWritePct: null,
        rootWritePct: null,
        ifsBusy: false,
        rootBusy: false,
        bootSweep: false,
        ifsSub: failedCheck ? ifsNominal : 'Frozen in boot',
        rootSub: failedCheck ? 'Self-test failed' : '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
        isCutLayer: false,
        liveCut: false,
        frozenPulse: true,
      };
    }

    // 3. Trial booting under hardware watchdog
    if (isTrial) {
      const bundle = props.state.bundles.find((b) => b.id === transfer().bundle_id);
      const verLabel =
        bundle?.version && bundle.version !== 'missing'
          ? formatShortVersion(bundle.version)
          : slotEpoch > 0
            ? epochToVersion(slotEpoch)
            : 'trial';
      return {
        version: verLabel,
        status: bp().stage === 'verify' ? 'running self-test' : 'verifying',
        tone: 'warn',
        pulse: 'warn',
        ifsPct: 100,
        rootPct: 100,
        ifsWritePct: null,
        rootWritePct: null,
        ifsBusy: false,
        rootBusy: false,
        bootSweep: true,
        ifsSub: ifsNominal,
        rootSub: '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
        isCutLayer: false,
        liveCut: false,
        frozenPulse: false,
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

      const cutBundle = props.state.bundles.find((b) => b.id === transfer().bundle_id);
      const cutVer =
        cutBundle?.version && cutBundle.version !== 'missing'
          ? formatShortVersion(cutBundle.version)
          : epochToVersion(minEpoch + 1);

      return {
        version: cutVer,
        status: isLiveCut ? 'incomplete' : 'incomplete · ignored',
        tone: isLiveCut ? 'bad' : 'idle',
        pulse: isLiveCut ? 'bad' : null,
        ifsPct,
        rootPct,
        ifsWritePct: null,
        rootWritePct: null,
        ifsBusy: false,
        rootBusy: false,
        bootSweep: false,
        ifsSub: cutInIfs ? `Cut at ${formatBytes(ifsDone)}` : `${formatBytes(ifsTot)}`,
        rootSub: rootDone > 0 ? `Cut at ${formatBytes(rootDone)}` : 'Unwritten · 32 MiB',
        cutInIfsPct: cutInIfs ? ifsPct : null,
        cutInRootPct: cutInIfs ? null : rootPct,
        isCutLayer: true,
        liveCut: isLiveCut,
        frozenPulse: false,
      };
    }

    // 5. Confirmed active slot (running / intact / fallback / booting)
    if (isActive) {
      const isTrialOther = ph.kind === 'trial_boot' || ph.kind === 'boot_fault';
      const isColdRecovering = ph.kind === 'booting' && stain().slot !== null;
      const statusText = isRollbackHere
        ? 'rolling back'
        : ph.kind === 'power_cut'
          ? 'intact'
          : isTrialOther
            ? 'fallback'
            : isColdRecovering
              ? 'powering on · booting'
              : ph.kind === 'booting'
                ? 'booting'
                : 'running';

      const activePulse: PulseTone = isRollbackHere
        ? 'warn'
        : ph.kind === 'booting'
          ? 'acc'
          : ph.kind === 'online'
            ? 'ok'
            : null;

      return {
        version: knownVersion,
        status: statusText,
        tone: 'ok',
        pulse: activePulse,
        ifsPct: 100,
        rootPct: 100,
        ifsWritePct: null,
        rootWritePct: null,
        ifsBusy: false,
        rootBusy: false,
        bootSweep: ph.kind === 'booting' || isRollbackHere,
        ifsSub: ifsNominal,
        rootSub: '32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
        isCutLayer: false,
        liveCut: false,
        frozenPulse: false,
      };
    }

    // 5b. Newly staged TRIAL slot awaiting reboot (never mislabel as rolled back; respect IFS-only root_size)
    if (isStagedPending) {
      const tr = transfer();
      const wroteRoot = tr.target_slot === slot ? tr.root_size > 0 : true;
      const hadPrior = slotEpoch > 0;
      return {
        version: knownVersion === 'empty' ? 'staged' : knownVersion,
        status: 'staged · ready to reboot',
        tone: 'idle',
        pulse: 'acc',
        ifsPct: hadPrior ? 100 : 0,
        rootPct: hadPrior ? 100 : 0,
        ifsWritePct: 100,
        rootWritePct: wroteRoot ? 100 : null,
        ifsBusy: false,
        rootBusy: false,
        bootSweep: false,
        ifsSub: ifsNominal,
        rootSub: wroteRoot ? '32 MiB' : 'Kept · 32 MiB',
        cutInIfsPct: null,
        cutInRootPct: null,
        isCutLayer: false,
        liveCut: false,
        frozenPulse: false,
      };
    }

    // 6. Calm spare slot
    const filled = slotEpoch > 0;
    return {
      version: knownVersion,
      status: isUncommittedRemnant ? 'update failed' : 'spare',
      tone: 'idle',
      pulse: null,
      ifsPct: filled ? 100 : 0,
      rootPct: filled ? 100 : 0,
      ifsWritePct: null,
      rootWritePct: null,
      ifsBusy: false,
      rootBusy: false,
      bootSweep: false,
      ifsSub: ifsNominal,
      rootSub: '32 MiB',
      cutInIfsPct: null,
      cutInRootPct: null,
      isCutLayer: false,
      liveCut: false,
      frozenPulse: false,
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
    if (
      !isActive &&
      meta()?.state === 'TRIAL' &&
      meta()?.pending_slot === slot &&
      tr.bytes_written > 0 &&
      tr.target_slot === slot
    ) {
      return {
        val: formatMiBCompact(tr.bytes_written),
        caption: `staged on Slot ${slot}`,
        tone: 'acc' as const,
        rule: 'acc' as const,
      };
    }
    if (isActive) {
      const caption =
        ph.kind === 'power_cut'
          ? `written to active Slot ${slot}`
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
    const focus = () => (slot === 'A' ? focusMap().slotA : focusMap().slotB);

    const bootBeamTone = () => {
      if (!vis().bootSweep) return '';
      if (ptr().tone === 'warn') return 'is-boot-sweeping beam-warn';
      return 'is-boot-sweeping beam-acc';
    };

    return (
      <div
        class={`disk-group slot-group focus-${focus()} ${isTarget() ? `is-boot-target target-${ptr().tone}` : ''} ${vis().frozenPulse ? 'is-frozen-pulse' : ''} ${bootBeamTone()}`}
      >
        <div class="group-head">
          <div class="slot-title-line">
            <b>Slot {slot}</b>
            <span class="slot-meta">
              <Show when={vis().pulse !== null}>
                <span class={`status-pulse pulse-${vis().pulse}`} aria-hidden="true" />
              </Show>
              {vis().version} · {vis().status}
            </span>
          </div>
          <Show when={isFallback()}>
            <span class="fallback-pill">Fallback</span>
          </Show>
        </div>

        <div class="bars">
          <div class="bar bar-ifs">
            <Show
              when={!vis().isCutLayer}
              fallback={
                <div
                  class={`bar-fill bar-fill-cut fill-${vis().tone}`}
                  style={{ width: `${vis().ifsPct}%` }}
                />
              }
            >
              <div
                class={`bar-fill fill-${vis().tone}`}
                style={{ width: `${vis().ifsPct}%` }}
              />
            </Show>
            <Show when={vis().ifsWritePct !== null}>
              <div
                class={`bar-fill bar-fill-write fill-acc ${vis().ifsBusy ? 'busy' : ''}`}
                style={{ width: `${vis().ifsWritePct}%` }}
              />
            </Show>
            <Show when={vis().cutInIfsPct !== null}>
              <div class={`cut ${vis().liveCut ? 'is-live-cut' : ''}`} style={{ left: `${vis().cutInIfsPct}%` }} />
            </Show>
            <span class="bar-label">
              IFS_{slot}
              <em>{vis().ifsSub}</em>
            </span>
          </div>

          <div class="bar bar-root">
            <Show
              when={!vis().isCutLayer}
              fallback={
                <div
                  class={`bar-fill bar-fill-cut fill-${vis().tone}`}
                  style={{ width: `${vis().rootPct}%` }}
                />
              }
            >
              <div
                class={`bar-fill fill-${vis().tone}`}
                style={{ width: `${vis().rootPct}%` }}
              />
            </Show>
            <Show when={vis().rootWritePct !== null}>
              <div
                class={`bar-fill bar-fill-write fill-acc ${vis().rootBusy ? 'busy' : ''}`}
                style={{ width: `${vis().rootWritePct}%` }}
              />
            </Show>
            <Show when={vis().cutInRootPct !== null}>
              <div class={`cut ${vis().liveCut ? 'is-live-cut' : ''}`} style={{ left: `${vis().cutInRootPct}%` }} />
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
    <section
      class={`stage-d1 ${focusMap().ledgerSpotlight ? 'is-spotlight-active' : 'is-resting'}`}
      aria-label="Disk strip and live boot state"
    >
      {/* Row 1: UEFI Boot-Path Rail + Full Horizontal Disk Strip */}
      <div class="strip-wrap">
        {/* Explicit UEFI -> Active Slot Boot Pointer Rail (single continuous beam, zero seam) */}
        <div
          class={`boot-rail rail-${bootPointer().tone} focus-${focusMap().rail} ${isBootRailFlowing() ? 'is-flowing' : ''} ${bootPointer().poweredOff ? 'is-power-off' : ''}`}
          aria-live="polite"
        >
          <div class="rail-cell rail-origin">
            <span class="rail-origin-dot" aria-hidden="true" />
            <span class="rail-origin-stem" aria-hidden="true" />
          </div>

          <div class="rail-beam-wrap">
            <div class="rail-cell rail-track">
              <div class={`rail-carriage ${bootPointer().target === 'B' ? 'is-slot-b' : 'is-slot-a'}`}>
                <Show when={bootPointer().label !== null}>
                  <div class={`boot-flag flag-${bootPointer().tone}`}>
                    <span class="boot-caret" aria-hidden="true">▼</span>
                    <span>{bootPointer().label}</span>
                  </div>
                </Show>
              </div>
            </div>
          </div>

          <div class="rail-cell rail-data" />
        </div>

        {/* Disk Strip: UEFI | Slot A (IFS_A + ROOT_A) | Slot B (IFS_B + ROOT_B) | /data */}
        <div class="strip-grid">
          <div class={`disk-group focus-${focusMap().uefi}`}>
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

          <div class={`disk-group focus-${focusMap().data}`}>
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
          <div class={`num-block num-wdt rule-${wdtStat().rule} focus-${focusMap().wdt} ${wdtStat().armed ? 'is-armed' : ''}`}>
            <b class={`num-val tone-${wdtStat().tone}`}>{wdtStat().val}</b>
            <span class="num-cap">{wdtStat().caption}</span>
            <div class="wdt-track" aria-hidden="true">
              <div class={`wdt-fill fill-${wdtStat().tone}`} style={{ width: `${wdtStat().pct}%` }} />
            </div>
          </div>

          <div class={`num-block num-slot-a rule-${slotWriteStat('A').rule} focus-${focusMap().slotA}`}>
            <b class={`num-val tone-${slotWriteStat('A').tone}`}>{slotWriteStat('A').val}</b>
            <span class="num-cap">{slotWriteStat('A').caption}</span>
          </div>

          <div class={`num-block num-slot-b rule-${slotWriteStat('B').rule} focus-${focusMap().slotB}`}>
            <b class={`num-val tone-${slotWriteStat('B').tone}`}>{slotWriteStat('B').val}</b>
            <span class="num-cap">{slotWriteStat('B').caption}</span>
          </div>

          <div class={`metrics-col-data focus-${focusMap().data}`}>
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
        spotlightActive={focusMap().ledgerSpotlight}
        focusLevel={focusMap().ledger}
        livePulseTone={ledgerLivePulse()}
        activityTone={ledgerActivityTone()}
        powerCutWaiting={phase().kind === 'power_cut'}
      />
    </section>
  );
}
