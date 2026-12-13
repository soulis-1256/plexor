import { Power, RefreshCw, RotateCcw, Terminal } from 'lucide-solid';
import { deriveConsolePhase } from '../scenarios';
import type { ConsoleSnapshot } from '../types';
import { PlexorMark } from './PlexorMark';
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

  const linkState = () => {
    if (!props.sseConnected) {
      return {
        tone: 'muted',
        status: 'Offline (reconnecting)',
      };
    }
    switch (phase().kind) {
      case 'power_cut':
      case 'off':
        return { tone: 'muted', status: 'Offline' };
      case 'online':
      case 'writing':
        return { tone: 'ok', status: 'Online' };
      default:
        return { tone: 'warn', status: 'Booting' };
    }
  };

  return (
    <header class="masthead">
      <div class="mast-left">
        <b class="mast-name">
          <PlexorMark size={22} class="mast-mark" />
          <span>Plexor</span>
        </b>
      </div>

      <div class="mast-center">
        <Tooltip
          placement="bottom"
          align="center"
          text={`VM: ${linkState().status}\n\nRunning locally on QEMU Q35 with OVMF UEFI and an emulated Intel i6300esb PCI watchdog.`}
        >
          <span class="mast-target mono">
            <span class={`sig-dot dot-${linkState().tone}`} aria-hidden="true" />
            QEMU Q35 · OVMF · i6300esb
          </span>
        </Tooltip>

        <span class="mast-sep" aria-hidden="true" />

        <Tooltip
          placement="bottom"
          align="center"
          text="Slows down update writes so you can follow each step. Turn off for full speed."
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
        <Tooltip
          placement="bottom"
          align="center"
          text={isOffOrCut() ? 'Cold-boot QNX' : 'Reboot QNX'}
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
          text="Reset to a clean v1 disk and boot Slot A"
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
