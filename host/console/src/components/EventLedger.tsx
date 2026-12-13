import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { ArrowDown } from 'lucide-solid';
import { formatBytes } from '../api';
import type { AuditEvent, ConsoleSnapshot } from '../types';

interface EventLedgerProps {
  state: ConsoleSnapshot;
  wdtRemainingSec: number | null;
  spotlightActive?: boolean;
  focusLevel?: 'focus' | 'secondary' | 'dim';
  livePulseTone?: 'ok' | 'acc' | 'warn' | 'bad' | null;
  activityTone?: 'acc' | 'warn' | 'bad' | null;
  powerCutWaiting?: boolean;
}

const FALLBACK_EVENT: AuditEvent = {
  id: 0,
  ts: '',
  level: 'info',
  title: 'Connecting',
  detail: 'Waiting for live QEMU QNX target...',
};

const BOTTOM_SNAP_PX = 14;
const TOP_FADE_PX = 40;
const BOT_FADE_PX = 28;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function EventLedger(props: EventLedgerProps) {
  const [followLive, setFollowLive] = createSignal(true);
  const [selectedId, setSelectedId] = createSignal<number | null>(null);
  const [unseenCount, setUnseenCount] = createSignal(0);
  const [fadeTopAlpha, setFadeTopAlpha] = createSignal(1);
  const [fadeBotAlpha, setFadeBotAlpha] = createSignal(1);
  const [liveAnnouncement, setLiveAnnouncement] = createSignal('');

  let viewportRef: HTMLDivElement | undefined;
  let trackRef: HTMLDivElement | undefined;
  let lastSeenTopId = 0;
  let scrollRaf = 0;
  let programmaticMode: 'none' | 'to-bottom' | 'to-row' = 'none';
  let settleTimer: number | undefined;
  let clearSelectionOnNextScroll = false;

  // Chronological order: oldest at top, newest at bottom
  const items = createMemo<AuditEvent[]>(() => {
    const evs = props.state.events;
    if (!evs || evs.length === 0) return [FALLBACK_EVENT];
    return [...evs].reverse();
  });

  const updateEdgeFades = (el: HTMLElement) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= 1) {
      setFadeTopAlpha(1);
      setFadeBotAlpha(1);
      return;
    }
    const distTop = Math.max(0, el.scrollTop);
    const distBot = Math.max(0, maxScroll - el.scrollTop);
    setFadeTopAlpha(Math.max(0, Math.min(1, 1 - distTop / TOP_FADE_PX)));
    setFadeBotAlpha(Math.max(0, Math.min(1, 1 - distBot / BOT_FADE_PX)));
  };

  const cancelProgrammatic = () => {
    programmaticMode = 'none';
    if (settleTimer !== undefined) {
      window.clearTimeout(settleTimer);
      settleTimer = undefined;
    }
  };

  const armSettleTimer = () => {
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = undefined;
      programmaticMode = 'none';
      if (viewportRef) updateEdgeFades(viewportRef);
    }, 180);
  };

  const scrollToBottom = (smooth: boolean) => {
    const el = viewportRef;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(maxScroll - el.scrollTop) <= 1) {
      cancelProgrammatic();
      updateEdgeFades(el);
      return;
    }
    const useSmooth = smooth && !prefersReducedMotion();
    programmaticMode = 'to-bottom';
    el.scrollTo({
      top: maxScroll,
      behavior: useSmooth ? 'smooth' : 'auto',
    });
    armSettleTimer();
    updateEdgeFades(el);
  };

  const scrollRowIntoClearView = (rowEl: HTMLElement, smooth: boolean) => {
    const el = viewportRef;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= 1) {
      updateEdgeFades(el);
      return;
    }
    const vpRect = el.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const rowCenterInTrack = rowRect.top - vpRect.top + el.scrollTop + rowRect.height / 2;
    const desiredTop = Math.max(0, Math.min(maxScroll, rowCenterInTrack - el.clientHeight / 2));
    if (Math.abs(desiredTop - el.scrollTop) <= 2) {
      updateEdgeFades(el);
      return;
    }
    const useSmooth = smooth && !prefersReducedMotion();
    programmaticMode = 'to-row';
    el.scrollTo({
      top: desiredTop,
      behavior: useSmooth ? 'smooth' : 'auto',
    });
    armSettleTimer();
  };

  const jumpToLive = () => {
    clearSelectionOnNextScroll = false;
    setSelectedId(null);
    setUnseenCount(0);
    setFollowLive(true);
    requestAnimationFrame(() => scrollToBottom(true));
  };

  const handleUserScrollIntent = () => {
    if (programmaticMode !== 'none') {
      cancelProgrammatic();
    }
    if (selectedId() !== null) {
      clearSelectionOnNextScroll = true;
    }
  };

  const handleWheel = (e: WheelEvent) => {
    handleUserScrollIntent();
    const el = viewportRef;
    if (!el) return;
    // On short non-overflowing lists, wheeling down exits a pinned historical selection back to live
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (e.deltaY > 0 && maxScroll <= 1 && selectedId() !== null) {
      jumpToLive();
    }
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (e.button === 1 || e.target === viewportRef) {
      handleUserScrollIntent();
    }
  };

  // Auto-follow incoming events, detect disk/server resets, and prune aged-out selection IDs
  createEffect(() => {
    const list = items();
    const first = list[0];
    const newest = list[list.length - 1];
    const firstId = first?.id ?? 0;
    const newestId = newest?.id ?? 0;

    // Reset detection: covers both server restart (newestId drops) and disk reset (monotonic IDs jump past old list)
    const isReset = lastSeenTopId > 0 && (newestId < lastSeenTopId || firstId > lastSeenTopId);
    if (isReset) {
      lastSeenTopId = newestId;
      clearSelectionOnNextScroll = false;
      setSelectedId(null);
      setUnseenCount(0);
      setFollowLive(true);
      if (newest && newest.id > 0) {
        setLiveAnnouncement(`${newest.title}. ${newest.detail}`);
      }
      requestAnimationFrame(() => scrollToBottom(false));
      return;
    }

    // Clear pinned selection if that entry aged off the 60-event server cap
    const sel = selectedId();
    if (sel !== null && !list.some((e) => e.id === sel)) {
      setSelectedId(null);
    }

    if (newestId > lastSeenTopId) {
      const wasInitial = lastSeenTopId === 0;
      const addedCount = wasInitial ? 0 : list.filter((e) => e.id > lastSeenTopId).length;
      lastSeenTopId = newestId;

      if (newest) {
        setLiveAnnouncement(`${newest.title}. ${newest.detail}`);
      }

      if (followLive() && selectedId() === null) {
        requestAnimationFrame(() => scrollToBottom(!wasInitial));
      } else if (addedCount > 0) {
        setUnseenCount((n) => n + addedCount);
      }
    }
  });

  onMount(() => {
    const el = viewportRef;
    if (!el) return;

    const onScrollEnd = () => {
      if (programmaticMode !== 'none') {
        cancelProgrammatic();
        if (viewportRef) updateEdgeFades(viewportRef);
      }
    };
    el.addEventListener('scrollend', onScrollEnd);

    const onResize = () => {
      const vp = viewportRef;
      if (!vp) return;
      if (followLive() && selectedId() === null) {
        if (programmaticMode === 'to-bottom') {
          const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
          vp.scrollTo({
            top: maxScroll,
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          });
          armSettleTimer();
        } else {
          vp.scrollTop = vp.scrollHeight;
        }
      }
      updateEdgeFades(vp);
    };

    const ro = new ResizeObserver(onResize);
    ro.observe(el);
    if (trackRef) ro.observe(trackRef);

    // Re-anchor once web fonts settle so line-height metrics never leave the live entry clipped
    void document.fonts?.ready.then(onResize);

    onResize();

    onCleanup(() => {
      el.removeEventListener('scrollend', onScrollEnd);
      ro.disconnect();
    });
  });

  onCleanup(() => {
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    cancelProgrammatic();
  });

  const handleScroll = () => {
    const el = viewportRef;
    if (!el) return;

    if (programmaticMode !== 'none') {
      updateEdgeFades(el);
      const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
      if (programmaticMode === 'to-bottom' && distFromBottom <= 2) {
        cancelProgrammatic();
      } else {
        armSettleTimer();
      }
      return;
    }

    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const vp = viewportRef;
      if (!vp || programmaticMode !== 'none') return;

      updateEdgeFades(vp);
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      const distFromBottom = Math.max(0, maxScroll - vp.scrollTop);

      if (clearSelectionOnNextScroll) {
        clearSelectionOnNextScroll = false;
        if (selectedId() !== null) {
          setSelectedId(null);
        }
      }

      if (distFromBottom <= BOTTOM_SNAP_PX) {
        if (!followLive() || selectedId() !== null || unseenCount() > 0) {
          setFollowLive(true);
          setSelectedId(null);
          setUnseenCount(0);
        }
        return;
      }

      if (followLive()) {
        setFollowLive(false);
      }
    });
  };

  const selectByIndex = (targetIdx: number, focusDom: boolean) => {
    const list = items();
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(list.length - 1, targetIdx));
    const ev = list[clamped];
    const rowEl = viewportRef?.querySelector<HTMLElement>(`[data-ledger-id="${ev.id}"]`) ?? null;

    if (clamped === list.length - 1) {
      jumpToLive();
      if (focusDom && rowEl) rowEl.focus({ preventScroll: true });
      return;
    }

    clearSelectionOnNextScroll = false;
    setFollowLive(false);
    setSelectedId(ev.id);
    if (rowEl) {
      scrollRowIntoClearView(rowEl, true);
      if (focusDom) rowEl.focus({ preventScroll: true });
    }
  };

  const handleSelectItem = (ev: AuditEvent, idx: number, el: HTMLElement) => {
    const isLast = idx === items().length - 1;
    if (isLast) {
      jumpToLive();
      return;
    }
    if (selectedId() === ev.id) {
      const vp = viewportRef;
      const maxScroll = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
      if (maxScroll <= 1) {
        jumpToLive();
      } else {
        // Deselect cleanly in place without whipping the user back to the bottom
        setSelectedId(null);
      }
      return;
    }
    clearSelectionOnNextScroll = false;
    setFollowLive(false);
    setSelectedId(ev.id);
    scrollRowIntoClearView(el, true);
  };

  const getKeyboardAnchorIndex = (): number => {
    const list = items();
    const sel = selectedId();
    if (sel !== null) {
      const found = list.findIndex((e) => e.id === sel);
      if (found >= 0) return found;
    }
    const active = document.activeElement as HTMLElement | null;
    if (active?.dataset.ledgerId) {
      const id = Number(active.dataset.ledgerId);
      const found = list.findIndex((e) => e.id === id);
      if (found >= 0) return found;
    }
    return list.length - 1;
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    const list = items();
    if (list.length === 0) return;
    const cur = getKeyboardAnchorIndex();

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectByIndex(cur - 1, true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectByIndex(cur + 1, true);
    } else if (e.key === 'Home') {
      e.preventDefault();
      selectByIndex(0, true);
    } else if (e.key === 'End') {
      e.preventDefault();
      selectByIndex(list.length - 1, true);
    } else if (e.key === 'Escape') {
      if (selectedId() !== null) {
        e.preventDefault();
        const vp = viewportRef;
        const maxScroll = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
        if (maxScroll <= 1) {
          jumpToLive();
        } else {
          setSelectedId(null);
        }
      } else if (!followLive()) {
        e.preventDefault();
        jumpToLive();
      }
    } else if (e.key === 'PageUp' || e.key === 'PageDown' || e.key === ' ') {
      handleUserScrollIntent();
    }
  };

  // Enrich the latest active event with live streaming MiB, WDT countdown, and verification tally
  const liveDetailFor = (ev: AuditEvent, isLast: boolean): string => {
    if (!isLast) return ev.detail;

    const tr = props.state.transfer;
    if (tr.active && ev.level === 'accent') {
      const done = formatBytes(tr.bytes_written);
      const runSlot = tr.target_slot === 'B' ? 'A' : 'B';
      if (tr.total_bytes > 0) {
        const pct = Math.min(100, Math.max(0, Math.round((tr.bytes_written / tr.total_bytes) * 100)));
        return `${done} / ${formatBytes(tr.total_bytes)} (${pct}%) · running Slot ${runSlot} is never written`;
      }
      return `${done} written · running Slot ${runSlot} is never written`;
    }

    const rem = props.wdtRemainingSec;
    const checks = props.state.boot_pipeline.checks;
    const wdtSuffix =
      rem !== null && ev.level !== 'ok' ? ` · ${rem.toFixed(1)}s WDT remaining` : '';

    if (ev.title === 'Self-test runs' && checks.length > 0) {
      const passed = checks.filter((c) => c.status === 'pass').length;
      return `plexor-verify · ${passed} of ${checks.length} checks passed${wdtSuffix}`;
    }

    if (ev.title === 'Self-test fails' && checks.length > 0) {
      const passed = checks.filter((c) => c.status === 'pass').length;
      return `${ev.detail} (${passed}/${checks.length} passed)${wdtSuffix}`;
    }

    if (wdtSuffix) {
      return `${ev.detail}${wdtSuffix}`;
    }

    if (props.powerCutWaiting && ev.level === 'error') {
      return `${ev.detail} · waiting for power restore`;
    }

    return ev.detail;
  };

  const showJumpLive = () => !followLive() || selectedId() !== null;

  return (
    <div class={`event-ledger focus-${props.focusLevel ?? 'focus'}`} aria-label="Live event ledger">
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement()}
      </span>

      <Show when={showJumpLive()}>
        <button type="button" class="ledger-live-btn" onClick={jumpToLive}>
          <ArrowDown size={15} />
          <span>
            {unseenCount() > 0 ? `Live · ${unseenCount()} new` : 'Back to live'}
          </span>
        </button>
      </Show>

      <div
        ref={viewportRef}
        class={`ledger-viewport ${props.spotlightActive ? 'is-spotlight' : ''} ${!followLive() ? 'is-browsing' : ''} ${selectedId() !== null ? 'has-selection' : ''}`}
        style={{
          '--fade-top-alpha': fadeTopAlpha().toFixed(3),
          '--fade-bot-alpha': fadeBotAlpha().toFixed(3),
        }}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleUserScrollIntent}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
        role="log"
        aria-live="off"
      >
        <div ref={trackRef} class="ledger-track">
          <For each={items()}>
            {(ev, idxAccessor) => {
              const idx = () => idxAccessor();
              const isLast = () => idx() === items().length - 1;
              const isSelected = () => selectedId() !== null && ev.id === selectedId();

              return (
                <button
                  type="button"
                  data-ledger-id={ev.id}
                  aria-pressed={isSelected()}
                  class={`ledger-row tone-${ev.level} ${isLast() ? 'is-latest' : ''} ${isSelected() ? 'is-selected' : ''}`}
                  onClick={(e) => handleSelectItem(ev, idx(), e.currentTarget)}
                >
                  <div class="ledger-body">
                    <span class="ledger-title">
                      <Show when={isLast() && props.livePulseTone}>
                        {(() => {
                          const dotTone =
                            ev.level === 'error'
                              ? 'bad'
                              : ev.level === 'warn'
                                ? 'warn'
                                : ev.level === 'accent'
                                  ? 'acc'
                                  : ev.level === 'ok'
                                    ? 'ok'
                                    : props.livePulseTone;
                          return <span class={`ledger-live-dot pulse-${dotTone}`} aria-hidden="true" />;
                        })()}
                      </Show>
                      {ev.title}
                    </span>
                    <span class="ledger-detail">{liveDetailFor(ev, isLast())}</span>
                    <Show when={isLast() && props.activityTone}>
                      <div class={`ledger-activity-track activity-${props.activityTone}`} aria-hidden="true">
                        <div class="ledger-activity-bar" />
                      </div>
                    </Show>
                  </div>
                  <Show when={ev.ts}>
                    <span class="ledger-ts mono">{ev.ts}</span>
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
