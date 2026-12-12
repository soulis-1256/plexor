import { For, Show } from 'solid-js';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  Play,
  Power,
  ShieldAlert,
  ShieldCheck,
  ZapOff,
} from 'lucide-solid';
import {
  SCENARIOS,
  deriveConsolePhase,
  getMinEpoch,
  getNextSafeUpdateBundle,
  getStandbySlot,
  type ActiveRunState,
  type ScenarioId,
  type ScenarioOutcome,
  type ScenarioSpec,
} from '../scenarios';
import type { ConsoleSnapshot } from '../types';

interface ScenarioGuideProps {
  state: ConsoleSnapshot;
  selectedId: ScenarioId;
  completedIds: Record<ScenarioId, boolean>;
  securityChecks: { forged: boolean; downgrade: boolean };
  activeRun: ActiveRunState | null;
  outcomes: Partial<Record<ScenarioId, ScenarioOutcome>>;
  busy: boolean;
  onSelect: (id: ScenarioId) => void;
  onRunSafeUpdate: () => void;
  onRunForgedSig: () => void;
  onRunDowngrade: () => void;
  onRunHang: () => void;
  onRunBadCheck: () => void;
  onRunPowerCut: () => void;
  onColdBoot: () => void;
}

export function ScenarioGuide(props: ScenarioGuideProps) {
  const selected = (): ScenarioSpec =>
    SCENARIOS.find((s) => s.id === props.selectedId) ?? SCENARIOS[0];

  const phase = () => deriveConsolePhase(props.state);
  const vmOnline = () => phase().kind === 'online';
  const vmPowerCut = () => phase().kind === 'power_cut';
  const canLaunchOta = () =>
    vmOnline() && props.state.target?.meta.state === 'CONFIRMED' && !props.busy && props.activeRun === null;

  const safeUpdate = () => getNextSafeUpdateBundle(props.state);
  const minEpoch = () => getMinEpoch(props.state);
  const standbySlot = () => getStandbySlot(props.state);

  const isRunningSelected = () =>
    props.activeRun !== null && props.activeRun.scenarioId === props.selectedId;

  const currentOutcome = () => props.outcomes[props.selectedId] ?? null;

  const completedCount = () =>
    SCENARIOS.reduce((acc, s) => acc + (props.completedIds[s.id] ? 1 : 0), 0);

  const liveButtonLabel = (): string => {
    const run = props.activeRun;
    if (!run) return 'Running…';
    const p = phase();
    if (run.stage === 'recovering') return `Cold booting Slot ${run.baselineSlot}…`;
    if (p.kind === 'writing') return `Writing Slot ${run.targetSlot}…`;
    if (p.kind === 'rollback') return `Rolling back to Slot ${run.baselineSlot}…`;
    if (p.kind === 'boot_fault') return 'Awaiting watchdog…';
    if (p.kind === 'trial_boot') {
      return props.state.boot_pipeline.stage === 'verify'
        ? 'Running self-test…'
        : `Trial booting Slot ${run.targetSlot}…`;
    }
    return 'Verifying header…';
  };

  const inlineCue = (): {
    tone: 'idle' | 'running' | 'ok' | 'warn' | 'danger';
    icon: 'none' | 'spin' | 'power' | 'ok' | 'warn';
    text: string;
  } => {
    const run = props.activeRun;
    if (run && run.scenarioId === props.selectedId) {
      const p = phase();
      if (run.stage === 'power_cut' || p.kind === 'power_cut') {
        return {
          tone: 'danger',
          icon: 'power',
          text: 'Power cut mid-write — click "Power Back On" to prove cold-boot recovery.',
        };
      }
      if (run.stage === 'recovering') {
        return { tone: 'running', icon: 'spin', text: `Cold-booting QNX from untouched Slot ${run.baselineSlot}…` };
      }
      if (p.kind === 'writing') {
        return { tone: 'running', icon: 'spin', text: `Streaming ${run.label} strictly into spare Slot ${run.targetSlot}…` };
      }
      if (p.kind === 'rollback') {
        return { tone: 'running', icon: 'spin', text: `Watchdog forced reset — rolling back to Slot ${run.baselineSlot}…` };
      }
      if (p.kind === 'boot_fault') {
        return {
          tone: 'danger',
          icon: 'spin',
          text:
            run.scenarioId === '03_hang'
              ? 'Boot stalled — awaiting i6300esb hardware watchdog reset…'
              : 'Self-test failed — commit vetoed; awaiting watchdog reset…',
        };
      }
      if (p.kind === 'trial_boot') {
        return {
          tone: 'running',
          icon: 'spin',
          text:
            props.state.boot_pipeline.stage === 'verify'
              ? `Slot ${run.targetSlot} booted — running one-shot health verification…`
              : `Booting Slot ${run.targetSlot} under hardware watchdog…`,
        };
      }
      return { tone: 'running', icon: 'spin', text: 'Verifying Ed25519 signature and epoch floor on target…' };
    }

    const oc = currentOutcome();
    if (oc) {
      return {
        tone: oc.kind,
        icon: oc.kind === 'ok' ? 'ok' : 'warn',
        text: oc.text,
      };
    }

    return { tone: 'idle', icon: 'none', text: selected().whatToWatch };
  };

  const commonDisabledReason = (): string | undefined => {
    if (props.activeRun) {
      if (props.activeRun.scenarioId === props.selectedId) {
        return undefined;
      }
      const other = SCENARIOS.find((s) => s.id === props.activeRun?.scenarioId);
      return `Step ${other?.num ?? ''} is running on the VM — wait for it to finish.`;
    }
    if (vmPowerCut() && props.selectedId !== '05_powercut') {
      return 'VM power is cut — click Power On in the top bar or recover in Step 05.';
    }
    if (!vmOnline() && !vmPowerCut()) {
      return 'Waiting for live QNX virtual machine to come online.';
    }
    if (props.busy) {
      return 'Action in progress — wait a moment.';
    }
    return undefined;
  };

  const safeUpdateTooltip = (): string | undefined => {
    if (!safeUpdate().available && !isRunningSelected()) {
      return 'Both v2.0.0 (A→B) and v3.0.0 (B→A) installed. Click Reset in the top bar to replay from v1.0.0.';
    }
    return commonDisabledReason();
  };

  const downgradeTooltip = (): string | undefined => {
    const base = commonDisabledReason();
    if (base) return base;
    if (minEpoch() < 2) {
      return 'Complete Step 01 first to raise the security version floor above v1.0.0.';
    }
    return undefined;
  };

  const nextSpec = (): ScenarioSpec | null => {
    const nextId = selected().nextId;
    if (!nextId) return null;
    return SCENARIOS.find((s) => s.id === nextId) ?? null;
  };

  return (
    <section class="control-deck" aria-label="Guided interactive tests">
      {/* Row 1: Unified step tabs + verification progress */}
      <div class="deck-top-row">
        <nav class="step-tabs" aria-label="Walkthrough steps">
          <For each={SCENARIOS}>
            {(sc) => {
              const isSel = () => props.selectedId === sc.id;
              const isDone = () => Boolean(props.completedIds[sc.id]);
              const isRun = () => props.activeRun?.scenarioId === sc.id;
              return (
                <button
                  type="button"
                  class={`step-tab ${isSel() ? 'is-selected' : ''} ${isDone() ? 'is-done' : ''}`}
                  onClick={() => props.onSelect(sc.id)}
                  aria-current={isSel() ? 'step' : undefined}
                >
                  <Show when={isRun() || isDone()}>
                    <span class={`tab-dot ${isRun() ? 'dot-run' : 'dot-done'}`}>
                      {isRun() ? <Loader2 size={10} class="spin" /> : <Check size={10} />}
                    </span>
                  </Show>
                  <span class="tab-num">{sc.num}</span>
                  <span class="tab-name">{sc.tabLabel}</span>
                </button>
              );
            }}
          </For>
        </nav>

        <span class="deck-progress mono">
          {completedCount()} / 5 verified
        </span>
      </div>

      {/* Row 2: Unified narrative + inline cue/verdict (left) & compact semantic actions (right) */}
      <div class="deck-main-row">
        <div class="deck-copy">
          <h2 class="brief-title">{selected().title}</h2>
          <p class="brief-desc">{selected().whatItTests}</p>
          <p class={`deck-cue cue-${inlineCue().tone}`} aria-live="polite">
            {inlineCue().icon === 'spin' ? (
              <Loader2 size={13} class="cue-icon spin" />
            ) : inlineCue().icon === 'power' ? (
              <ZapOff size={13} class="cue-icon" />
            ) : inlineCue().icon === 'ok' ? (
              <CheckCircle2 size={13} class="cue-icon" />
            ) : inlineCue().icon === 'warn' ? (
              <AlertTriangle size={13} class="cue-icon" />
            ) : (
              <span class="watch-tag">Watch:</span>
            )}
            <span class="cue-text">{inlineCue().text}</span>
          </p>
        </div>

        <div class="deck-actions">
          {selected().id === '01_update' && (
            <span class="cta-tip-wrap" data-tooltip={safeUpdateTooltip()}>
              <button
                type="button"
                class={`cta-btn cta-ok ${isRunningSelected() ? 'is-running' : ''}`}
                disabled={!canLaunchOta() || !safeUpdate().available}
                onClick={props.onRunSafeUpdate}
              >
                {isRunningSelected() ? <Loader2 size={14} class="spin" /> : <Play size={14} />}
                <span>
                  {isRunningSelected()
                    ? liveButtonLabel()
                    : safeUpdate().available
                      ? `Install ${safeUpdate().version} → Slot ${safeUpdate().targetSlot}`
                      : 'All Releases Installed'}
                </span>
              </button>
            </span>
          )}

          {selected().id === '02_security' && (
            <>
              <span class="cta-tip-wrap" data-tooltip={commonDisabledReason()}>
                <button
                  type="button"
                  class={`cta-btn cta-warn ${props.securityChecks.forged ? 'is-verified' : ''}`}
                  disabled={!canLaunchOta()}
                  onClick={props.onRunForgedSig}
                >
                  {props.securityChecks.forged ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
                  <span>Forged Signature</span>
                </button>
              </span>
              <span class="cta-tip-wrap" data-tooltip={downgradeTooltip()}>
                <button
                  type="button"
                  class={`cta-btn cta-tonal ${props.securityChecks.downgrade ? 'is-verified' : ''}`}
                  disabled={!canLaunchOta() || minEpoch() < 2}
                  onClick={props.onRunDowngrade}
                >
                  {props.securityChecks.downgrade ? <CheckCircle2 size={14} /> : <ShieldCheck size={14} />}
                  <span>Old v1.0.0 Downgrade</span>
                </button>
              </span>
            </>
          )}

          {selected().id === '03_hang' && (
            <span class="cta-tip-wrap" data-tooltip={commonDisabledReason()}>
              <button
                type="button"
                class={`cta-btn cta-danger ${isRunningSelected() ? 'is-running' : ''}`}
                disabled={!canLaunchOta()}
                onClick={props.onRunHang}
              >
                {isRunningSelected() ? <Loader2 size={14} class="spin" /> : <AlertTriangle size={14} />}
                <span>
                  {isRunningSelected()
                    ? liveButtonLabel()
                    : `Deploy Stalled Boot → Slot ${standbySlot()}`}
                </span>
              </button>
            </span>
          )}

          {selected().id === '04_selftest' && (
            <span class="cta-tip-wrap" data-tooltip={commonDisabledReason()}>
              <button
                type="button"
                class={`cta-btn cta-danger ${isRunningSelected() ? 'is-running' : ''}`}
                disabled={!canLaunchOta()}
                onClick={props.onRunBadCheck}
              >
                {isRunningSelected() ? <Loader2 size={14} class="spin" /> : <AlertTriangle size={14} />}
                <span>
                  {isRunningSelected()
                    ? liveButtonLabel()
                    : `Deploy Broken Self-Test → Slot ${standbySlot()}`}
                </span>
              </button>
            </span>
          )}

          {selected().id === '05_powercut' &&
            (vmPowerCut() ? (
              <span class="cta-tip-wrap" data-tooltip={props.busy ? 'Booting QNX target…' : undefined}>
                <button
                  type="button"
                  class="cta-btn cta-ok"
                  disabled={props.busy}
                  onClick={props.onColdBoot}
                >
                  <Power size={14} />
                  <span>Power Back On</span>
                </button>
              </span>
            ) : (
              <span class="cta-tip-wrap" data-tooltip={commonDisabledReason()}>
                <button
                  type="button"
                  class={`cta-btn cta-danger ${isRunningSelected() ? 'is-running' : ''}`}
                  disabled={!canLaunchOta()}
                  onClick={props.onRunPowerCut}
                >
                  {isRunningSelected() ? <Loader2 size={14} class="spin" /> : <ZapOff size={14} />}
                  <span>
                    {isRunningSelected()
                      ? liveButtonLabel()
                      : `Flash Slot ${standbySlot()} & Pull Plug`}
                  </span>
                </button>
              </span>
            ))}

          <Show when={!isRunningSelected() && props.completedIds[selected().id] && nextSpec()}>
            {(next) => (
              <button
                type="button"
                class="cta-btn cta-next"
                onClick={() => props.onSelect(next().id)}
              >
                <span>Next: {next().tabLabel}</span>
                <ArrowRight size={14} />
              </button>
            )}
          </Show>
        </div>
      </div>
    </section>
  );
}
