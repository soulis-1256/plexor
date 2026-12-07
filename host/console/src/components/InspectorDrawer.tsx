import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { Check, Trash2, Upload, X } from 'lucide-solid';
import { formatHex32 } from '../api';
import type { ConsoleSnapshot, MetaCopy, SerialLine } from '../types';

interface InspectorDrawerProps {
  open: boolean;
  state: ConsoleSnapshot;
  serialLines: SerialLine[];
  busy: boolean;
  onClose: () => void;
  onClearSerial: () => void;
  onUpload: (file: File, reboot: boolean) => Promise<string>;
}

type InspectorTab = 'serial' | 'metadata' | 'upload';
type SerialFilter = 'all' | 'uefi' | 'verify' | 'fault';

const GPT_LAYOUT = [
  { name: 'ESP', size: '64 MiB', fs: 'FAT32 (RO)', role: 'UEFI switcher only — 0 writes during OTA' },
  { name: 'QGUARD_META', size: '1 MiB', fs: 'Raw ping-pong', role: 'Copy 0 (0x0000) & Copy 1 (0x1000) + CRC32' },
  { name: 'IFS_A', size: '16 MiB', fs: 'Raw PE32+', role: 'Slot A boot kernel & initramfs' },
  { name: 'IFS_B', size: '16 MiB', fs: 'Raw PE32+', role: 'Slot B boot kernel & initramfs' },
  { name: 'ROOT_A', size: '32 MiB', fs: 'QNX6', role: 'Slot A immutable /system root' },
  { name: 'ROOT_B', size: '32 MiB', fs: 'QNX6', role: 'Slot B immutable /system root' },
  { name: 'DATA', size: '32 MiB', fs: 'QNX6', role: 'Persistent shared /data partition' },
];

export function InspectorDrawer(props: InspectorDrawerProps) {
  const [tab, setTab] = createSignal<InspectorTab>('serial');
  const [filter, setFilter] = createSignal<SerialFilter>('all');
  const [autoScroll, setAutoScroll] = createSignal(true);
  const [uploadReboot, setUploadReboot] = createSignal(true);
  const [uploadMsg, setUploadMsg] = createSignal<string | null>(null);
  const [mounted, setMounted] = createSignal(false);
  const [visible, setVisible] = createSignal(false);
  let serialViewport: HTMLDivElement | undefined;
  let fileInput: HTMLInputElement | undefined;
  let closeTimer: number | undefined;
  let enterRaf1 = 0;
  let enterRaf2 = 0;

  createEffect(() => {
    const isOpen = props.open;
    if (closeTimer !== undefined) {
      window.clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (enterRaf1) {
      cancelAnimationFrame(enterRaf1);
      enterRaf1 = 0;
    }
    if (enterRaf2) {
      cancelAnimationFrame(enterRaf2);
      enterRaf2 = 0;
    }

    if (isOpen) {
      setMounted(true);
      // Two frames ensure initial off-screen transform is painted before sliding in
      enterRaf1 = requestAnimationFrame(() => {
        enterRaf1 = 0;
        enterRaf2 = requestAnimationFrame(() => {
          enterRaf2 = 0;
          setVisible(true);
        });
      });
    } else if (mounted()) {
      setVisible(false);
      closeTimer = window.setTimeout(() => {
        closeTimer = undefined;
        setMounted(false);
      }, 280);
    }
  });

  onMount(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && props.open) props.onClose();
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      window.removeEventListener('keydown', onKey);
      if (closeTimer !== undefined) window.clearTimeout(closeTimer);
      if (enterRaf1) cancelAnimationFrame(enterRaf1);
      if (enterRaf2) cancelAnimationFrame(enterRaf2);
    });
  });

  const filteredLines = () => {
    const f = filter();
    if (f === 'all') return props.serialLines;
    return props.serialLines.filter((ln) => ln.tag === f);
  };

  createEffect(() => {
    const _len = filteredLines().length;
    if (mounted() && props.open && tab() === 'serial' && autoScroll() && _len >= 0) {
      requestAnimationFrame(() => {
        if (serialViewport) serialViewport.scrollTop = serialViewport.scrollHeight;
      });
    }
  });

  const meta = () => props.state.target?.meta ?? props.state.disk_meta;
  const copy0 = (): MetaCopy | undefined => meta()?.copies?.find((c) => c.index === 0);
  const copy1 = (): MetaCopy | undefined => meta()?.copies?.find((c) => c.index === 1);
  const activeCopy = () => meta()?.active_copy ?? -1;

  const triggerUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploadMsg(`Uploading ${file.name}...`);
    const result = await props.onUpload(file, uploadReboot());
    setUploadMsg(result);
    if (fileInput) fileInput.value = '';
  };

  return (
    <Show when={mounted()}>
      <div
        class={`drawer-backdrop ${visible() ? 'is-visible' : ''}`}
        onClick={props.onClose}
        aria-hidden="true"
      />
      <aside
        class={`inspector-drawer ${visible() ? 'is-visible' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="Technical Inspector"
        aria-hidden={!visible()}
      >
        <div class="drawer-header">
          <div>
            <h2 class="drawer-title">Technical Inspector</h2>
            <p class="drawer-sub">Live QEMU UART output, raw GPT ping-pong metadata &amp; custom bundle upload</p>
          </div>
          <button type="button" class="drawer-close" onClick={props.onClose} aria-label="Close Inspector">
            <X size={16} />
          </button>
        </div>

        <div class="drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab() === 'serial'}
            class={`drawer-tab ${tab() === 'serial' ? 'is-active' : ''}`}
            onClick={() => setTab('serial')}
          >
            Live Serial ({props.serialLines.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab() === 'metadata'}
            class={`drawer-tab ${tab() === 'metadata' ? 'is-active' : ''}`}
            onClick={() => setTab('metadata')}
          >
            Disk &amp; Metadata
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab() === 'upload'}
            class={`drawer-tab ${tab() === 'upload' ? 'is-active' : ''}`}
            onClick={() => setTab('upload')}
          >
            Upload .qgb &amp; Events
          </button>
        </div>

        <div class="drawer-body">
          <Show when={tab() === 'serial'}>
            <div class="serial-toolbar">
              <div class="filter-group">
                {(['all', 'uefi', 'verify', 'fault'] as const).map((f) => (
                  <button
                    type="button"
                    class={`filter-pill ${filter() === f ? 'is-active' : ''}`}
                    onClick={() => setFilter(f)}
                  >
                    {f === 'all' ? 'All' : f === 'uefi' ? 'UEFI' : f === 'verify' ? 'Verify' : 'Faults'}
                  </button>
                ))}
              </div>
              <div class="serial-tools">
                <label class="native-toggle">
                  <input
                    type="checkbox"
                    class="toggle-input"
                    checked={autoScroll()}
                    onChange={(e) => setAutoScroll(e.currentTarget.checked)}
                  />
                  <span class="toggle-track" aria-hidden="true" />
                  <span>Follow</span>
                </label>
                <button type="button" class="mini-btn" onClick={props.onClearSerial}>
                  <Trash2 size={12} />
                  <span>Clear</span>
                </button>
              </div>
            </div>

            <div class="serial-viewport" ref={serialViewport}>
              <For each={filteredLines()}>
                {(line) => (
                  <div class={`serial-line tag-${line.tag}`}>
                    <span class="serial-ts">{line.ts}</span>
                    <span class="serial-txt">{line.text}</span>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <Show when={tab() === 'metadata'}>
            <div class="meta-scroll">
              <section class="insp-section">
                <div class="insp-section-head">
                  <h3>Ping-Pong Boot Metadata (QGUARD_META)</h3>
                  <span class="insp-mono">
                    {props.state.target ? 'Live QNX target' : 'Offline raw GPT read'}
                  </span>
                </div>

                <table class="meta-table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th class={activeCopy() === 0 ? 'col-active' : ''}>
                        Copy 0 (0x0000) {activeCopy() === 0 ? '· ACTIVE' : ''}
                      </th>
                      <th class={activeCopy() === 1 ? 'col-active' : ''}>
                        Copy 1 (0x1000) {activeCopy() === 1 ? '· ACTIVE' : ''}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Sequence</td>
                      <td class="mono">{copy0()?.seq ?? '—'}</td>
                      <td class="mono">{copy1()?.seq ?? '—'}</td>
                    </tr>
                    <tr>
                      <td>Active / Pending</td>
                      <td class="mono">
                        {(() => {
                          const c = copy0();
                          return c ? `${c.active_slot} / ${c.pending_slot}` : '—';
                        })()}
                      </td>
                      <td class="mono">
                        {(() => {
                          const c = copy1();
                          return c ? `${c.active_slot} / ${c.pending_slot}` : '—';
                        })()}
                      </td>
                    </tr>
                    <tr>
                      <td>Boot State</td>
                      <td class="mono">{copy0()?.state ?? '—'}</td>
                      <td class="mono">{copy1()?.state ?? '—'}</td>
                    </tr>
                    <tr>
                      <td>Min Epoch / Rollbacks</td>
                      <td class="mono">
                        {(() => {
                          const c = copy0();
                          return c ? `${c.min_epoch} / ${c.rollback_count}` : '—';
                        })()}
                      </td>
                      <td class="mono">
                        {(() => {
                          const c = copy1();
                          return c ? `${c.min_epoch} / ${c.rollback_count}` : '—';
                        })()}
                      </td>
                    </tr>
                    <tr>
                      <td>CRC32</td>
                      <td class="mono">{(() => { const c = copy0(); return c ? formatHex32(c.crc32) : '—'; })()}</td>
                      <td class="mono">{(() => { const c = copy1(); return c ? formatHex32(c.crc32) : '—'; })()}</td>
                    </tr>
                  </tbody>
                </table>
              </section>

              <section class="insp-section">
                <div class="insp-section-head">
                  <h3>Last Post-Boot Verification Checks (qguard-verify)</h3>
                  <span class="insp-mono">{props.state.boot_pipeline.checks.length} checks</span>
                </div>
                <Show
                  when={props.state.boot_pipeline.checks.length > 0}
                  fallback={<p class="insp-empty">Verification checks populate during trial boot.</p>}
                >
                  <div class="checks-list">
                    <For each={props.state.boot_pipeline.checks}>
                      {(chk) => (
                        <div class={`chk-row chk-${chk.status}`}>
                          <span class="mono">{chk.name}</span>
                          <span class="chk-pill">
                            {chk.status === 'pass' ? <Check size={12} /> : <X size={12} />}
                            {chk.status.toUpperCase()}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </section>

              <section class="insp-section">
                <div class="insp-section-head">
                  <h3>7-Partition Raw GPT Layout (194 MiB)</h3>
                  <span class="insp-mono">1 MiB aligned</span>
                </div>
                <table class="meta-table">
                  <thead>
                    <tr>
                      <th>Partition</th>
                      <th>Size</th>
                      <th>Format</th>
                      <th>Purpose</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={GPT_LAYOUT}>
                      {(p) => (
                        <tr>
                          <td class="mono">{p.name}</td>
                          <td class="mono">{p.size}</td>
                          <td class="mono">{p.fs}</td>
                          <td>{p.role}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </section>
            </div>
          </Show>

          <Show when={tab() === 'upload'}>
            <div class="meta-scroll">
              <section class="insp-section">
                <div class="insp-section-head">
                  <h3>Upload Custom Signed .qgb Bundle</h3>
                  <span class="insp-mono">POST /api/ota/upload</span>
                </div>
                <p class="insp-desc">
                  Push any Ed25519-signed QGuard bundle directly to the live QNX target over HTTP.
                </p>
                <div class="upload-row">
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".qgb"
                    class="hidden-file"
                    onChange={(e) => void triggerUpload(e.currentTarget.files?.[0])}
                  />
                  <button
                    type="button"
                    class="upload-btn"
                    disabled={props.busy || !props.state.vm.agent_reachable}
                    onClick={() => fileInput?.click()}
                  >
                    <Upload size={14} />
                    <span>Choose .qgb File</span>
                  </button>
                  <label class="native-toggle">
                    <input
                      type="checkbox"
                      class="toggle-input"
                      checked={uploadReboot()}
                      onChange={(e) => setUploadReboot(e.currentTarget.checked)}
                    />
                    <span class="toggle-track" aria-hidden="true" />
                    <span>Reboot after staging</span>
                  </label>
                </div>
                <Show when={uploadMsg()}>
                  <div class="upload-msg">{uploadMsg()}</div>
                </Show>
              </section>

              <section class="insp-section">
                <div class="insp-section-head">
                  <h3>Event Log</h3>
                  <span class="insp-mono">{props.state.events.length} events</span>
                </div>
                <div class="events-list">
                  <For each={[...props.state.events].reverse()}>
                    {(ev) => (
                      <div class={`event-row ev-${ev.level}`}>
                        <span class="mono event-ts">{ev.ts}</span>
                        <span class="event-title">{ev.title}</span>
                        <span class="event-detail">{ev.detail}</span>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </div>
          </Show>
        </div>
      </aside>
    </Show>
  );
}
