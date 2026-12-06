import { createSignal, onCleanup, onMount } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import {
  connectEventStream,
  fetchState,
  otaReboot,
  pushBundle,
  uploadCustomBundle,
  vmBoot,
  vmPowerCut,
  vmResetDisk,
} from './api';
import { DeployPanel } from './components/DeployPanel';
import { DiskWorkbench } from './components/DiskWorkbench';
import { MetaInspector } from './components/MetaInspector';
import { SerialConsole } from './components/SerialConsole';
import { TopBar } from './components/TopBar';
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

export function App() {
  const [state, setState] = createStore<ConsoleSnapshot>(structuredClone(INITIAL_STATE));
  const [serialLines, setSerialLines] = createSignal<SerialLine[]>([]);
  const [sseConnected, setSseConnected] = createSignal(false);
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [feedback, setFeedback] = createSignal<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);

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

  const handleBoot = async () => {
    setBusyAction('boot');
    setFeedback(null);
    try {
      const res = await vmBoot();
      if (!res.ok) setFeedback({ kind: 'danger', text: res.error ?? 'Boot failed' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReboot = async () => {
    setBusyAction('reboot');
    setFeedback(null);
    try {
      const res = await otaReboot();
      if (!res.ok) setFeedback({ kind: 'danger', text: res.error ?? 'Reboot failed' });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePowerCut = async () => {
    setBusyAction('power-cut');
    try {
      const res = await vmPowerCut();
      setFeedback({
        kind: res.ok ? 'danger' : 'warn',
        text: res.message ?? res.error ?? 'Power cut executed',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetDisk = async () => {
    setBusyAction('reset');
    setFeedback(null);
    try {
      const res = await vmResetDisk();
      if (res.ok) {
        setFeedback({ kind: 'ok', text: 'Restored clean v1.0.0 baseline GPT disk and cold-booted Slot A.' });
      } else {
        setFeedback({ kind: 'danger', text: res.error ?? 'Disk reset failed' });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async (opts: {
    bundle_id: string;
    reboot: boolean;
    tamper?: 'none' | 'signature' | 'payload';
    cut_power_at_mb?: number | null;
  }) => {
    setBusyAction('push');
    setFeedback(null);
    try {
      const res = await pushBundle(opts);
      if (res.ok) {
        setFeedback({
          kind: opts.cut_power_at_mb ? 'danger' : 'ok',
          text: res.message ?? 'OTA staged.',
        });
      } else {
        setFeedback({
          kind: res.http_status && res.http_status >= 400 && res.http_status < 500 ? 'warn' : 'danger',
          text: res.error ?? 'OTA rejected.',
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpload = async (file: File, reboot: boolean) => {
    setBusyAction('upload');
    setFeedback(null);
    try {
      const res = await uploadCustomBundle(file, reboot);
      setFeedback({
        kind: res.ok ? 'ok' : 'warn',
        text: res.message ?? res.error ?? `Upload ${file.name}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div class="shell">
      <TopBar
        state={state}
        sseConnected={sseConnected()}
        busyAction={busyAction()}
        onBoot={handleBoot}
        onReboot={handleReboot}
        onPowerCut={handlePowerCut}
        onResetDisk={handleResetDisk}
      />

      <main class="deck">
        <div class="deck-left">
          <DiskWorkbench state={state} />
          <DeployPanel
            state={state}
            busyAction={busyAction()}
            feedback={feedback()}
            onPush={handlePush}
            onUpload={handleUpload}
            onDismissFeedback={() => setFeedback(null)}
          />
          <MetaInspector state={state} />
        </div>

        <SerialConsole
          lines={serialLines()}
          events={state.events}
          onClearSerial={() => setSerialLines([])}
        />
      </main>
    </div>
  );
}
