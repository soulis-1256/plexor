import { Power, RefreshCw, RotateCcw, Terminal } from 'lucide-solid';
import type { ConsoleSnapshot } from '../types';

interface HeaderBarProps {
  state: ConsoleSnapshot;
  sseConnected: boolean;
  busy: boolean;
  inspectorOpen: boolean;
  serialCount: number;
  onBoot: () => void;
  onReboot: () => void;
  onResetDisk: () => void;
  onToggleInspector: () => void;
}

export function HeaderBar(props: HeaderBarProps) {
  const vmState = () => props.state.vm.state;
  const isOnline = () => vmState() === 'running' && props.state.vm.agent_reachable;
  const isOffOrCut = () => vmState() === 'off' || vmState() === 'power_cut';

  const statusInfo = () => {
    if (!props.sseConnected) return { label: 'Connecting...', tone: 'muted' };
    if (vmState() === 'power_cut') return { label: 'Power Cut', tone: 'danger' };
    if (vmState() === 'off') return { label: 'Powered Off', tone: 'muted' };
    if (props.state.transfer.active) return { label: 'Streaming Update', tone: 'accent' };
    if (props.state.boot_pipeline.stage === 'rollback') return { label: 'Auto-Rollback', tone: 'danger' };
    if (props.state.boot_pipeline.stage === 'hang_or_fail') return { label: 'Boot Fault', tone: 'danger' };
    if (vmState() === 'booting' || !props.state.vm.agent_reachable) {
      return {
        label: props.state.boot_pipeline.boot_mode === 'TRIAL' ? 'Trial Boot' : 'Booting QNX...',
        tone: 'warn',
      };
    }
    return { label: 'QNX 8.0 Online', tone: 'ok' };
  };

  return (
    <header class="masthead">
      <div class="mast-left">
        <div class="mast-brand">
          <span class="mast-mark" aria-hidden="true">Q</span>
          <span class="mast-name">QGUARD</span>
        </div>
        <span class="mast-thesis">
          Two complete QNX 8.0 OS slots. Updates only write to Standby—never the running OS.
        </span>
      </div>

      <div class="mast-right">
        <div class={`mast-status tone-${statusInfo().tone}`} title="Live QEMU QNX 8.0 target state">
          <span class={`sig-dot dot-${statusInfo().tone}`} />
          <span class="mast-status-txt">{statusInfo().label}</span>
        </div>

        <button
          type="button"
          class="mast-btn mast-btn-power"
          disabled={props.busy || (!isOffOrCut() && !isOnline())}
          onClick={() => (isOffOrCut() ? props.onBoot() : props.onReboot())}
          title={isOffOrCut() ? 'Cold-boot QNX 8.0 target' : 'Clean reboot QNX 8.0 target'}
        >
          {isOffOrCut() ? <Power size={13} /> : <RefreshCw size={13} />}
          <span>{isOffOrCut() ? 'Power On' : 'Restart'}</span>
        </button>

        <button
          type="button"
          class="mast-btn mast-btn-reset"
          disabled={props.busy}
          onClick={props.onResetDisk}
          title="Restore clean v1.0.0 baseline disk and cold-boot Slot A"
        >
          <RotateCcw size={13} />
          <span>Reset</span>
        </button>

        <button
          type="button"
          class={`mast-btn mast-btn-inspector ${props.inspectorOpen ? 'is-open' : ''}`}
          onClick={props.onToggleInspector}
          title="Open Technical Inspector (Live UART Serial, GPT Metadata & Custom .qgb Upload)"
        >
          <Terminal size={13} />
          <span>Inspector</span>
          <span class="mast-count">{props.serialCount}</span>
        </button>
      </div>
    </header>
  );
}
