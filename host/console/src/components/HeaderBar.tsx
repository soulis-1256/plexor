import { Power, RotateCcw, RefreshCw, Terminal } from 'lucide-solid';
import type { ConsoleSnapshot } from '../types';

interface HeaderBarProps {
  state: ConsoleSnapshot;
  sseConnected: boolean;
  busy: boolean;
  inspectorOpen: boolean;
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
    if (!props.sseConnected) return { label: 'Connecting...', dot: 'dot-muted' };
    if (vmState() === 'power_cut') return { label: 'Power Cut', dot: 'dot-danger' };
    if (vmState() === 'off') return { label: 'Powered Off', dot: 'dot-muted' };
    if (vmState() === 'booting' || !props.state.vm.agent_reachable) {
      return { label: 'Booting QNX...', dot: 'dot-warn' };
    }
    return { label: 'QNX 8.0 Online', dot: 'dot-ok' };
  };

  return (
    <header class="header-bar">
      <div class="header-brand">
        <div class="brand-mark" aria-hidden="true">Q</div>
        <div class="brand-copy">
          <span class="brand-name">QGuard</span>
          <span class="brand-sep" aria-hidden="true">/</span>
          <span class="brand-sub">Interactive A/B Update Demo for QNX 8.0</span>
        </div>
      </div>

      <div class="header-actions">
        <div class="vm-status-pill" title="Live QEMU QNX 8.0 virtual machine status">
          <span class={`status-dot ${statusInfo().dot}`} />
          <span class="vm-status-text">{statusInfo().label}</span>
        </div>

        <button
          type="button"
          class="hdr-btn hdr-btn-power"
          disabled={props.busy || (!isOffOrCut() && !isOnline())}
          onClick={() => (isOffOrCut() ? props.onBoot() : props.onReboot())}
          title={isOffOrCut() ? 'Cold-boot the QNX 8.0 VM' : 'Perform a clean QNX reboot'}
        >
          {isOffOrCut() ? <Power size={14} /> : <RefreshCw size={14} />}
          <span>{isOffOrCut() ? 'Power On' : 'Restart'}</span>
        </button>

        <button
          type="button"
          class="hdr-btn hdr-btn-reset"
          disabled={props.busy}
          onClick={props.onResetDisk}
          title="Restore a clean v1.0.0 baseline disk and cold-boot Slot A"
        >
          <RotateCcw size={14} />
          <span>Reset Demo</span>
        </button>

        <button
          type="button"
          class={`hdr-btn hdr-btn-inspector ${props.inspectorOpen ? 'is-open' : ''}`}
          onClick={props.onToggleInspector}
          title="Inspect raw QEMU serial output, dual GPT metadata, and custom bundle upload"
        >
          <Terminal size={14} />
          <span>Inspector</span>
        </button>
      </div>
    </header>
  );
}
