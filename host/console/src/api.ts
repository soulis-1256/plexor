import type { ConsoleSnapshot, SerialLine } from './types';

export interface ApiResponse {
  ok: boolean;
  error?: string;
  message?: string;
  http_status?: number;
  response?: Record<string, unknown>;
}

async function postJson(url: string, body?: Record<string, unknown>): Promise<ApiResponse> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : '{}',
  });
  const data = (await res.json()) as ApiResponse;
  if (!res.ok && !data.error) {
    return { ...data, ok: false, error: `HTTP ${res.status}` };
  }
  return data;
}

export async function fetchState(): Promise<ConsoleSnapshot> {
  const res = await fetch('/api/state');
  if (!res.ok) {
    throw new Error(`Failed to fetch state: HTTP ${res.status}`);
  }
  return (await res.json()) as ConsoleSnapshot;
}

export function vmBoot(): Promise<ApiResponse> {
  return postJson('/api/vm/boot');
}

export function vmResetDisk(): Promise<ApiResponse> {
  return postJson('/api/vm/reset-disk');
}

export function otaReboot(): Promise<ApiResponse> {
  return postJson('/api/ota/reboot');
}

export interface PushBundleOptions {
  bundle_id: string;
  reboot: boolean;
  tamper?: 'none' | 'signature' | 'payload';
  cut_power_at_mb?: number | null;
  pace?: boolean;
}

export function pushBundle(opts: PushBundleOptions): Promise<ApiResponse> {
  return postJson('/api/ota/push', {
    bundle_id: opts.bundle_id,
    reboot: opts.reboot,
    tamper: opts.tamper ?? 'none',
    cut_power_at_mb: opts.cut_power_at_mb ?? null,
    pace: opts.pace ?? true,
  });
}

export async function uploadCustomBundle(file: File, reboot: boolean): Promise<ApiResponse> {
  const res = await fetch(`/api/ota/upload?reboot=${reboot ? '1' : '0'}&name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  return (await res.json()) as ApiResponse;
}

export interface StreamHandlers {
  onOpen: () => void;
  onError: () => void;
  onState: (snapshot: ConsoleSnapshot) => void;
  onSerialBatch: (lines: SerialLine[]) => void;
  onSerialReset: () => void;
}

export function connectEventStream(handlers: StreamHandlers): () => void {
  let es: EventSource | null = null;
  let reconnectTimer: number | undefined;
  let closed = false;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== undefined) return;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      open();
    }, 1500);
  };

  const open = () => {
    if (closed) return;
    if (es) {
      es.close();
      es = null;
    }
    const src = new EventSource('/api/events');
    es = src;

    src.onopen = () => handlers.onOpen();
    src.onerror = () => {
      handlers.onError();
      // Force a fresh stream instead of staying stuck on a closed dev-proxy socket
      if (es === src) {
        src.close();
        es = null;
        scheduleReconnect();
      }
    };

    src.addEventListener('state', (ev) => {
      handlers.onOpen();
      try {
        const snapshot = JSON.parse((ev as MessageEvent).data) as ConsoleSnapshot;
        handlers.onState(snapshot);
      } catch {
        /* ignore malformed frame */
      }
    });

    src.addEventListener('serial', (ev) => {
      handlers.onOpen();
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as { lines?: SerialLine[]; line?: SerialLine };
        if (payload.lines && payload.lines.length > 0) {
          handlers.onSerialBatch(payload.lines);
        } else if (payload.line) {
          handlers.onSerialBatch([payload.line]);
        }
      } catch {
        /* ignore malformed frame */
      }
    });

    src.addEventListener('serial_reset', () => {
      handlers.onSerialReset();
    });
  };

  open();

  return () => {
    closed = true;
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (es) {
      es.close();
      es = null;
    }
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatHex32(val: number): string {
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(8, '0');
}
