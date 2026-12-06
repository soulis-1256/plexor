import { Activity, Terminal } from 'lucide-solid';
import type { ConsoleSnapshot } from '../types';

interface StatusFooterProps {
  state: ConsoleSnapshot;
  serialCount: number;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
}

export function StatusFooter(props: StatusFooterProps) {
  const latestEvent = () =>
    props.state.events.length > 0 ? props.state.events[props.state.events.length - 1] : null;

  const tickerText = () => {
    const tr = props.state.transfer;
    if (tr.active) {
      return `Streaming update to Slot ${tr.target_slot}...`;
    }
    if (props.state.vm.state === 'power_cut') {
      return 'VM power cut simulated — click Power Back On to verify cold-boot recovery.';
    }
    if (props.state.boot_pipeline.stage === 'rollback') {
      return 'Hardware watchdog triggered automatic rollback to the last confirmed OS slot.';
    }
    if (props.state.boot_pipeline.stage === 'hang_or_fail') {
      return 'Trial boot fault detected — hardware watchdog countdown active.';
    }
    if (props.state.vm.state === 'booting') {
      return 'Booting QNX Neutrino 8.0 inside live QEMU target...';
    }
    if (props.state.target) {
      return `Live QNX 8.0 target running on Slot ${props.state.target.running_slot} (v${props.state.target.version}) — ready for next step.`;
    }
    return 'Live QEMU virtual machine ready.';
  };

  return (
    <footer class="status-footer">
      <div class="footer-ticker">
        <Activity size={14} class="ticker-icon" />
        <span class="ticker-time">{latestEvent()?.ts ?? '--:--:--'}</span>
        <span class="ticker-text">{tickerText()}</span>
      </div>

      <button
        type="button"
        class={`footer-inspector-btn ${props.inspectorOpen ? 'is-open' : ''}`}
        onClick={props.onToggleInspector}
      >
        <Terminal size={14} />
        <span>Inspect Internals (Serial · GPT Metadata · Upload)</span>
        <span class="footer-count">{props.serialCount} lines</span>
      </button>
    </footer>
  );
}
