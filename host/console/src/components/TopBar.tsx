import { Show } from 'solid-js';
import { Power, RotateCcw, Zap } from 'lucide-solid';
import type { ConsoleSnapshot } from '../types';

interface TopBarProps {
  state: ConsoleSnapshot;
  sseConnected: boolean;
  busyAction: string | null;
  onBoot: () => void;
  onReboot: () => void;
  onPowerCut: () => void;
  onResetDisk: () => void;
}

export function TopBar(props: TopBarProps) {
  const vmState = () => props.state.vm.state;
  const meta = () => props.state.target?.meta ?? props.state.disk_meta;
  const wdt = () => props.state.target?.watchdog;
  const bp = () => props.state.boot_pipeline;
  const isVmAlive = () => vmState() === 'running' || vmState() === 'booting';

  const powerLed = () => {
    switch (vmState()) {
      case 'running':
        return 'led led-emerald';
      case 'booting':
        return 'led led-orange';
      case 'power_cut':
        return 'led led-crimson';
      default:
        return 'led led-off';
    }
  };

  const powerLabel = () => {
    switch (vmState()) {
      case 'running':
        return 'ONLINE';
      case 'booting':
        return 'BOOTING';
      case 'power_cut':
        return 'POWER CUT';
      default:
        return 'OFF';
    }
  };

  const wdtArmedNow = () => bp().wdt_armed || Boolean(wdt()?.enabled);

  return (
    <header class="rail">
      <div class="rail-brand">
        <div class="brand-mark">Q</div>
        <span class="brand-title">QGuard</span>
        <span class="brand-divider" />
        <span class="brand-tag">QNX 8.0 A/B OTA BENCH</span>
      </div>

      <div class="rail-telemetry">
        <div class="rail-cell">
          <span class="rail-cell-label">Bus</span>
          <span class="rail-cell-value">
            <span class={props.sseConnected ? 'led led-emerald' : 'led led-orange'} />
            {props.sseConnected ? 'LIVE' : 'SYNC'}
          </span>
        </div>

        <div class="rail-cell">
          <span class="rail-cell-label">Power</span>
          <span class="rail-cell-value">
            <span class={powerLed()} />
            {powerLabel()}
          </span>
        </div>

        <div class="rail-cell">
          <span class="rail-cell-label">WDT</span>
          <span class="rail-cell-value">
            <span
              class={
                wdtArmedNow()
                  ? 'led led-orange'
                  : wdt()?.available
                    ? 'led led-emerald'
                    : 'led led-off'
              }
            />
            {wdtArmedNow() ? 'ARMED' : wdt()?.available ? 'DISARMED' : 'OFFLINE'}
          </span>
        </div>

        <div class="rail-cell">
          <span class="rail-cell-label">Floor</span>
          <span class="rail-cell-value">E{meta()?.min_epoch ?? 1}</span>
        </div>

        <div class="rail-cell">
          <span class="rail-cell-label">Rollbacks</span>
          <span class="rail-cell-value">{meta()?.rollback_count ?? 0}</span>
        </div>
      </div>

      <div class="rail-controls">
        <Show
          when={isVmAlive()}
          fallback={
            <button
              class="rail-sw rail-sw-boot"
              disabled={props.busyAction !== null}
              onClick={() => props.onBoot()}
            >
              <Power size={15} stroke-width={2.2} />
              {props.busyAction === 'boot' ? 'Booting…' : 'Cold Boot'}
            </button>
          }
        >
          <button
            class="rail-sw"
            disabled={vmState() !== 'running' || props.busyAction !== null}
            onClick={() => props.onReboot()}
          >
            <RotateCcw size={15} stroke-width={2.1} />
            Reboot
          </button>
          <button
            class="rail-sw rail-sw-kill"
            disabled={props.busyAction === 'power-cut'}
            onClick={() => props.onPowerCut()}
            title="Instantaneous SIGKILL to QEMU"
          >
            <Zap size={15} stroke-width={2.3} />
            Pull Power
          </button>
        </Show>

        <button
          class="rail-sw"
          disabled={props.busyAction !== null || props.state.transfer.active}
          onClick={() => props.onResetDisk()}
          title="Restore fresh baseline v1.0.0 GPT image"
        >
          Reset Disk
        </button>
      </div>
    </header>
  );
}
