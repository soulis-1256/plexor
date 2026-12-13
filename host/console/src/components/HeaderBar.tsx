import { Power, RefreshCw, RotateCcw, Terminal } from 'lucide-solid';
import { deriveConsolePhase } from '../scenarios';
import type { ConsoleSnapshot } from '../types';
import { Switch } from './Switch';
import { Tooltip } from './Tooltip';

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
      </div>

      <div class="mast-center">
        <Tooltip
          placement="bottom"
          align="center"
          text="Reference target emulated locally on QEMU Q35 with OVMF UEFI and an Intel i6300esb PCI watchdog."
        >
          <span class="mast-target mono">QEMU Q35 · OVMF · i6300esb</span>
        </Tooltip>

        <span class="mast-sep" aria-hidden="true" />

        <Tooltip
          placement="bottom"
          align="center"
          text="Paces live OTA writes so you can watch each phase in real time. Turn off for unthrottled wire speed."
        >
          <Switch
            class="mast-pace"
            checked={props.paceDemo}
            onChange={props.onTogglePace}
            label="Paced"
          />
        </Tooltip>
      </div>

      <div class="mast-right">
        <Tooltip placement="bottom" align="center" text="Current QNX target state">
          <div class="mast-status">
            <span class={`sig-dot dot-${statusInfo().tone}`} />
            <span>{statusInfo().label}</span>
          </div>
        </Tooltip>

        <Tooltip
          placement="bottom"
          align="center"
          text={isOffOrCut() ? 'Cold-boot QNX target' : 'Clean reboot QNX target'}
        >
          <button
            type="button"
            class="mast-btn mast-btn-power"
            disabled={props.busy || (!isOffOrCut() && !isOnline())}
            onClick={() => (isOffOrCut() ? props.onBoot() : props.onReboot())}
          >
            {isOffOrCut() ? <Power size={13} /> : <RefreshCw size={13} />}
            <span>{isOffOrCut() ? 'Power On' : 'Restart'}</span>
          </button>
        </Tooltip>

        <Tooltip
          placement="bottom"
          align="center"
          text="Restore clean v1 disk and cold-boot Slot A"
        >
          <button
            type="button"
            class="mast-btn"
            disabled={props.busy}
            onClick={props.onResetDisk}
          >
            <RotateCcw size={13} />
            <span>Reset</span>
          </button>
        </Tooltip>

        <Tooltip
          placement="bottom"
          align="end"
          text="Serial output, boot metadata, and custom .pxb upload"
        >
          <button
            type="button"
            class={`mast-btn mast-btn-inspector ${props.inspectorOpen ? 'is-open' : ''}`}
            onClick={props.onToggleInspector}
          >
            <Terminal size={13} />
            <span>Inspector</span>
            <span class="mast-count">{props.serialCount}</span>
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
