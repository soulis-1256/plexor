import { For, Show } from 'solid-js';
import {
  AlertTriangle,
  ArrowLeft,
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
  type ActiveRunState,
  type ScenarioId,
  type ScenarioOutcome,
  type ScenarioSpec,
} from '../scenarios';
import type { ConsoleSnapshot } from '../types';
import { Tooltip } from './Tooltip';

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

  const isRunningSelected = () =>
    props.activeRun !== null && props.activeRun.scenarioId === props.selectedId;

  const currentOutcome = () => props.outcomes[props.selectedId] ?? null;

  const inlineCue = (): {
    tone: 'ok' | 'warn' | 'danger';
    icon: 'power' | 'ok' | 'warn';
    text: string;
  } | null => {
    const run = props.activeRun;
    if (run && run.scenarioId === props.selectedId) {
      if (run.stage === 'power_cut' || phase().kind === 'power_cut') {
        return {
          tone: 'danger',
          icon: 'power',
          text: 'Power cut mid-write — click Power Back On to boot from the intact slot.',
        };
      }
      return null;
    }

    const oc = currentOutcome();
    if (oc) {
      return {
        tone: oc.kind,
        icon: oc.kind === 'ok' ? 'ok' : 'warn',
        text: oc.text,
      };
    }

    return null;
  };

  const commonDisabledReason = (): string | undefined => {
    if (props.activeRun) {
      if (props.activeRun.scenarioId === props.selectedId) {
        return undefined;
      }
      const other = SCENARIOS.find((s) => s.id === props.activeRun?.scenarioId);
      return `Wait for Step ${other?.num ?? ''} to finish.`;
    }
    if (vmPowerCut() && props.selectedId !== '05_powercut') {
      return 'Power is off — click Power On or finish Step 05.';
    }
    if (!vmOnline() && !vmPowerCut()) {
      return 'Wait for QNX to finish booting.';
    }
    return undefined;
  };

  const safeUpdateTooltip = (): string | undefined => {
    if (!safeUpdate().available && !isRunningSelected()) {
      return 'v2 and v3 are already installed. Click Reset to start again from v1.';
    }
    return commonDisabledReason();
  };

  const downgradeTooltip = (): string | undefined => {
    const base = commonDisabledReason();
    if (base) return base;
    if (minEpoch() < 2) {
      return 'Run Step 01 first so the version floor moves past v1.';
    }
    return undefined;
  };

  const selectedIndex = () => SCENARIOS.findIndex((s) => s.id === props.selectedId);

  const prevSpec = (): ScenarioSpec | null => {
    const idx = selectedIndex();
    return idx > 0 ? SCENARIOS[idx - 1] : null;
  };

  const nextSpec = (): ScenarioSpec | null => {
    const idx = selectedIndex();
    return idx >= 0 && idx < SCENARIOS.length - 1 ? SCENARIOS[idx + 1] : null;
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
                      {isRun() ? <Loader2 size={11} strokeWidth={2.5} class="spin" /> : <Check size={12} strokeWidth={3} />}
                    </span>
                  </Show>
                  <span class="tab-num">{sc.num}</span>
                  <span class="tab-name">{sc.tabLabel}</span>
                </button>
              );
            }}
          </For>
        </nav>

        <div class="deck-nav" aria-label="Step navigation">
          <button
            type="button"
            class="deck-nav-btn"
            disabled={!prevSpec()}
            onClick={() => {
              const p = prevSpec();
              if (p) props.onSelect(p.id);
            }}
          >
            <ArrowLeft size={14} />
            <span>Back</span>
          </button>
          <button
            type="button"
            class={`deck-nav-btn ${nextSpec() && Boolean(props.completedIds[selected().id]) ? 'is-ready' : ''}`}
            disabled={!nextSpec()}
            onClick={() => {
              const n = nextSpec();
              if (n) props.onSelect(n.id);
            }}
          >
            <span>Next</span>
            <ArrowRight size={14} />
          </button>
        </div>
      </div>

      {/* Row 2: Narrative + live status/verdict (left) & actions (right) */}
      <div class="deck-main-row">
        <div class="deck-copy">
          <h2 class="brief-title">{selected().title}</h2>
          <p class="brief-desc">{selected().whatItTests}</p>
          <p class={`deck-cue ${inlineCue() ? `cue-${inlineCue()!.tone}` : 'cue-empty'}`} aria-live="polite">
            <Show when={inlineCue()}>
              {(cue) => (
                <>
                  {cue().icon === 'power' ? (
                    <ZapOff size={14} class="cue-icon" />
                  ) : cue().icon === 'ok' ? (
                    <CheckCircle2 size={14} class="cue-icon" />
                  ) : (
                    <AlertTriangle size={14} class="cue-icon" />
                  )}
                  <span class="cue-text">{cue().text}</span>
                </>
              )}
            </Show>
          </p>
        </div>

        <div class="deck-actions">
          {selected().id === '01_update' && (
            <Tooltip placement="top" align="end" text={safeUpdateTooltip()}>
              <button
                type="button"
                class="cta-btn cta-ok"
                disabled={!canLaunchOta() || !safeUpdate().available}
                onClick={props.onRunSafeUpdate}
              >
                <Play size={14} />
                <span>
                  {isRunningSelected()
                    ? `Push ${props.activeRun?.label ?? safeUpdate().version}`
                    : safeUpdate().available
                      ? `Push ${safeUpdate().version}`
                      : 'All Releases Installed'}
                </span>
              </button>
            </Tooltip>
          )}

          {selected().id === '02_security' && (
            <>
              <Tooltip placement="top" align="end" text={commonDisabledReason()}>
                <button
                  type="button"
                  class={`cta-btn cta-warn ${props.securityChecks.forged ? 'is-verified' : ''}`}
                  disabled={!canLaunchOta()}
                  onClick={props.onRunForgedSig}
                >
                  {props.securityChecks.forged ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
                  <span>Push Tampered Update</span>
                </button>
              </Tooltip>
              <Tooltip placement="top" align="end" text={downgradeTooltip()}>
                <button
                  type="button"
                  class={`cta-btn cta-tonal ${props.securityChecks.downgrade ? 'is-verified' : ''}`}
                  disabled={!canLaunchOta() || minEpoch() < 2}
                  onClick={props.onRunDowngrade}
                >
                  {props.securityChecks.downgrade ? <CheckCircle2 size={14} /> : <ShieldCheck size={14} />}
                  <span>Push Older v1</span>
                </button>
              </Tooltip>
            </>
          )}

          {selected().id === '03_hang' && (
            <Tooltip placement="top" align="end" text={commonDisabledReason()}>
              <button
                type="button"
                class="cta-btn cta-danger"
                disabled={!canLaunchOta()}
                onClick={props.onRunHang}
              >
                <AlertTriangle size={14} />
                <span>Push Stalled Boot</span>
              </button>
            </Tooltip>
          )}

          {selected().id === '04_selftest' && (
            <Tooltip placement="top" align="end" text={commonDisabledReason()}>
              <button
                type="button"
                class="cta-btn cta-danger"
                disabled={!canLaunchOta()}
                onClick={props.onRunBadCheck}
              >
                <AlertTriangle size={14} />
                <span>Push Failing Self-Test</span>
              </button>
            </Tooltip>
          )}

          {selected().id === '05_powercut' &&
            (vmPowerCut() ? (
              <button
                type="button"
                class="cta-btn cta-ok"
                disabled={props.busy}
                onClick={props.onColdBoot}
              >
                <Power size={15} />
                <span>Power Back On</span>
              </button>
            ) : (
              <Tooltip placement="top" align="end" text={commonDisabledReason()}>
                <button
                  type="button"
                  class="cta-btn cta-danger"
                  disabled={!canLaunchOta()}
                  onClick={props.onRunPowerCut}
                >
                  <ZapOff size={15} />
                  <span>Push &amp; Cut Power</span>
                </button>
              </Tooltip>
            ))}
        </div>
      </div>
    </section>
  );
}
