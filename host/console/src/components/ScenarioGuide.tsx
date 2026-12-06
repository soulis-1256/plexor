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
    if (!run || run.scenarioId !== props.selectedId) return null;
    if (run.stage === 'power_cut') {
      return 'Power cut at 6 MiB! Standby slot is incomplete — click "Power Back On" above to test recovery.';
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
        ? 'Broken kernel frozen — waiting for hardware watchdog countdown to reset...'
        : 'App self-test failed — verifier vetoed commit; waiting for watchdog rollback...';
    }
    if (bp.stage === 'verify') {
      return `Slot ${run.targetSlot} booted — running post-boot health checks...`;
    }
    if (props.state.vm.state === 'booting' || bp.wdt_armed) {
      return `Booting Slot ${run.targetSlot} under hardware watchdog protection...`;
    }
    return `Running ${run.label} on live QEMU target...`;
  };

  const idleHint = () => {
    if (props.activeRun && props.activeRun.scenarioId !== props.selectedId) {
      const other = SCENARIOS.find((s) => s.id === props.activeRun?.scenarioId);
      return `Step ${other?.num ?? ''} is currently running on the VM. Wait for it to finish before starting another step.`;
    }
    if (vmPowerCut() && props.selectedId !== '05_powercut') {
      return 'Target power is currently cut. Click Power On in the top bar (or finish Step 05) to continue.';
    }
    if (!vmOnline() && !vmPowerCut()) {
      return 'Waiting for QNX 8.0 target to finish booting...';
    }
    if (props.selectedId === '01_update' && !safeUpdate().available) {
      return 'Both v2.0.0 (A→B) and v3.0.0 (B→A) roundtrip updates are installed. Click Reset Demo to replay from v1.0.0.';
    }
    if (props.selectedId === '02_security' && minEpoch() < 2) {
      return 'Complete Step 01 first to raise the version floor above v1.0.0, or test the forged signature right now.';
    }
    return 'Ready — click the button above to run this test live on QNX 8.0.';
  };

  const completedCount = () =>
    SCENARIOS.reduce((acc, s) => acc + (props.completedIds[s.id] ? 1 : 0), 0);

  return (
    <aside class="guide-column">
      <section class="guide-list-card" aria-label="Guided demo scenarios">
        <div class="guide-list-header">
          <span class="guide-list-title">Guided Walkthrough</span>
          <span class="guide-progress-pill">{completedCount()} / {SCENARIOS.length} verified</span>
        </div>

        <nav class="scenario-list">
          <For each={SCENARIOS}>
            {(sc) => {
              const isSelected = () => props.selectedId === sc.id;
              const isDone = () => Boolean(props.completedIds[sc.id]);
              const isRunning = () => props.activeRun?.scenarioId === sc.id;
              return (
                <button
                  type="button"
                  class={`scenario-item ${isSelected() ? 'is-selected' : ''} ${isDone() ? 'is-done' : ''}`}
                  onClick={() => props.onSelect(sc.id)}
                  aria-current={isSelected() ? 'step' : undefined}
                >
                  <span class={`step-badge ${isDone() ? 'badge-done' : isRunning() ? 'badge-run' : ''}`}>
                    {isRunning() ? (
                      <Loader2 size={13} class="spin" />
                    ) : isDone() ? (
                      <Check size={13} />
                    ) : (
                      sc.num
                    )}
                  </span>
                  <span class="scenario-item-text">
                    <span class="scenario-item-title">{sc.title}</span>
                    <span class="scenario-item-sub">{sc.shortDesc}</span>
                  </span>
                </button>
              );
            }}
          </For>
        </nav>
      </section>

      <section class="guide-detail-card" aria-live="polite">
        <div class="detail-head">
          <span class="detail-kicker">Step {selected().num} of 05</span>
          <h2 class="detail-title">{selected().title}</h2>
        </div>

        <div class="detail-body">
          <div class="detail-block">
            <div class="detail-label">What happens</div>
            <p class="detail-copy">{selected().whatItTests}</p>
          </div>
          <div class="detail-block detail-watch">
            <div class="detail-label">Watch on the right</div>
            <p class="detail-copy">{selected().whatToWatch}</p>
          </div>
        </div>

        <div class="detail-actions">
          {selected().id === '01_update' && (
            <button
              type="button"
              class="action-btn action-primary"
              disabled={!canLaunchOta() || !safeUpdate().available}
              onClick={props.onRunSafeUpdate}
            >
              <Play size={15} />
              <span>
                {safeUpdate().available
                  ? `Install ${safeUpdate().version} to Slot ${safeUpdate().targetSlot}`
                  : 'All Releases Installed'}
              </span>
            </button>
          )}

          {selected().id === '02_security' && (
            <div class="action-pair">
              <button
                type="button"
                class={`action-btn action-primary ${props.securityChecks.forged ? 'is-checked' : ''}`}
                disabled={!canLaunchOta()}
                onClick={props.onRunForgedSig}
              >
                {props.securityChecks.forged ? <CheckCircle2 size={15} /> : <ShieldAlert size={15} />}
                <span>Forged Signature</span>
              </button>
              <button
                type="button"
                class={`action-btn action-secondary ${props.securityChecks.downgrade ? 'is-checked' : ''}`}
                disabled={!canLaunchOta() || minEpoch() < 2}
                onClick={props.onRunDowngrade}
                title={minEpoch() < 2 ? 'Run Step 01 first so version floor rises above v1.0.0' : 'Attempt to install older v1.0.0 release'}
              >
                {props.securityChecks.downgrade ? <CheckCircle2 size={15} /> : <ShieldCheck size={15} />}
                <span>Old v1.0.0 Downgrade</span>
              </button>
            </div>
          )}

          {selected().id === '03_hang' && (
            <button
              type="button"
              class="action-btn action-danger"
              disabled={!canLaunchOta()}
              onClick={props.onRunHang}
            >
              <AlertTriangle size={15} />
              <span>Deploy Hanging Kernel to Slot {standbySlot()}</span>
            </button>
          )}

          {selected().id === '04_selftest' && (
            <button
              type="button"
              class="action-btn action-danger"
              disabled={!canLaunchOta()}
              onClick={props.onRunBadCheck}
            >
              <AlertTriangle size={15} />
              <span>Deploy Broken Self-Test to Slot {standbySlot()}</span>
            </button>
          )}

          {selected().id === '05_powercut' && (
            vmPowerCut() ? (
              <button
                type="button"
                class="action-btn action-recover"
                disabled={props.busy}
                onClick={props.onColdBoot}
              >
                <Power size={15} />
                <span>Power Back On (Cold Boot)</span>
              </button>
            ) : (
              <button
                type="button"
                class="action-btn action-danger"
                disabled={!canLaunchOta()}
                onClick={props.onRunPowerCut}
              >
                <ZapOff size={15} />
                <span>Flash Slot {standbySlot()} &amp; Cut Power Mid-Write</span>
              </button>
            )
          )}
        </div>

        {/* Permanently reserved outcome slot — NEVER unmounted so layout shift is strictly 0px */}
        <div
          class={`outcome-well ${
            isRunningSelected()
              ? props.activeRun?.stage === 'power_cut'
                ? 'well-danger'
                : 'well-running'
              : currentOutcome()?.kind === 'ok'
                ? 'well-ok'
                : currentOutcome()?.kind === 'warn'
                  ? 'well-warn'
                  : currentOutcome()?.kind === 'danger'
                    ? 'well-danger'
                    : 'well-idle'
          }`}
        >
          <div class="outcome-main">
            {isRunningSelected() ? (
              <>
                {props.activeRun?.stage === 'power_cut' ? (
                  <ZapOff size={15} class="outcome-icon" />
                ) : (
                  <Loader2 size={15} class="outcome-icon spin" />
                )}
                <span class="outcome-text">{liveRunMessage()}</span>
              </>
            ) : currentOutcome() ? (
              <>
                {currentOutcome()?.kind === 'ok' ? (
                  <CheckCircle2 size={15} class="outcome-icon" />
                ) : (
                  <AlertTriangle size={15} class="outcome-icon" />
                )}
                <span class="outcome-text">{currentOutcome()?.text ?? ''}</span>
              </>
            ) : (
              <span class="outcome-text">{idleHint()}</span>
            )}
          </div>

          {!isRunningSelected() && props.completedIds[selected().id] && selected().nextId && (
            <button
              type="button"
              class="next-step-btn"
              onClick={() => {
                const next = selected().nextId;
                if (next) props.onSelect(next);
              }}
            >
              <span>Next</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      </section>
    </aside>
  );
}
