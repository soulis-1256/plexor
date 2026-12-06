import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { AuditEvent, SerialLine } from '../types';

interface SerialConsoleProps {
  lines: SerialLine[];
  events: AuditEvent[];
  onClearSerial: () => void;
}

type FilterMode = 'all' | 'uefi' | 'verify' | 'fault';

export function SerialConsole(props: SerialConsoleProps) {
  const [filter, setFilter] = createSignal<FilterMode>('all');
  const [autoScroll, setAutoScroll] = createSignal(true);
  let termRef: HTMLDivElement | undefined;

  const filteredLines = createMemo(() => {
    const f = filter();
    if (f === 'all') return props.lines;
    return props.lines.filter((line) => line.tag === f || line.tag === 'console');
  });

  createEffect(() => {
    const count = filteredLines().length;
    if (count > 0 && autoScroll() && termRef) {
      queueMicrotask(() => {
        if (termRef) {
          termRef.scrollTop = termRef.scrollHeight;
        }
      });
    }
  });

  return (
    <aside class="deck-right">
      <div class="serial-scope">
        <div class="serial-bar">
          <span class="serial-title">04 / UEFI + QNX SERIAL BUS</span>
          <div class="serial-filters">
            <button class={filter() === 'all' ? 'scope-btn active' : 'scope-btn'} onClick={() => setFilter('all')}>
              ALL
            </button>
            <button class={filter() === 'uefi' ? 'scope-btn active' : 'scope-btn'} onClick={() => setFilter('uefi')}>
              UEFI
            </button>
            <button class={filter() === 'verify' ? 'scope-btn active' : 'scope-btn'} onClick={() => setFilter('verify')}>
              VERIFY
            </button>
            <button class={filter() === 'fault' ? 'scope-btn active' : 'scope-btn'} onClick={() => setFilter('fault')}>
              FAULT
            </button>
            <button class={autoScroll() ? 'scope-btn active' : 'scope-btn'} onClick={() => setAutoScroll((v) => !v)}>
              {autoScroll() ? 'FOLLOW' : 'PAUSED'}
            </button>
            <button class="scope-btn" onClick={() => props.onClearSerial()}>
              CLR
            </button>
          </div>
        </div>

        <div class="serial-body" ref={termRef}>
          <Show
            when={filteredLines().length > 0}
            fallback={<div class="sline">Waiting for QEMU UART output…</div>}
          >
            <For each={filteredLines()}>
              {(line) => <div class={`sline tag-${line.tag}`}>{line.text}</div>}
            </For>
          </Show>
        </div>
      </div>

      <section class="tape-module">
        <div class="module-bar">
          <span class="module-idx">
            <span class="module-num">05 /</span> OPERATION TAPE
          </span>
          <span class="module-meta">{props.events.length} EVENTS</span>
        </div>

        <div class="tape-list">
          <Show
            when={props.events.length > 0}
            fallback={<div class="tape-row"><span class="tape-ts">No operations logged.</span></div>}
          >
            <For each={props.events}>
              {(ev) => (
                <div class="tape-row">
                  <span class="tape-ts">{ev.ts}</span>
                  <span class={`tape-tag lvl-${ev.level}`}>{ev.title}</span>
                  <span class="tape-detail" title={ev.detail}>{ev.detail}</span>
                </div>
              )}
            </For>
          </Show>
        </div>
      </section>
    </aside>
  );
}
