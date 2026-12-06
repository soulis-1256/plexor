import type { ConsoleSnapshot, SlotName } from './types';

export type ScenarioId = '01_update' | '02_security' | '03_hang' | '04_selftest' | '05_powercut';

export interface ScenarioSpec {
  id: ScenarioId;
  num: string;
  title: string;
  shortDesc: string;
  whatItTests: string;
  whatToWatch: string;
  nextId: ScenarioId | null;
}

export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    id: '01_update',
    num: '01',
    title: 'Safe OS Update',
    shortDesc: 'Write to standby slot, boot & verify',
    whatItTests:
      'Streams a signed QNX 8.0 release strictly into the inactive standby slot, reboots into it under a hardware watchdog timer, runs health checks, and commits the switch.',
    whatToWatch:
      'The active OS stays untouched while the standby slot fills up, then the two slots swap roles cleanly.',
    nextId: '02_security',
  },
  {
    id: '02_security',
    num: '02',
    title: 'Tamper & Downgrade Gate',
    shortDesc: 'Reject forged signatures & old releases',
    whatItTests:
      'Sends a tampered update with a forged Ed25519 signature and an older v1.0.0 release. QGuard checks both from the header before writing a single byte to disk.',
    whatToWatch:
      'Both attacks are rejected immediately while neither OS slot is modified.',
    nextId: '03_hang',
  },
  {
    id: '03_hang',
    num: '03',
    title: 'Frozen Kernel Rollback',
    shortDesc: 'Hardware watchdog recovers a hung boot',
    whatItTests:
      'Installs a validly signed kernel that freezes during early boot. Because the UEFI bootloader armed the hardware watchdog before starting QNX, the timer resets the machine automatically.',
    whatToWatch:
      'Watch the watchdog timer count to zero, trigger a hardware reset, and automatically return to the confirmed OS.',
    nextId: '04_selftest',
  },
  {
    id: '04_selftest',
    num: '04',
    title: 'Failed Self-Test Rollback',
    shortDesc: 'App health check vetoes a bad release',
    whatItTests:
      'Installs a full bootable OS whose post-boot application self-test fails. The one-shot verifier refuses to commit and leaves the watchdog armed to force a clean rollback.',
    whatToWatch:
      'QNX boots all the way up, fails Step 4 (Health Check), and rolls back to the last working slot.',
    nextId: '05_powercut',
  },
  {
    id: '05_powercut',
    num: '05',
    title: 'Mid-Update Power Cut',
    shortDesc: 'Pull the plug halfway through flashing',
    whatItTests:
      'Starts streaming a new OS into the standby slot and kills VM power abruptly 6 MiB in. Powering back on proves the running OS and dual-copy boot metadata survived intact.',
    whatToWatch:
      'The partial write stays isolated inside the standby slot; Cold Boot brings QNX straight back on the active slot.',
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
