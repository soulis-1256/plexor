export type SlotName = 'A' | 'B';
export type BootStateName = 'CONFIRMED' | 'TRIAL' | 'ROLLBACK' | 'UNKNOWN';
export type VmPowerState = 'off' | 'booting' | 'running' | 'power_cut';
export type BootStageName =
  | 'idle'
  | 'ovmf'
  | 'uefi'
  | 'wdt_armed'
  | 'kernel'
  | 'network'
  | 'verify'
  | 'committed'
  | 'rollback'
  | 'hang_or_fail'
  | 'power_cut';

export interface MetaCopy {
  index: number;
  valid: boolean;
  seq: number;
  active_slot: SlotName | '?';
  pending_slot: SlotName | '?';
  state: BootStateName;
  tries_left: number;
  rollback_count: number;
  min_epoch: number;
  crc32: number;
}

export interface MetaState {
  meta_lba: number;
  active_copy: number;
  seq: number;
  active_slot: SlotName | '?';
  pending_slot: SlotName | '?';
  state: BootStateName;
  tries_left: number;
  wdt_timeout_sec: number;
  rollback_count: number;
  last_boot_flags: number;
  min_epoch: number;
  slot_a_epoch: number;
  slot_b_epoch: number;
  slot_a_ifs_size: number;
  slot_b_ifs_size: number;
  copies: MetaCopy[];
}

export interface WatchdogState {
  available: boolean;
  driver?: string;
  enabled?: boolean;
  locked?: boolean;
  reboot_enabled?: boolean;
  prev_wdt_reset?: boolean;
}

export interface TargetOtaState {
  in_progress: boolean;
  bytes_written: number;
  total_bytes: number;
  last_result: string;
  last_version: string;
}

export interface TargetStatus {
  running_slot: SlotName;
  version: string;
  build: string;
  ota: TargetOtaState;
  meta: MetaState;
  watchdog: WatchdogState;
}

export interface VerifyCheck {
  name: string;
  status: 'pass' | 'fail';
}

export interface BootPipelineState {
  stage: BootStageName;
  booting_slot: SlotName | null;
  boot_mode: BootStateName | null;
  wdt_armed: boolean;
  wdt_window_sec: number;
  wdt_armed_at_ms: number | null;
  wdt_reset_seen: boolean;
  rollback_triggered: boolean;
  checks: VerifyCheck[];
}

export interface DiskStainState {
  slot: SlotName | null;
  bytes_written: number;
  total_bytes: number;
  ifs_size: number;
  root_size: number;
  ts: string | null;
}

export interface BundleDescriptor {
  id: string;
  filename: string;
  label: string;
  description: string;
  category: 'release' | 'fault';
  version: string;
  epoch: number;
  tries: number;
  wdt_sec: number;
  ifs_size: number;
  root_size: number;
  total_size: number;
  ifs_sha256: string;
  exists: boolean;
}

export interface TransferState {
  active: boolean;
  label: string;
  bundle_id: string;
  target_slot: SlotName | '';
  phase: string;
  bytes_sent: number;
  bytes_written: number;
  total_bytes: number;
  ifs_size: number;
  root_size: number;
  cut_power_at_mb: number | null;
  last_http_status: number | null;
  last_message: string;
}

export interface AuditEvent {
  id: number;
  ts: string;
  level: 'info' | 'ok' | 'warn' | 'error' | 'accent';
  title: string;
  detail: string;
}

export interface RejectionStamp {
  id: number;
  code: number;
  title: string;
  detail: string;
}

export interface SerialLine {
  id: number;
  ts: string;
  tag: 'uefi' | 'qnx' | 'verify' | 'fault' | 'console' | 'plain';
  text: string;
}

export interface ConsoleSnapshot {
  vm: {
    state: VmPowerState;
    pid: number | null;
    port: number | null;
    disk_path: string;
    boot_count: number;
    power_cut_count: number;
    last_transition_ts: string | null;
    agent_reachable: boolean;
  };
  target: TargetStatus | null;
  disk_meta: MetaState | null;
  transfer: TransferState;
  boot_pipeline: BootPipelineState;
  disk_stain: DiskStainState;
  bundles: BundleDescriptor[];
  events: AuditEvent[];
  server_now_ms: number;
}
