import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { ArrowDown } from 'lucide-solid';
import { formatBytes } from '../api';
import type { AuditEvent, ConsoleSnapshot } from '../types';

interface LyricsLedgerProps {
  state: ConsoleSnapshot;
  wdtRemainingSec: number | null;
}

const FALLBACK_EVENT: AuditEvent = {
  id: 0,
  ts: '',
  level: 'info',
  title: 'Ready',
  detail: 'Connecting to live QEMU QNX target...',
};

export function LyricsLedger(props: LyricsLedgerProps) {
  const [followLive, setFollowLive] = createSignal(true);
  const [selectedId, setSelectedId] = createSignal<number | null>(null);
  const [browsingIdx, setBrowsingIdx] = createSignal<number | null>(null);
  const [atTop, setAtTop] = createSignal(true);
  const [unseenCount, setUnseenCount] = createSignal(0);

  let viewportRef: HTMLDivElement | undefined;
  let lastSeenTopId = 0;
  let scrollRaf = 0;
  let programmaticScroll = false;
  let progTimer: number | undefined;

  // Chronological order: oldest at top, newest at bottom
  const items = createMemo<AuditEvent[]>(() => {
    const evs = props.state.events;
    if (!evs || evs.length === 0) return [FALLBACK_EVENT];
    return [...evs].reverse();
  });

  const latestId = createMemo(() => {
    const list = items();
    return list[list.length - 1]?.id ?? 0;
  });

  const scrollToBottom = (smooth: boolean) => {
    const el = viewportRef;
    if (!el) return;
    programmaticScroll = true;
    if (progTimer !== undefined) window.clearTimeout(progTimer);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
    progTimer = window.setTimeout(() => {
      programmaticScroll = false;
      if (viewportRef) {
        setAtTop(viewportRef.scrollTop <= 6);
      }
    }, smooth ? 360 : 40);
  };

  const jumpToLive = () => {
    setSelectedId(null);
    setBrowsingIdx(null);
    setUnseenCount(0);
    setFollowLive(true);
    queueMicrotask(() => scrollToBottom(true));
  };

  // Auto-follow whenever a new real-time event arrives
  createEffect(() => {
    const list = items();
    const newest = list[list.length - 1];
    const newestId = newest?.id ?? 0;

    // Reset detection (e.g. Disk Reset cleared events)
    if (newestId < lastSeenTopId) {
      lastSeenTopId = newestId;
      setSelectedId(null);
      setBrowsingIdx(null);
      setUnseenCount(0);
      setFollowLive(true);
      queueMicrotask(() => scrollToBottom(false));
      return;
    }

    if (newestId > lastSeenTopId) {
      const delta = lastSeenTopId === 0 ? 0 : 1;
      const wasInitial = lastSeenTopId === 0;
      lastSeenTopId = newestId;

      if (followLive() && selectedId() === null) {
        queueMicrotask(() => scrollToBottom(!wasInitial));
      } else if (delta > 0) {
        setUnseenCount((n) => n + delta);
      }
    }
  });

  onCleanup(() => {
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    if (progTimer !== undefined) window.clearTimeout(progTimer);
  });

  const handleScroll = () => {
    if (!viewportRef || programmaticScroll) return;
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const el = viewportRef;
      if (!el) return;

      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      setAtTop(el.scrollTop <= 6);

      if (distFromBottom <= 14) {
        if (!followLive()) {
          setFollowLive(true);
          setBrowsingIdx(null);
          setUnseenCount(0);
          if (selectedId() === latestId()) {
            setSelectedId(null);
          }
        }
        return;
      }

      if (followLive()) {
        setFollowLive(false);
      }

      // Highlight the entry closest to the lower focal band without resizing rows
      const vpRect = el.getBoundingClientRect();
      const focalY = vpRect.bottom - Math.min(54, vpRect.height * 0.28);
      const rows = el.querySelectorAll<HTMLElement>('[data-lyric-idx]');
      let bestIdx = items().length - 1;
      let bestDist = Infinity;
      rows.forEach((row) => {
        const r = row.getBoundingClientRect();
        const mid = (r.top + r.bottom) / 2;
        const dist = Math.abs(mid - focalY);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = Number(row.dataset.lyricIdx);
        }
      });
      setBrowsingIdx(bestIdx);
    });
  };

  const handleSelectItem = (ev: AuditEvent, idx: number, el: HTMLElement) => {
    const isLast = idx === items().length - 1;
    if (isLast) {
      jumpToLive();
      return;
    }
    if (selectedId() === ev.id) {
      jumpToLive();
      return;
    }
    setFollowLive(false);
    setSelectedId(ev.id);
    setBrowsingIdx(idx);
    programmaticScroll = true;
    if (progTimer !== undefined) window.clearTimeout(progTimer);
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    progTimer = window.setTimeout(() => {
      programmaticScroll = false;
    }, 340);
  };

  // Enrich the latest active event with live streaming MiB / watchdog countdown / check tally
  const liveDetailFor = (ev: AuditEvent, isLast: boolean): string => {
    if (!isLast) return ev.detail;
    const tr = props.state.transfer;
    if (tr.active && ev.level === 'accent') {
      const done = formatBytes(tr.bytes_written);
      const tot = tr.total_bytes > 0 ? formatBytes(tr.total_bytes) : '37 MiB';
      const pct = tr.total_bytes > 0 ? Math.round((tr.bytes_written / tr.total_bytes) * 100) : 0;
      const runSlot = tr.target_slot === 'B' ? 'A' : 'B';
      return `${done} / ${tot} (${pct}%) · running Slot ${runSlot} is never written`;
    }
    const rem = props.wdtRemainingSec;
    if (rem !== null && (ev.title === 'Watchdog armed' || ev.title === 'Kernel hangs' || ev.title === 'Commit vetoed')) {
      return `${ev.detail} · ${rem.toFixed(1)}s remaining`;
    }
    const checks = props.state.boot_pipeline.checks;
    if (ev.title === 'Self-test runs' && checks.length > 0) {
      const passed = checks.filter((c) => c.status === 'pass').length;
      return `qguard-verify · ${passed} of ${checks.length} checks passed`;
    }
    return ev.detail;
  };

  // Determine which index is currently focal for dimming distance calculation
  const focalIndex = createMemo(() => {
    const list = items();
    const sel = selectedId();
    if (sel !== null) {
      const found = list.findIndex((e) => e.id === sel);
      if (found >= 0) return found;
    }
    if (!followLive() && browsingIdx() !== null) {
      return browsingIdx() as number;
    }
    return list.length - 1;
  });

  const showJumpLive = () => !followLive() || selectedId() !== null;

  return (
    <div class="lyrics-ledger" aria-label="Live event ledger">
      <Show when={showJumpLive()}>
        <button type="button" class="lyrics-live-btn" onClick={jumpToLive}>
          <ArrowDown size={13} />
          <span>
            {unseenCount() > 0 ? `Live · ${unseenCount()} new` : 'Back to live'}
          </span>
        </button>
      </Show>

      <div
        ref={viewportRef}
        class={`lyrics-viewport ${atTop() ? 'is-at-top' : ''} ${!followLive() ? 'is-browsing' : ''}`}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
      >
        <div class="lyrics-track">
          <For each={items()}>
            {(ev, idxAccessor) => {
              const idx = () => idxAccessor();
              const isLast = () => idx() === items().length - 1;
              // Full monumental "verdict" render when bottom item in live mode OR explicitly clicked
              const isExpanded = () =>
                selectedId() !== null
                  ? ev.id === selectedId()
                  : followLive() && isLast();
              // Soft highlight when scrolling through history without resizing DOM height
              const isScrollFocal = () =>
                !followLive() && selectedId() === null && idx() === focalIndex();
              const distance = () => Math.abs(idx() - focalIndex());
              const dimClass = () => {
                if (isExpanded() || isScrollFocal()) return 'dim-0';
                const d = distance();
                if (d === 1) return 'dim-1';
                if (d === 2) return 'dim-2';
                return 'dim-far';
              };

              return (
                <button
                  type="button"
                  data-lyric-idx={idx()}
                  class={`lyric-row tone-${ev.level} ${dimClass()} ${isExpanded() ? 'is-expanded' : ''} ${isScrollFocal() ? 'is-scroll-focal' : ''}`}
                  onClick={(e) => handleSelectItem(ev, idx(), e.currentTarget)}
                >
                  <div class="lyric-body">
                    <span class="lyric-title">{ev.title}</span>
                    <span class="lyric-detail">{liveDetailFor(ev, isLast())}</span>
                  </div>
                  <Show when={ev.ts}>
                    <span class="lyric-ts mono">{ev.ts}</span>
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
      </div>
    </div>
  );
}
