import { Power, RefreshCw, RotateCcw, Terminal } from 'lucide-solid';
import { deriveConsolePhase } from '../scenarios';
import type { ConsoleSnapshot } from '../types';

interface HeaderBarProps {
  state: ConsoleSnapshot;
  sseConnected: boolean;
  busy: boolean;
  inspectorOpen: boolean;
  serialCount: number;
  paceDemo: boolean;
  onTogglePace: (pace: boolean) => void;
  onBoot: () => void;
  onReboot: () => void;
  onResetDisk: () => void;
  onToggleInspector: () => void;
}

export function HeaderBar(props: HeaderBarProps) {
  const phase = () => deriveConsolePhase(props.state);
  const isOnline = () => phase().kind === 'online';
  const isOffOrCut = () => phase().kind === 'off' || phase().kind === 'power_cut';

  const statusInfo = () => {
    if (!props.sseConnected) return { label: 'Connecting...', tone: 'muted' };
    switch (phase().kind) {
      case 'power_cut':
        return { label: 'Power Cut', tone: 'danger' };
      case 'off':
        return { label: 'Powered Off', tone: 'muted' };
      case 'writing':
        return { label: `Writing Slot ${phase().writingSlot ?? ''}`, tone: 'accent' };
      case 'rollback':
        return { label: 'Auto-Rollback', tone: 'danger' };
      case 'boot_fault':
        return { label: 'Boot Fault', tone: 'danger' };
      case 'trial_boot':
        return { label: `Trial Boot · ${phase().bootingSlot ?? ''}`, tone: 'warn' };
      case 'booting':
        return { label: 'Booting QNX...', tone: 'warn' };
      case 'online':
        return { label: 'QNX Online', tone: 'ok' };
    }
  };

  return (
    <header class="masthead">
      <div class="mast-left">
        <b class="mast-name">Plexor</b>
        <span class="mast-thesis">
          Two full OS slots. Updates only ever write to the spare one.
        </span>
      </div>

      <div class="mast-center">
        <span
          class="mast-target mono tip-below"
          data-tooltip="Reference target emulated locally on QEMU Q35 with OVMF UEFI and an Intel i6300esb PCI watchdog."
        >
          QEMU Q35 · OVMF · i6300esb
        </span>

        <label
          class="native-toggle mast-pace tip-below"
          data-tooltip="Paces live OTA writes so you can watch each phase in real time. Turn off for unthrottled wire speed."
        >
          <input
            type="checkbox"
            class="toggle-input"
            checked={props.paceDemo}
            onChange={(e) => props.onTogglePace(e.currentTarget.checked)}
          />
          <span class="toggle-track" aria-hidden="true" />
          <span>Paced</span>
        </label>
      </div>

      <div class="mast-right">
        <div class="mast-status" title="Live QEMU QNX target state">
          <span class={`sig-dot dot-${statusInfo().tone}`} />
          <span>{statusInfo().label}</span>
        </div>

        <button
          type="button"
          class="mast-btn mast-btn-power"
          disabled={props.busy || (!isOffOrCut() && !isOnline())}
          onClick={() => (isOffOrCut() ? props.onBoot() : props.onReboot())}
          title={isOffOrCut() ? 'Cold-boot QNX target' : 'Clean reboot QNX target'}
        >
          {isOffOrCut() ? <Power size={13} /> : <RefreshCw size={13} />}
          <span>{isOffOrCut() ? 'Power On' : 'Restart'}</span>
        </button>

        <button
          type="button"
          class="mast-btn"
          disabled={props.busy}
          onClick={props.onResetDisk}
          title="Restore clean v1 baseline disk and cold-boot Slot A"
        >
          <RotateCcw size={13} />
          <span>Reset</span>
        </button>

        <button
          type="button"
          class={`mast-btn mast-btn-inspector ${props.inspectorOpen ? 'is-open' : ''}`}
          onClick={props.onToggleInspector}
          title="Open Technical Inspector (Live UART Serial, GPT Metadata & Custom .pxb Upload)"
        >
          <Terminal size={13} />
          <span>Inspector</span>
          <span class="mast-count">{props.serialCount}</span>
        </button>
      </div>
    </header>
  );
}
