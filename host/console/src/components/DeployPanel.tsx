import { For, Show, createSignal } from 'solid-js';
import { ArrowRight, Upload, Zap } from 'lucide-solid';
import { formatBytes } from '../api';
import type { BundleDescriptor, ConsoleSnapshot } from '../types';

interface DeployPanelProps {
  state: ConsoleSnapshot;
  busyAction: string | null;
  feedback: { kind: 'ok' | 'warn' | 'danger'; text: string } | null;
  onPush: (opts: {
    bundle_id: string;
    reboot: boolean;
    tamper?: 'none' | 'signature' | 'payload';
    cut_power_at_mb?: number | null;
  }) => void;
  onUpload: (file: File, reboot: boolean) => void;
  onDismissFeedback: () => void;
}

type ModeId = 'releases' | 'faults' | 'upload';

export function DeployPanel(props: DeployPanelProps) {
  const [mode, setMode] = createSignal<ModeId>('releases');
  const [autoReboot, setAutoReboot] = createSignal(true);
  const [selectedFile, setSelectedFile] = createSignal<File | null>(null);

  const canDeploy = () =>
    props.state.vm.state === 'running' &&
    props.state.vm.agent_reachable &&
    !props.state.transfer.active &&
    props.busyAction === null;

  const targetSlot = () => {
    const r = props.state.target?.running_slot;
    return r === 'A' ? 'B' : r === 'B' ? 'A' : 'B';
  };

  const releaseBundles = () => props.state.bundles.filter((b) => b.category === 'release');
  const hangBundle = () => props.state.bundles.find((b) => b.id === 'v2-hang');
  const badCheckBundle = () => props.state.bundles.find((b) => b.id === 'v2-badcheck');
  const v3Bundle = () => props.state.bundles.find((b) => b.id === 'v3.0.0');

  return (
    <section class="module">
      <div class="module-bar">
        <span class="module-idx">
          <span class="module-num">02 /</span> OTA DEPLOYMENT &amp; FAULT SWITCHBOARD
        </span>
        <span class="module-meta">
          NEXT TARGET: <strong>SLOT {targetSlot()}</strong> · Ed25519 + SHA-256 · HTTP :8080
        </span>
      </div>

      <div class="mode-bar">
        <div class="mode-tabs">
          <button
            class={mode() === 'releases' ? 'mode-tab active' : 'mode-tab'}
            onClick={() => setMode('releases')}
          >
            Releases
          </button>
          <button
            class={mode() === 'faults' ? 'mode-tab active' : 'mode-tab'}
            onClick={() => setMode('faults')}
          >
            Fault Injection
          </button>
          <button
            class={mode() === 'upload' ? 'mode-tab active' : 'mode-tab'}
            onClick={() => setMode('upload')}
          >
            Upload .QGB
          </button>
        </div>

        <div class="mode-right">
          <label class="toggle-label">
            <input
              type="checkbox"
              checked={autoReboot()}
              onChange={(e) => setAutoReboot(e.currentTarget.checked)}
            />
            AUTO-REBOOT
          </label>
        </div>
      </div>

      <Show when={props.feedback}>
        {(fb) => (
          <div class={`feedback-strip feedback-${fb().kind}`}>
            <span>{fb().text}</span>
            <button class="sw" onClick={() => props.onDismissFeedback()}>
              OK
            </button>
          </div>
        )}
      </Show>

      <Show when={mode() === 'releases'}>
        <div class="release-table">
          <For each={releaseBundles()}>
            {(b: BundleDescriptor) => {
              const minEpoch = () => props.state.target?.meta.min_epoch ?? props.state.disk_meta?.min_epoch ?? 1;
              const isDowngrade = () => b.epoch < minEpoch();
              return (
                <div class="release-row">
                  <div class="release-main">
                    <div class="release-top">
                      <span class="release-ver">v{b.version}</span>
                      <span class="release-name">{b.label}</span>
                      <span class={isDowngrade() ? 'spec-tag spec-tag-orange' : 'spec-tag'}>
                        EPOCH {b.epoch}
                        {isDowngrade() ? ' · BLOCKED < FLOOR' : ''}
                      </span>
                    </div>
                    <div class="release-specs">
                      {formatBytes(b.total_size)} (IFS {formatBytes(b.ifs_size)} + ROOT {formatBytes(b.root_size)}) · WDT {b.wdt_sec}s · SHA {b.ifs_sha256.slice(0, 12)}
                    </div>
                  </div>

                  <button
                    class={isDowngrade() ? 'sw sw-orange' : 'sw sw-ink'}
                    disabled={!canDeploy() || !b.exists}
                    onClick={() =>
                      props.onPush({
                        bundle_id: b.id,
                        reboot: autoReboot(),
                        tamper: 'none',
                      })
                    }
                  >
                    {isDowngrade() ? (
                      'Test 409 Reject'
                    ) : autoReboot() ? (
                      <>
                        Flash Slot {targetSlot()} <ArrowRight size={15} stroke-width={2.4} />
                      </>
                    ) : (
                      `Stage Slot ${targetSlot()}`
                    )}
                  </button>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={mode() === 'faults'}>
        <div>
          <div class="powercut-hero">
            <div>
              <div class="fault-title">MID-FLASH POWER CUT · SIGKILL @ 6 MiB</div>
              <div class="fault-sub">
                Streams signed <span class="mono">v3.0.0</span> into raw inactive partitions, then kills QEMU mid-write.
              </div>
            </div>
            <button
              class="sw sw-crimson"
              disabled={!canDeploy() || !v3Bundle()?.exists}
              onClick={() =>
                props.onPush({
                  bundle_id: 'v3.0.0',
                  reboot: false,
                  tamper: 'none',
                  cut_power_at_mb: 6,
                })
              }
            >
              <Zap size={15} stroke-width={2.3} /> Flash &amp; Pull Plug
            </button>
          </div>

          <div class="fault-matrix">
            <div class="fault-cell">
              <div>
                <div class="fault-title">HANGING KERNEL</div>
                <div class="fault-sub">i6300esb 6s reset → UEFI rollback</div>
              </div>
              <button
                class="sw sw-crimson"
                disabled={!canDeploy() || !hangBundle()?.exists}
                onClick={() =>
                  props.onPush({
                    bundle_id: 'v2-hang',
                    reboot: true,
                    tamper: 'none',
                  })
                }
              >
                Deploy Hang
              </button>
            </div>

            <div class="fault-cell">
              <div>
                <div class="fault-title">FAILING CHECKS.D HOOK</div>
                <div class="fault-sub">qguard-verify veto → WDT rollback</div>
              </div>
              <button
                class="sw sw-crimson"
                disabled={!canDeploy() || !badCheckBundle()?.exists}
                onClick={() =>
                  props.onPush({
                    bundle_id: 'v2-badcheck',
                    reboot: true,
                    tamper: 'none',
                  })
                }
              >
                Deploy Veto
              </button>
            </div>

            <div class="fault-cell">
              <div>
                <div class="fault-title">FORGED ED25519 SIG</div>
                <div class="fault-sub">Pre-write header reject · HTTP 403</div>
              </div>
              <button
                class="sw sw-orange"
                disabled={!canDeploy() || !v3Bundle()?.exists}
                onClick={() =>
                  props.onPush({
                    bundle_id: 'v3.0.0',
                    reboot: false,
                    tamper: 'signature',
                  })
                }
              >
                Send 403
              </button>
            </div>

            <div class="fault-cell">
              <div>
                <div class="fault-title">CORRUPT PAYLOAD</div>
                <div class="fault-sub">Streaming SHA-256 reject · HTTP 422</div>
              </div>
              <button
                class="sw sw-orange"
                disabled={!canDeploy() || !v3Bundle()?.exists}
                onClick={() =>
                  props.onPush({
                    bundle_id: 'v3.0.0',
                    reboot: false,
                    tamper: 'payload',
                  })
                }
              >
                Send 422
              </button>
            </div>
          </div>
        </div>
      </Show>

      <Show when={mode() === 'upload'}>
        <div class="upload-pane">
          <input
            type="file"
            accept=".qgb"
            onChange={(e) => setSelectedFile(e.currentTarget.files?.[0] ?? null)}
          />
          <button
            class="sw sw-ink"
            disabled={!canDeploy() || !selectedFile()}
            onClick={() => {
              const f = selectedFile();
              if (f) props.onUpload(f, autoReboot());
            }}
          >
            <Upload size={15} stroke-width={2.2} /> Stream .QGB
          </button>
        </div>
      </Show>
    </section>
  );
}
