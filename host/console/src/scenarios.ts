import type { ConsoleSnapshot, SlotName } from './types';

export type ScenarioId = '01_update' | '02_security' | '03_hang' | '04_selftest' | '05_powercut';

export interface ScenarioSpec {
  id: ScenarioId;
  num: string;
  tabLabel: string;
  title: string;
  whatItTests: string;
  whatToWatch: string;
  nextId: ScenarioId | null;
}

export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    id: '01_update',
    num: '01',
    tabLabel: 'Update',
    title: 'Safe OS Update',
    whatItTests:
      'Streams a signed QNX release strictly into the inactive Standby slot, reboots into it under the hardware watchdog, verifies system health, and commits the swap.',
    whatToWatch:
      'Watch the running slot stay at 0 MiB while the spare slot fills, then "Boots from here" moves cleanly over.',
    nextId: '02_security',
  },
  {
    id: '02_security',
    num: '02',
    tabLabel: 'Security',
    title: 'Tamper & Downgrade Gate',
    whatItTests:
      'Sends a tampered update with a forged Ed25519 signature and an older v1.0.0 release. Plexor verifies both from the 256-byte header before touching disk.',
    whatToWatch:
      'Both attacks trigger HTTP 403 / 409 stamps immediately while both OS slots stay at 0 MiB written.',
    nextId: '03_hang',
  },
  {
    id: '03_hang',
    num: '03',
    tabLabel: 'Hang',
    title: 'Early Boot Rollback',
    whatItTests:
      'Deploys a signed QNX image that deliberately stalls during startup. Because UEFI armed the hardware watchdog before starting QNX, the timer resets the machine automatically.',
    whatToWatch:
      'Watch the hardware watchdog count down to zero, reset the VM, and snap "Boots from here" back to the working slot.',
    nextId: '04_selftest',
  },
  {
    id: '04_selftest',
    num: '04',
    tabLabel: 'Self-Test',
    title: 'Failed Self-Test Rollback',
    whatItTests:
      'Deploys a full bootable OS whose post-boot app self-test fails. The one-shot verifier vetoes commit and leaves the watchdog armed to force automatic rollback.',
    whatToWatch:
      'QNX boots up, fails its self-test in the ledger, vetoes commit, and rolls straight back via the watchdog.',
    nextId: '05_powercut',
  },
  {
    id: '05_powercut',
    num: '05',
    tabLabel: 'Power Cut',
    title: 'Mid-Update Power Cut',
    whatItTests:
      'Starts streaming a new OS into the Standby slot and cuts VM power abruptly 6 MiB in. Cold boot checks that the original slot, version and boot record stayed the same.',
    whatToWatch:
      'The red cut line stays isolated inside the spare slot; Cold Boot brings QNX straight back on the intact running slot.',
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
    return { bundleId: 'v2.0.0', version: 'v2.0.0', targetSlot, available: true };
  }
  if (minEpoch === 2) {
    return { bundleId: 'v3.0.0', version: 'v3.0.0', targetSlot, available: true };
  }
  return { bundleId: 'v3.0.0', version: 'v3.0.0', targetSlot, available: false };
}
