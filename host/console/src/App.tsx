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
import { SystemDiagram, type SecurityPulse } from './components/SystemDiagram';
import {
  getActiveSlot,
  getNextSafeUpdateBundle,
  getStandbySlot,
  type ActiveRunState,
  type ScenarioId,
  type ScenarioOutcome,
} from './scenarios';
import type { ConsoleSnapshot, SerialLine } from './types';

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

export function App() {
  const [state, setState] = createStore<ConsoleSnapshot>(structuredClone(INITIAL_STATE));
  const [serialLines, setSerialLines] = createSignal<SerialLine[]>([]);
  const [sseConnected, setSseConnected] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [inspectorOpen, setInspectorOpen] = createSignal(false);

  const [selectedId, setSelectedId] = createSignal<ScenarioId>('01_update');
  const [completedIds, setCompletedIds] = createSignal<Record<ScenarioId, boolean>>({
    ...EMPTY_COMPLETED,
  });
  const [securityChecks, setSecurityChecks] = createSignal({ forged: false, downgrade: false });
  const [securityPulse, setSecurityPulse] = createSignal<SecurityPulse | null>(null);
  const [activeRun, setActiveRun] = createSignal<ActiveRunState | null>(null);
  const [outcomes, setOutcomes] = createSignal<Partial<Record<ScenarioId, ScenarioOutcome>>>({});

  let pulseTimer: number | undefined;
  const clearSecurityPulse = () => {
    if (pulseTimer !== undefined) {
      window.clearTimeout(pulseTimer);
      pulseTimer = undefined;
    }
    setSecurityPulse(null);
  };
  const triggerSecurityPulse = (kind: 'forged' | 'downgrade') => {
    if (pulseTimer !== undefined) {
      window.clearTimeout(pulseTimer);
    }
    setSecurityPulse({ kind, id: Date.now() });
    pulseTimer = window.setTimeout(() => {
      pulseTimer = undefined;
      setSecurityPulse(null);
    }, 5500);
  };

  onCleanup(() => {
    if (pulseTimer !== undefined) {
      window.clearTimeout(pulseTimer);
    }
  });

  const markComplete = (id: ScenarioId, outcome: ScenarioOutcome) => {
    setCompletedIds((prev) => ({ ...prev, [id]: true }));
    setOutcomes((prev) => ({ ...prev, [id]: outcome }));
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

    onCleanup(disconnect);
  });

  createEffect(() => {
    const run = activeRun();
    if (!run) return;

    const vmState = state.vm.state;
    const online = vmState === 'running' && state.vm.agent_reachable && state.target !== null;
    const tgt = state.target;

    if (run.scenarioId === '01_update') {
      if (online && tgt && tgt.running_slot !== run.baselineSlot && tgt.meta.state === 'CONFIRMED') {
        markComplete('01_update', {
          kind: 'ok',
          text: `Switched cleanly to Slot ${tgt.running_slot} (v${tgt.version}). Slot ${run.baselineSlot} remains untouched as fallback.`,
        });
        setActiveRun(null);
      }
      return;
    }

    if (run.scenarioId === '03_hang' || run.scenarioId === '04_selftest') {
      if (online && tgt && tgt.meta.rollback_count > run.baselineRollbacks) {
        const msg =
          run.scenarioId === '03_hang'
            ? `Hardware watchdog reset the frozen kernel and restored Slot ${tgt.running_slot} (v${tgt.version}) automatically.`
            : `Failed app self-test vetoed commit; watchdog restored Slot ${tgt.running_slot} (v${tgt.version}) automatically.`;
        markComplete(run.scenarioId, { kind: 'ok', text: msg });
        setActiveRun(null);
      }
      return;
    }

    if (run.scenarioId === '05_powercut') {
      if (run.stage === 'flashing' && vmState === 'power_cut') {
        setActiveRun({ ...run, stage: 'power_cut' });
      } else if (run.stage === 'recovering' && online && tgt) {
        markComplete('05_powercut', {
          kind: 'ok',
          text: `Cold boot recovered straight into untouched Slot ${tgt.running_slot} (v${tgt.version}) — zero data loss.`,
        });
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
    clearSecurityPulse();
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
    clearSecurityPulse();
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
      const res = await pushBundle({ bundle_id: plan.bundleId, reboot: true });
      if (!res.ok) {
        setActiveRun(null);
        setOutcome('01_update', { kind: 'danger', text: res.error ?? 'Update failed to start.' });
      }
    } finally {
      setBusy(false);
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
        setSecurityChecks((p) => ({ ...p, forged: true }));
        triggerSecurityPulse('forged');
        markComplete('02_security', {
          kind: 'ok',
          text: 'Blocked before disk write — forged Ed25519 signature rejected (HTTP 403).',
        });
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
      if (!res.ok && res.http_status === 409) {
        setSecurityChecks((p) => ({ ...p, downgrade: true }));
        triggerSecurityPulse('downgrade');
        markComplete('02_security', {
          kind: 'ok',
          text: 'Downgrade blocked — v1.0.0 is below the active security version floor (HTTP 409).',
        });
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
    clearSecurityPulse();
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
      const res = await pushBundle({ bundle_id: bundleId, reboot: true });
      if (!res.ok) {
        setActiveRun(null);
        setOutcome(scenarioId, { kind: 'danger', text: res.error ?? 'Failed to deploy test build.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunPowerCut = async () => {
    clearSecurityPulse();
    const baselineSlot = getActiveSlot(state);
    const targetSlot = getStandbySlot(state);
    const baselineRollbacks = state.target?.meta.rollback_count ?? 0;

    setBusy(true);
    setActiveRun({
      scenarioId: '05_powercut',
      stage: 'flashing',
      baselineSlot,
      baselineRollbacks,
      targetSlot,
      label: 'v3.0.0 (cut at 6 MiB)',
    });
    try {
      const res = await pushBundle({
        bundle_id: 'v3.0.0',
        reboot: true,
        cut_power_at_mb: 6,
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
        onBoot={() => void handleBoot()}
        onReboot={() => void handleReboot()}
        onResetDisk={() => void handleResetDisk()}
        onToggleInspector={() => setInspectorOpen((v) => !v)}
      />

      <main class="editorial-main">
        <SystemDiagram state={state} securityPulse={securityPulse()} />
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
          onRunHang={() => void handleRunFaultRollback('03_hang', 'v2-hang', 'hanging kernel')}
          onRunBadCheck={() => void handleRunFaultRollback('04_selftest', 'v2-badcheck', 'broken self-test build')}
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
