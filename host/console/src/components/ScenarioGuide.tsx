import { For } from 'solid-js';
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

  const vmOnline = () =>
    props.state.vm.state === 'running' && props.state.vm.agent_reachable;
  const vmPowerCut = () => props.state.vm.state === 'power_cut';
  const transferActive = () => props.state.transfer.active;
  const canLaunchOta = () =>
    vmOnline() && !props.busy && !transferActive() && props.activeRun === null;

  const safeUpdate = () => getNextSafeUpdateBundle(props.state);
  const minEpoch = () => getMinEpoch(props.state);
  const standbySlot = () => getStandbySlot(props.state);

  const isRunningSelected = () =>
    props.activeRun !== null && props.activeRun.scenarioId === props.selectedId;

  const currentOutcome = () => props.outcomes[props.selectedId] ?? null;

  const liveRunMessage = () => {
    const run = props.activeRun;
    if (!run || run.scenarioId !== props.selectedId) return '';
    if (run.stage === 'power_cut') {
      return 'Power cut at 6 MiB! Standby is incomplete — click "Power Back On" above to prove recovery.';
    }
    if (run.stage === 'recovering') {
      return `Cold-booting QNX 8.0 from untouched Slot ${run.baselineSlot}...`;
    }
    if (props.state.transfer.active) {
      return `Streaming ${run.label} into inactive Slot ${run.targetSlot}...`;
    }
    const bp = props.state.boot_pipeline;
    if (bp.stage === 'rollback' || bp.wdt_reset_seen) {
      return `Hardware watchdog forced a reset — rolling back to Slot ${run.baselineSlot}...`;
    }
    if (bp.stage === 'hang_or_fail') {
      return run.scenarioId === '03_hang'
        ? 'Broken kernel frozen — waiting for hardware watchdog reset...'
        : 'App self-test failed — verifier vetoed commit; awaiting rollback...';
    }
    if (bp.stage === 'verify') {
      return `Slot ${run.targetSlot} booted — running post-boot health checks...`;
    }
    if (props.state.vm.state === 'booting' || bp.wdt_armed) {
      return `Booting Slot ${run.targetSlot} under hardware watchdog timer...`;
    }
    return `Running ${run.label} on live QEMU target...`;
  };

  const idleHint = () => {
    if (props.activeRun && props.activeRun.scenarioId !== props.selectedId) {
      const other = SCENARIOS.find((s) => s.id === props.activeRun?.scenarioId);
      return `Step ${other?.num ?? ''} is running on the VM — wait for it to finish.`;
    }
    if (vmPowerCut() && props.selectedId !== '05_powercut') {
      return 'VM power is currently cut. Click Power On in the top bar or finish Step 05.';
    }
    if (!vmOnline() && !vmPowerCut()) {
      return 'Waiting for live QNX 8.0 virtual machine to come online...';
    }
    if (props.selectedId === '01_update' && !safeUpdate().available) {
      return 'Both v2.0.0 (A→B) and v3.0.0 (B→A) roundtrip updates completed. Click Reset to replay from v1.0.0.';
    }
    if (props.selectedId === '02_security' && minEpoch() < 2) {
      return 'Complete Step 01 first to raise the version floor above v1.0.0, or test Forged Signature now.';
    }
    return 'Ready — click above to execute this test live on QNX 8.0.';
  };

  const completedCount = () =>
    SCENARIOS.reduce((acc, s) => acc + (props.completedIds[s.id] ? 1 : 0), 0);

  const proofTone = () => {
    if (isRunningSelected()) {
      return props.activeRun?.stage === 'power_cut' ? 'proof-danger' : 'proof-running';
    }
    const oc = currentOutcome();
    if (oc?.kind === 'ok') return 'proof-ok';
    if (oc?.kind === 'warn') return 'proof-warn';
    if (oc?.kind === 'danger') return 'proof-danger';
    return 'proof-idle';
  };

  return (
    <section class="control-deck" aria-label="Guided interactive tests">
      {/* Left 50% — aligns with Slot A vertical seam */}
      <div class="deck-brief-col">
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
                  <span class={`tab-dot ${isRun() ? 'dot-run' : isDone() ? 'dot-done' : ''}`}>
                    {isRun() ? <Loader2 size={10} class="spin" /> : isDone() ? <Check size={10} /> : null}
                  </span>
                  <span class="tab-num">{sc.num}</span>
                  <span class="tab-name">{sc.tabLabel}</span>
                </button>
              );
            }}
          </For>
        </nav>

        <div class="brief-body">
          <div class="brief-top-row">
            <span class="brief-kicker">STEP {selected().num} OF 05</span>
            <span class="brief-progress">{completedCount()} / 5 VERIFIED</span>
          </div>
          <h2 class="brief-title">{selected().title}</h2>
          <p class="brief-desc">{selected().whatItTests}</p>
        </div>
      </div>

      {/* Right 50% — aligns with Slot B vertical seam */}
      <div class="deck-action-col">
        <div class="watch-cue">
          <span class="watch-tag">WATCH ABOVE</span>
          <span class="watch-text">{selected().whatToWatch}</span>
        </div>

        <div class="cta-slot">
          {selected().id === '01_update' && (
            <button
              type="button"
              class="cta-btn cta-ink"
              disabled={!canLaunchOta() || !safeUpdate().available}
              onClick={props.onRunSafeUpdate}
            >
              <Play size={14} />
              <span>
                {safeUpdate().available
                  ? `Install ${safeUpdate().version} to Slot ${safeUpdate().targetSlot}`
                  : 'All Releases Installed (Click Reset to Replay)'}
              </span>
            </button>
          )}

          {selected().id === '02_security' && (
            <div class="cta-pair">
              <button
                type="button"
                class={`cta-btn cta-ink ${props.securityChecks.forged ? 'is-verified' : ''}`}
                disabled={!canLaunchOta()}
                onClick={props.onRunForgedSig}
              >
                {props.securityChecks.forged ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
                <span>Forged Signature</span>
              </button>
              <button
                type="button"
                class={`cta-btn cta-outline ${props.securityChecks.downgrade ? 'is-verified' : ''}`}
                disabled={!canLaunchOta() || minEpoch() < 2}
                onClick={props.onRunDowngrade}
                title={
                  minEpoch() < 2
                    ? 'Complete Step 01 first to advance the version floor above v1.0.0'
                    : 'Attempt to downgrade to older v1.0.0 release'
                }
              >
                {props.securityChecks.downgrade ? <CheckCircle2 size={14} /> : <ShieldCheck size={14} />}
                <span>Old v1.0.0 Downgrade</span>
              </button>
            </div>
          )}

          {selected().id === '03_hang' && (
            <button
              type="button"
              class="cta-btn cta-danger"
              disabled={!canLaunchOta()}
              onClick={props.onRunHang}
            >
              <AlertTriangle size={14} />
              <span>Deploy Hanging Kernel to Slot {standbySlot()}</span>
            </button>
          )}

          {selected().id === '04_selftest' && (
            <button
              type="button"
              class="cta-btn cta-danger"
              disabled={!canLaunchOta()}
              onClick={props.onRunBadCheck}
            >
              <AlertTriangle size={14} />
              <span>Deploy Broken Self-Test to Slot {standbySlot()}</span>
            </button>
          )}

          {selected().id === '05_powercut' &&
            (vmPowerCut() ? (
              <button
                type="button"
                class="cta-btn cta-recover"
                disabled={props.busy}
                onClick={props.onColdBoot}
              >
                <Power size={14} />
                <span>Power Back On — Cold Boot Recovery</span>
              </button>
            ) : (
              <button
                type="button"
                class="cta-btn cta-danger"
                disabled={!canLaunchOta()}
                onClick={props.onRunPowerCut}
              >
                <ZapOff size={14} />
                <span>Flash Slot {standbySlot()} &amp; Pull Plug at 6 MiB</span>
              </button>
            ))}
        </div>

        {/* Fixed 54px proof bar — ALWAYS present, strictly 0px layout shift */}
        <div class={`proof-bar ${proofTone()}`} aria-live="polite">
          <div class="proof-main">
            {isRunningSelected() ? (
              <>
                {props.activeRun?.stage === 'power_cut' ? (
                  <ZapOff size={14} class="proof-icon" />
                ) : (
                  <Loader2 size={14} class="proof-icon spin" />
                )}
                <span class="proof-text">{liveRunMessage()}</span>
              </>
            ) : currentOutcome() ? (
              <>
                {currentOutcome()?.kind === 'ok' ? (
                  <CheckCircle2 size={14} class="proof-icon" />
                ) : (
                  <AlertTriangle size={14} class="proof-icon" />
                )}
                <span class="proof-text">{currentOutcome()?.text ?? ''}</span>
              </>
            ) : (
              <span class="proof-text">{idleHint()}</span>
            )}
          </div>

          {!isRunningSelected() && props.completedIds[selected().id] && selected().nextId && (
            <button
              type="button"
              class="next-btn"
              onClick={() => {
                const next = selected().nextId;
                if (next) props.onSelect(next);
              }}
            >
              <span>Next Step</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
