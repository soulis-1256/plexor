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
      'Streams a signed QNX 8.0 release strictly into the inactive Standby slot, reboots into it under the hardware watchdog, verifies system health, and commits the swap.',
    whatToWatch:
      'Watch the Active slot remain untouched while Standby fills up, then both slots swap roles cleanly.',
    nextId: '02_security',
  },
  {
    id: '02_security',
    num: '02',
    tabLabel: 'Security',
    title: 'Tamper & Downgrade Gate',
    whatItTests:
      'Sends a tampered update with a forged Ed25519 signature and an older v1.0.0 release. QGuard verifies both from the 256-byte header before touching disk.',
    whatToWatch:
      'Both attacks are rejected immediately while neither OS slot receives a single write.',
    nextId: '03_hang',
  },
  {
    id: '03_hang',
    num: '03',
    tabLabel: 'Hang',
    title: 'Frozen Kernel Rollback',
    whatItTests:
      'Deploys a validly signed kernel that freezes during early boot. Because UEFI armed the hardware watchdog before starting QNX, the timer resets the machine automatically.',
    whatToWatch:
      'Watch the Hardware Watchdog sweep to zero, force a real reset, and return cleanly to the confirmed slot.',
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
      'QNX boots up, fails its Health Check, and rolls straight back to the last working slot.',
    nextId: '05_powercut',
  },
  {
    id: '05_powercut',
    num: '05',
    tabLabel: 'Power Cut',
    title: 'Mid-Update Power Cut',
    whatItTests:
      'Starts streaming a new OS into the Standby slot and cuts VM power abruptly 6 MiB in. Cold-booting proves the active OS and dual-copy boot metadata survived intact.',
    whatToWatch:
      'The partial write stays isolated inside Standby; Cold Boot brings QNX straight back on the active slot.',
    nextId: null,
  },
];

export interface ActiveRunState {
  scenarioId: ScenarioId;
  stage: 'flashing' | 'booting' | 'power_cut' | 'recovering';
  baselineSlot: SlotName;
  baselineRollbacks: number;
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

export function epochToVersion(epoch: number): string {
  if (epoch === 1) return 'v1.0.0';
  if (epoch === 2) return 'v2.0.0';
  if (epoch === 3) return 'v3.0.0';
  if (epoch > 3) return `v${epoch}.0.0`;
  return 'Standby (Empty)';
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
