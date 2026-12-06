import { Show } from 'solid-js';
import { ChevronLeft, ChevronRight } from 'lucide-solid';
import { formatHex32 } from '../api';
import type { ConsoleSnapshot, MetaCopy } from '../types';

interface MetaInspectorProps {
  state: ConsoleSnapshot;
}

export function MetaInspector(props: MetaInspectorProps) {
  const meta = () => props.state.target?.meta ?? props.state.disk_meta;
  const wdt = () => props.state.target?.watchdog ?? null;
  const isLive = () => Boolean(props.state.target);

  const c0 = (): MetaCopy | null => meta()?.copies?.[0] ?? null;
  const c1 = (): MetaCopy | null => meta()?.copies?.[1] ?? null;

  const bothValid = () => Boolean(c0()?.valid && c1()?.valid);
  const diff = (fn: (c: MetaCopy) => string | number) =>
    bothValid() && c0() && c1() && fn(c0()!) !== fn(c1()!);

  const lbfText = () => {
    const f = meta()?.last_boot_flags ?? 0;
    const out: string[] = [];
    if (f & 1) out.push('TRIAL_BOOT');
    if (f & 2) out.push('WDT_RESET_SEEN');
    if (f & 4) out.push('ROLLBACK_EVENT');
    return out.length > 0 ? out.join(' | ') : 'NONE';
  };

  const renderCopy = (copy: MetaCopy, isAuth: boolean, offsetLabel: string) => (
    <div class={isAuth ? 'meta-copy-col copy-active' : 'meta-copy-col copy-standby'}>
      <div class="meta-copy-head">
        <span class="meta-copy-title">
          COPY {copy.index} · {offsetLabel}
        </span>
        <span class={copy.valid ? 'spec-tag' : 'spec-tag spec-tag-orange'}>
          {copy.valid ? (isAuth ? 'AUTHORITATIVE · CRC OK' : 'PRIOR · CRC OK') : 'EMPTY / UNWRITTEN'}
        </span>
      </div>

      <div class={diff((c) => c.seq) ? 'reg-row reg-diff' : 'reg-row'}>
        <span class="reg-key">seq</span>
        <span class="reg-val">{copy.seq}</span>
      </div>
      <div class={diff((c) => c.state) ? 'reg-row reg-diff' : 'reg-row'}>
        <span class="reg-key">state</span>
        <span class="reg-val">{copy.valid ? copy.state : '—'}</span>
      </div>
      <div class={diff((c) => `${c.active_slot}/${c.pending_slot}`) ? 'reg-row reg-diff' : 'reg-row'}>
        <span class="reg-key">active / pending</span>
        <span class="reg-val">{copy.valid ? `Slot ${copy.active_slot} / Slot ${copy.pending_slot}` : '—'}</span>
      </div>
      <div class={diff((c) => `${c.tries_left}/${c.rollback_count}/${c.min_epoch}`) ? 'reg-row reg-diff' : 'reg-row'}>
        <span class="reg-key">tries / rollbacks / floor</span>
        <span class="reg-val">
          {copy.valid ? `${copy.tries_left} / ${copy.rollback_count} / e${copy.min_epoch}` : '—'}
        </span>
      </div>
      <div class={diff((c) => c.crc32) ? 'reg-row reg-diff' : 'reg-row'}>
        <span class="reg-key">ieee_crc32</span>
        <span class="reg-val">{copy.valid ? formatHex32(copy.crc32) : '0x00000000'}</span>
      </div>
    </div>
  );

  return (
    <section class="module">
      <div class="module-bar">
        <span class="module-idx">
          <span class="module-num">03 /</span> PING-PONG METADATA (QGUARD_META · 128B PACKED)
        </span>
        <span class="module-meta">
          SOURCE: <strong>{isLive() ? 'LIVE QNX /dev/ota' : 'RAW GPT DISK READ (OFFLINE)'}</strong>
        </span>
      </div>

      <Show when={c0() && c1()}>
        <div class="meta-diff-body">
          {renderCopy(c0()!, meta()?.active_copy === 0, '0x0000')}

          <div class="meta-bridge">
            <span>LBA</span>
            <span class="bridge-arrow">
              {meta()?.active_copy === 0 ? (
                <ChevronLeft size={22} stroke-width={2.6} />
              ) : (
                <ChevronRight size={22} stroke-width={2.6} />
              )}
            </span>
            <span>C{meta()?.active_copy ?? 0}</span>
          </div>

          {renderCopy(c1()!, meta()?.active_copy === 1, '0x1000')}
        </div>

        <div class="meta-footer">
          <span>
            i6300esb (8086:25AB): <strong>{wdt()?.available ? (wdt()?.enabled ? 'ARMED' : 'DISARMED') : 'OFFLINE'}</strong>
          </span>
          <span>
            WINDOW: <strong>{meta()?.wdt_timeout_sec ?? 0}s</strong>
          </span>
          <span>
            LAST BOOT FLAGS: <strong>{lbfText()}</strong>
          </span>
        </div>
      </Show>
    </section>
  );
}
