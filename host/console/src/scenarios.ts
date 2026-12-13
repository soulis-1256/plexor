import type { ConsoleSnapshot, SlotName } from './types';

export type ScenarioId = '01_update' | '02_security' | '03_hang' | '04_selftest' | '05_powercut';

export interface ScenarioSpec {
  id: ScenarioId;
  num: string;
  tabLabel: string;
  title: string;
  whatItTests: string;
  nextId: ScenarioId | null;
}

export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    id: '01_update',
    num: '01',
    tabLabel: 'Update',
    title: 'Safe OS Update',
    whatItTests:
      'Writes a signed QNX update to the spare slot without touching the running system, boots it under the hardware watchdog, runs health checks, and locks it in.',
    nextId: '02_security',
  },
  {
    id: '02_security',
    num: '02',
    tabLabel: 'Security',
    title: 'Signature & Downgrade Check',
    whatItTests:
      'Tests header checks before anything writes to disk. Send an update with 1 byte flipped in its Ed25519 signature (HTTP 403), or a validly signed older v1 release below the current version floor (HTTP 409).',
    nextId: '03_hang',
  },
  {
    id: '03_hang',
    num: '03',
    tabLabel: 'Hang',
    title: 'Boot Stall Recovery',
    whatItTests:
      'Installs a signed image that stalls during early startup. The watchdog armed by UEFI runs out, resets the machine, and boots back into the working slot.',
    nextId: '04_selftest',
  },
  {
    id: '04_selftest',
    num: '04',
    tabLabel: 'Self-Test',
    title: 'Failed Health Check',
    whatItTests:
      'Installs an OS that boots cleanly but fails its post-boot app check. Plexor skips the commit and lets the watchdog roll back automatically.',
    nextId: '05_powercut',
  },
  {
    id: '05_powercut',
    num: '05',
    tabLabel: 'Power Cut',
    title: 'Mid-Update Power Loss',
    whatItTests:
      'Cuts power to the VM 14 MiB into writing the spare slot. Turn it back on to verify the running slot and boot records were not touched.',
    nextId: null,
  },
];

export interface ActiveRunState {
  scenarioId: ScenarioId;
  stage: 'flashing' | 'booting' | 'power_cut' | 'recovering';
  baselineSlot: SlotName;
  baselineRollbacks: number;
  baselineVersion?: string;
  baselineSeq?: number;
  targetSlot: SlotName;
  label: string;
}

export interface ScenarioOutcome {
  kind: 'ok' | 'warn' | 'danger';
  text: string;
}

export function getActiveSlot(state: ConsoleSnapshot): SlotName {
  if (state.target?.running_slot) return state.target.running_slot;
  const metaSlot = state.disk_meta?.active_slot;
  return metaSlot === 'B' ? 'B' : 'A';
}

export function getStandbySlot(state: ConsoleSnapshot): SlotName {
  return getActiveSlot(state) === 'A' ? 'B' : 'A';
}

export function getMinEpoch(state: ConsoleSnapshot): number {
  return state.target?.meta.min_epoch ?? state.disk_meta?.min_epoch ?? 1;
}

export type ConsolePhaseKind =
  | 'power_cut'
  | 'off'
  | 'writing'
  | 'boot_fault'
  | 'rollback'
  | 'trial_boot'
  | 'booting'
  | 'online';

export interface ConsolePhase {
  kind: ConsolePhaseKind;
  activeSlot: SlotName;
  writingSlot: SlotName | null;
  bootingSlot: SlotName | null;
}

/**
 * Single source of truth for the live VM/OTA phase shared across HeaderBar,
 * SystemDiagram, and ScenarioGuide so components never disagree on the same frame.
 */
export function deriveConsolePhase(state: ConsoleSnapshot): ConsolePhase {
  const activeSlot = getActiveSlot(state);
  const vmState = state.vm.state;
  const bp = state.boot_pipeline;
  const tr = state.transfer;

  if (vmState === 'power_cut') {
    return { kind: 'power_cut', activeSlot, writingSlot: null, bootingSlot: null };
  }
  if (vmState === 'off') {
    return { kind: 'off', activeSlot, writingSlot: null, bootingSlot: null };
  }
  if (tr.active && (tr.target_slot === 'A' || tr.target_slot === 'B')) {
    return { kind: 'writing', activeSlot, writingSlot: tr.target_slot, bootingSlot: null };
  }
  if (bp.stage === 'hang_or_fail') {
    const slot = bp.booting_slot ?? (activeSlot === 'A' ? 'B' : 'A');
    return { kind: 'boot_fault', activeSlot, writingSlot: null, bootingSlot: slot };
  }
  if (vmState === 'booting' && (bp.stage === 'rollback' || bp.rollback_triggered)) {
    const slot = bp.booting_slot ?? activeSlot;
    return { kind: 'rollback', activeSlot, writingSlot: null, bootingSlot: slot };
  }
  if (vmState === 'booting') {
    // Once plexor-verify has printed COMMITTED and disarmed WDT, transition atomically
    // to online so the 150ms poll gap never renders a half-trial frame with Fallback on the new slot.
    if (bp.stage === 'committed') {
      const committedSlot = bp.booting_slot ?? activeSlot;
      return { kind: 'online', activeSlot: committedSlot, writingSlot: null, bootingSlot: null };
    }
    const meta = state.target?.meta ?? state.disk_meta;
    const isTrial = bp.boot_mode === 'TRIAL' || meta?.state === 'TRIAL';
    if (isTrial) {
      const pend = meta?.pending_slot === 'A' || meta?.pending_slot === 'B' ? meta.pending_slot : null;
      const slot = bp.booting_slot ?? pend ?? (activeSlot === 'A' ? 'B' : 'A');
      return { kind: 'trial_boot', activeSlot, writingSlot: null, bootingSlot: slot };
    }
    return { kind: 'booting', activeSlot, writingSlot: null, bootingSlot: bp.booting_slot ?? activeSlot };
  }
  if (!state.vm.agent_reachable) {
    return { kind: 'booting', activeSlot, writingSlot: null, bootingSlot: activeSlot };
  }
  return { kind: 'online', activeSlot, writingSlot: null, bootingSlot: null };
}

export function epochToVersion(epoch: number): string {
  if (epoch >= 1) return `v${epoch}`;
  return 'Standby (Empty)';
}

export function formatShortVersion(raw: string): string {
  const m = /^v?(\d+)(?:\.0\.0)?(?:-.*)?$/i.exec(raw.trim());
  if (m) return `v${m[1]}`;
  return raw.startsWith('v') ? raw : `v${raw}`;
}

export function getNextSafeUpdateBundle(state: ConsoleSnapshot): {
  bundleId: string;
  version: string;
  targetSlot: SlotName;
  available: boolean;
} {
  const minEpoch = getMinEpoch(state);
  const targetSlot = getStandbySlot(state);
  if (minEpoch <= 1) {
    return { bundleId: 'v2.0.0', version: 'v2', targetSlot, available: true };
  }
  if (minEpoch === 2) {
    return { bundleId: 'v3.0.0', version: 'v3', targetSlot, available: true };
  }
  return { bundleId: 'v3.0.0', version: 'v3', targetSlot, available: false };
}
