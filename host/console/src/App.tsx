import { createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import {
  connectEventStream,
  fetchState,
  otaReboot,
  pushBundle,
  uploadCustomBundle,
  vmBoot,
  vmResetDisk,
} from './api';
import { HeaderBar } from './components/HeaderBar';
import { InspectorDrawer } from './components/InspectorDrawer';
import { ScenarioGuide } from './components/ScenarioGuide';
import { SystemDiagram, type DemoFocusOverride } from './components/SystemDiagram';
import {
  formatShortVersion,
  getActiveSlot,
  getMinEpoch,
  getNextSafeUpdateBundle,
  getStandbySlot,
  type ActiveRunState,
  type ScenarioId,
  type ScenarioOutcome,
} from './scenarios';
import type { ConsoleSnapshot, RejectionStamp, SerialLine } from './types';

const MAX_SERIAL_LINES = 1500;

const INITIAL_STATE: ConsoleSnapshot = {
  vm: {
    state: 'off',
    pid: null,
    port: null,
    disk_path: '',
    boot_count: 0,
    power_cut_count: 0,
    last_transition_ts: null,
    agent_reachable: false,
  },
  target: null,
  disk_meta: null,
  transfer: {
    active: false,
    label: '',
    bundle_id: '',
    target_slot: '',
    phase: 'idle',
    bytes_sent: 0,
    bytes_written: 0,
    total_bytes: 0,
    ifs_size: 0,
    root_size: 0,
    cut_power_at_mb: null,
    last_http_status: null,
    last_message: '',
  },
  boot_pipeline: {
    stage: 'idle',
    booting_slot: null,
    boot_mode: null,
    wdt_armed: false,
    wdt_window_sec: 0,
    wdt_armed_at_ms: null,
    wdt_reset_seen: false,
    rollback_triggered: false,
    checks: [],
  },
  disk_stain: {
    slot: null,
    bytes_written: 0,
    total_bytes: 0,
    ifs_size: 0,
    root_size: 0,
    ts: null,
  },
  bundles: [],
  events: [],
  server_now_ms: 0,
};

const EMPTY_COMPLETED: Record<ScenarioId, boolean> = {
  '01_update': false,
  '02_security': false,
  '03_hang': false,
  '04_selftest': false,
  '05_powercut': false,
};

declare global {
  interface Window {
    __plexorDemo?: {
      setFocus: (override: DemoFocusOverride | null) => void;
      setSnapshot: (snapshot: ConsoleSnapshot | null) => void;
    };
  }
}

export function App() {
  const [state, setState] = createStore<ConsoleSnapshot>(structuredClone(INITIAL_STATE));
  const [demoSnapshot, setDemoSnapshot] = createSignal<ConsoleSnapshot | null>(null);
  const [demoFocus, setDemoFocus] = createSignal<DemoFocusOverride | null>(null);
  const activeState = () => demoSnapshot() ?? state;
  const [serialLines, setSerialLines] = createSignal<SerialLine[]>([]);
  const [sseConnected, setSseConnected] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [inspectorOpen, setInspectorOpen] = createSignal(false);
  const [paceDemo, setPaceDemo] = createSignal(true);

  const [selectedId, setSelectedId] = createSignal<ScenarioId>('01_update');
  const [completedIds, setCompletedIds] = createSignal<Record<ScenarioId, boolean>>({
    ...EMPTY_COMPLETED,
  });
  const [securityChecks, setSecurityChecks] = createSignal({ forged: false, downgrade: false });
  const [rejectionStamps, setRejectionStamps] = createSignal<RejectionStamp[]>([]);
  const [activeRun, setActiveRun] = createSignal<ActiveRunState | null>(null);
  const [outcomes, setOutcomes] = createSignal<Partial<Record<ScenarioId, ScenarioOutcome>>>({});

  const clearRejectionStamps = () => setRejectionStamps([]);
  const addRejectionStamp = (stamp: RejectionStamp) => {
    setRejectionStamps((prev) => [...prev.filter((s) => s.code !== stamp.code), stamp]);
  };

  const markComplete = (id: ScenarioId, text: string) => {
    setCompletedIds((prev) => ({ ...prev, [id]: true }));
    setOutcomes((prev) => ({ ...prev, [id]: { kind: 'ok', text } }));
  };

  const setOutcome = (id: ScenarioId, outcome: ScenarioOutcome) => {
    setOutcomes((prev) => ({ ...prev, [id]: outcome }));
  };

  onMount(() => {
    void fetchState()
      .then((snap) => setState(reconcile(snap)))
      .catch(() => {});

    const disconnect = connectEventStream({
      onOpen: () => setSseConnected(true),
      onError: () => setSseConnected(false),
      onState: (snapshot) => setState(reconcile(snapshot)),
      onSerialBatch: (batch) => {
        setSerialLines((prev) => {
          const next = prev.concat(batch);
          return next.length > MAX_SERIAL_LINES ? next.slice(next.length - MAX_SERIAL_LINES) : next;
        });
      },
      onSerialReset: () => setSerialLines([]),
    });

    window.__plexorDemo = {
      setFocus: (override) => setDemoFocus(override),
      setSnapshot: (snapshot) => setDemoSnapshot(snapshot),
    };

    onCleanup(() => {
      disconnect();
      delete window.__plexorDemo;
    });
  });

  createEffect(() => {
    const run = activeRun();
    if (!run) return;

    const vmState = state.vm.state;
    const online = vmState === 'running' && state.vm.agent_reachable && state.target !== null;
    const tgt = state.target;

    if (run.scenarioId === '01_update') {
      if (online && tgt && tgt.running_slot !== run.baselineSlot && tgt.meta.state === 'CONFIRMED') {
        const ver = formatShortVersion(tgt.version);
        markComplete(
          '01_update',
          `Switched cleanly to Slot ${tgt.running_slot} (${ver}). Slot ${run.baselineSlot} remains untouched as fallback.`,
        );
        setActiveRun(null);
      }
      return;
    }

    if (run.scenarioId === '03_hang' || run.scenarioId === '04_selftest') {
      if (online && tgt && tgt.meta.rollback_count > run.baselineRollbacks) {
        const ver = formatShortVersion(tgt.version);
        const msg =
          run.scenarioId === '03_hang'
            ? `Hardware watchdog reset the stalled OS and restored Slot ${tgt.running_slot} (${ver}) automatically.`
            : `Failed app self-test vetoed commit; watchdog restored Slot ${tgt.running_slot} (${ver}) automatically.`;
        markComplete(run.scenarioId, msg);
        setActiveRun(null);
      }
      return;
    }

    if (run.scenarioId === '05_powercut') {
      if (run.stage === 'flashing' && vmState === 'power_cut') {
        setActiveRun({ ...run, stage: 'power_cut' });
      } else if (run.stage === 'recovering' && online && tgt) {
        if (
          tgt.running_slot === run.baselineSlot && tgt.meta.active_slot === run.baselineSlot &&
          tgt.version === run.baselineVersion && tgt.meta.seq === run.baselineSeq &&
          tgt.meta.state === 'CONFIRMED'
        ) {
          const ver = formatShortVersion(tgt.version);
          markComplete('05_powercut', `Recovered Slot ${tgt.running_slot} (${ver}) with the original boot record.`);
        } else {
          setOutcome('05_powercut', { kind: 'danger', text: 'Recovered OS or boot record differs from the pre-cut state.' });
        }
        setActiveRun(null);
      }
    }
  });

  const handleBoot = async () => {
    setBusy(true);
    try {
      const run = activeRun();
      if (run && run.scenarioId === '05_powercut' && run.stage === 'power_cut') {
        setActiveRun({ ...run, stage: 'recovering' });
      }
      await vmBoot();
    } finally {
      setBusy(false);
    }
  };

  const handleReboot = async () => {
    setBusy(true);
    try {
      await otaReboot();
    } finally {
      setBusy(false);
    }
  };

  const handleResetDisk = async () => {
    setBusy(true);
    clearRejectionStamps();
    setActiveRun(null);
    setCompletedIds({ ...EMPTY_COMPLETED });
    setSecurityChecks({ forged: false, downgrade: false });
    setOutcomes({});
    setSelectedId('01_update');
    try {
      await vmResetDisk();
    } finally {
      setBusy(false);
    }
  };

  const handleRunSafeUpdate = async () => {
    const plan = getNextSafeUpdateBundle(state);
    if (!plan.available) return;
    clearRejectionStamps();
    const baselineSlot = getActiveSlot(state);
    const baselineRollbacks = state.target?.meta.rollback_count ?? 0;

    setBusy(true);
    setActiveRun({
      scenarioId: '01_update',
      stage: 'flashing',
      baselineSlot,
      baselineRollbacks,
      targetSlot: plan.targetSlot,
      label: plan.version,
    });
    try {
      const res = await pushBundle({ bundle_id: plan.bundleId, reboot: true, pace: paceDemo() });
      if (!res.ok) {
        setActiveRun(null);
        setOutcome('01_update', { kind: 'danger', text: res.error ?? 'Could not stream update bundle.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const recordSecurityCheck = (check: 'forged' | 'downgrade', message: string) => {
    const verified = { ...securityChecks(), [check]: true };
    setSecurityChecks(verified);
    if (verified.forged && verified.downgrade) {
      markComplete('02_security', 'Forged signature and older release both rejected before writing.');
    } else {
      setOutcome('02_security', { kind: 'ok', text: message });
    }
  };

  const handleRunForgedSig = async () => {
    setBusy(true);
    try {
      const res = await pushBundle({
        bundle_id: 'v2.0.0',
        reboot: false,
        tamper: 'signature',
      });
      if (!res.ok && res.http_status === 403) {
        addRejectionStamp({
          id: Date.now(),
          code: 403,
          title: 'Tampered update',
          detail: 'Signature mismatch',
        });
        const nextHint =
          getMinEpoch(state) >= 2
            ? 'now test Old v1 Downgrade to complete Security.'
            : 'install v2 in Step 01 to unlock the downgrade check.';
        recordSecurityCheck(
          'forged',
          `1 of 2 blocked (HTTP 403) — ${nextHint}`,
        );
      } else {
        setOutcome('02_security', {
          kind: 'warn',
          text: res.error ?? res.message ?? 'Unexpected response to tampered bundle.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunDowngrade = async () => {
    setBusy(true);
    try {
      const res = await pushBundle({ bundle_id: 'v1-downgrade', reboot: false });
      if (!res.ok && res.http_status === 409 && String(res.response?.error).startsWith('downgrade_rejected(')) {
        addRejectionStamp({
          id: Date.now(),
          code: 409,
          title: 'Downgrade',
          detail: `Below Epoch ${getMinEpoch(state)} floor`,
        });
        recordSecurityCheck(
          'downgrade',
          '1 of 2 blocked (HTTP 409) — now test Forged Signature to complete Security.',
        );
      } else {
        setOutcome('02_security', {
          kind: 'warn',
          text: res.error ?? res.message ?? 'Unexpected downgrade response.',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunFaultRollback = async (
    scenarioId: '03_hang' | '04_selftest',
    bundleId: string,
    label: string,
  ) => {
    clearRejectionStamps();
    const baselineSlot = getActiveSlot(state);
    const targetSlot = getStandbySlot(state);
    const baselineRollbacks = state.target?.meta.rollback_count ?? 0;

    setBusy(true);
    setActiveRun({
      scenarioId,
      stage: 'flashing',
      baselineSlot,
      baselineRollbacks,
      targetSlot,
      label,
    });
    try {
      const res = await pushBundle({ bundle_id: bundleId, reboot: true, pace: paceDemo() });
      if (!res.ok) {
        setActiveRun(null);
        setOutcome(scenarioId, { kind: 'danger', text: res.error ?? 'Failed to deploy test build.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunPowerCut = async () => {
    clearRejectionStamps();
    const baselineSlot = getActiveSlot(state);
    const targetSlot = getStandbySlot(state);
    const baselineRollbacks = state.target?.meta.rollback_count ?? 0;

    setBusy(true);
    setActiveRun({
      scenarioId: '05_powercut',
      baselineVersion: state.target?.version,
      baselineSeq: state.target?.meta.seq,
      stage: 'flashing',
      baselineSlot,
      baselineRollbacks,
      targetSlot,
      label: 'v3 (cut at 14 MiB)',
    });
    try {
      const res = await pushBundle({
        bundle_id: 'v3.0.0',
        reboot: true,
        cut_power_at_mb: 14,
        pace: paceDemo(),
      });
      if (!res.ok && state.vm.state !== 'power_cut') {
        setActiveRun(null);
        setOutcome('05_powercut', { kind: 'danger', text: res.error ?? 'Power-cut simulation failed.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = async (file: File, reboot: boolean): Promise<string> => {
    setBusy(true);
    try {
      const res = await uploadCustomBundle(file, reboot);
      return res.ok
        ? (res.message ?? `Staged ${file.name} successfully.`)
        : (res.error ?? `Rejected ${file.name} (HTTP ${res.http_status ?? 'err'}).`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="editorial-shell">
      <HeaderBar
        state={state}
        sseConnected={sseConnected()}
        busy={busy()}
        inspectorOpen={inspectorOpen()}
        serialCount={serialLines().length}
        paceDemo={paceDemo()}
        onTogglePace={setPaceDemo}
        onBoot={() => void handleBoot()}
        onReboot={() => void handleReboot()}
        onResetDisk={() => void handleResetDisk()}
        onToggleInspector={() => setInspectorOpen((v) => !v)}
      />

      <main class="editorial-main">
        <SystemDiagram
          state={activeState()}
          rejectionStamps={rejectionStamps()}
          focusOverride={demoFocus()}
        />
        <ScenarioGuide
          state={state}
          selectedId={selectedId()}
          completedIds={completedIds()}
          securityChecks={securityChecks()}
          activeRun={activeRun()}
          outcomes={outcomes()}
          busy={busy()}
          onSelect={setSelectedId}
          onRunSafeUpdate={() => void handleRunSafeUpdate()}
          onRunForgedSig={() => void handleRunForgedSig()}
          onRunDowngrade={() => void handleRunDowngrade()}
          onRunHang={() => {
            const bid = getMinEpoch(state) >= 3 ? 'v3-hang' : 'v2-hang';
            void handleRunFaultRollback('03_hang', bid, 'boot stall');
          }}
          onRunBadCheck={() => {
            const bid = getMinEpoch(state) >= 3 ? 'v3-badcheck' : 'v2-badcheck';
            void handleRunFaultRollback('04_selftest', bid, 'broken self-test build');
          }}
          onRunPowerCut={() => void handleRunPowerCut()}
          onColdBoot={() => void handleBoot()}
        />
      </main>

      <InspectorDrawer
        open={inspectorOpen()}
        state={state}
        serialLines={serialLines()}
        busy={busy()}
        onClose={() => setInspectorOpen(false)}
        onClearSerial={() => setSerialLines([])}
        onUpload={handleUpload}
      />
    </div>
  );
}
