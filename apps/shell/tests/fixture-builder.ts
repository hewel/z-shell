import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { SHELL_DEFAULT_SCHEME } from "../src/theme.ts";

export const DEFAULT_FIXTURE_BAR_SETTINGS = {
  position: "top",
  style: "docked",
  gaps: 14,
  edge_overrides: { top: null, right: null, bottom: null, left: null },
  launcher_enabled: true,
  dock_enabled: true,
  clock_24h: true,
  clock_seconds: false,
} as const;

export const LIGHT_FIXTURE_SCHEME = Object.freeze({
  surface: "#F9F9FF",
  surface_dim: "#D9DAE0",
  surface_bright: "#F9F9FF",
  surface_container_lowest: "#FFFFFF",
  surface_container_low: "#F3F3FA",
  surface_container: "#EDEDF4",
  surface_container_high: "#E7E8EE",
  surface_container_highest: "#E1E2E9",
  on_surface: "#191C20",
  on_surface_variant: "#43474E",
  inverse_surface: "#2E3036",
  inverse_on_surface: "#F0F0F7",
  outline: "#74777F",
  outline_variant: "#C3C6CF",
  scrim: "#000000",
  primary: "#3C6090",
  on_primary: "#FFFFFF",
  primary_container: "#D4E3FF",
  on_primary_container: "#224876",
  secondary: "#545F71",
  on_secondary: "#FFFFFF",
  secondary_container: "#D8E3F8",
  on_secondary_container: "#3D4758",
  tertiary: "#6D5677",
  on_tertiary: "#FFFFFF",
  tertiary_container: "#F6D9FF",
  on_tertiary_container: "#543F5E",
  error: "#BA1A1A",
  on_error: "#FFFFFF",
  error_container: "#FFDAD6",
  on_error_container: "#93000A",
});

export const SHELL_TOPIC_ORDER = [
  "theme",
  "settings",
  "wallpaper",
  "wayland.outputs",
  "wayland.workspaces",
  "wayland.windows",
  "desktop.media",
  "desktop.tray",
  "desktop.notifications",
  "desktop.ime",
  "system.audio",
  "system.privacy",
  "system.network",
  "system.bluetooth",
  "system.power",
  "clipboard",
  "system.brightness",
  "system.telemetry",
  "system.user",
  "session.idle",
  "desktop.apps",
  "desktop.ime.panel",
  "session.lock",
  "session.polkit",
] as const;

type ShellTopic = (typeof SHELL_TOPIC_ORDER)[number];

export interface FixtureCommandExpectation {
  readonly socket?: "public" | "host";
  readonly id?: number;
  readonly name: string;
  readonly payload?: unknown;
  readonly args?: readonly string[];
  readonly atMs: number;
  readonly result?: unknown;
}

export function emptyThemeList(atMs: number): FixtureCommandExpectation {
  return {
    name: "theme.list",
    payload: {},
    atMs,
    result: { data: { themes: [], search_dirs: [] } },
  };
}

export interface FixtureTopicUpdate {
  readonly topic: ShellTopic | "plugins" | (string & {});
  readonly topicInstanceId?: number;
  readonly atMs: number;
  readonly revision: number;
  readonly sourceBaseline?: boolean;
  readonly data: unknown;
}

export type FixtureExtraTopicSubscription = {
  readonly topic: string;
  readonly id: number;
  readonly atMs: number;
} & (
  | { readonly topicInstanceId?: number; readonly revision?: number; readonly data: unknown }
  | { readonly error: { readonly code: string; readonly message: string } }
);

export interface FixtureTopicUnsubscribe {
  readonly topic: string;
  readonly id: number;
  readonly atMs: number;
}

export interface FixtureMediaSocketOptions {
  readonly ticket?: string;
  readonly helloAtMs?: number;
  readonly maxImageBytes?: number;
  readonly send?: readonly string[];
  readonly events?: readonly Record<string, unknown>[];
}

export interface ShellPreviewFixtureOptions {
  readonly id?: string;
  readonly waylandDisplay?: string;
  readonly xdgRuntimeDir?: string;
  readonly initialTopics?: Partial<Record<ShellTopic, unknown>>;
  readonly initialTopicAtMs?: Partial<Record<ShellTopic, number>>;
  readonly topicUpdates?: readonly FixtureTopicUpdate[];
  readonly publicTopicSubscriptions?: readonly FixtureExtraTopicSubscription[];
  readonly publicTopicUnsubscribes?: readonly FixtureTopicUnsubscribe[];
  readonly commands?: readonly FixtureCommandExpectation[];
  readonly images?: {
    readonly files?: Readonly<Record<string, string>>;
    readonly filesBase64?: Readonly<Record<string, string>>;
    readonly blobs?: Readonly<Record<string, string>>;
  };
  readonly extraPublicSends?: readonly string[];
  readonly extraPublicEvents?: readonly Record<string, unknown>[];
  readonly extraHostSends?: readonly string[];
  readonly extraHostEvents?: readonly Record<string, unknown>[];
  readonly mediaSocket?: FixtureMediaSocketOptions;
  readonly sessionLock?: { readonly outcome: "locked" | "finished" };
  readonly expectHostRegister?: boolean;
  readonly hostRegisterAtMs?: number;
}

const DAEMON_INSTANCE_ID = "preview-daemon";
export const INITIAL_SNAPSHOT_AT_MS = 20;

export const makeSampleThemeSnapshot = (primaryHex = "#7CD4FF") => ({
  scheme: { ...SHELL_DEFAULT_SCHEME, primary: primaryHex },
  dark: true,
  variant: "tonal",
  backend: "builtin",
  last_error: null,
});

export const makeLightTheme = (seed = "#1976D2") => ({
  mode: "light",
  variant: "tonal",
  dark: false,
  seed,
  scheme: LIGHT_FIXTURE_SCHEME,
});

export const makeMonitor = (
  id = "dp-1",
  name = "DP-1",
  width = 1440,
  height = 900,
  extra: Record<string, unknown> = {},
) => ({ id, name, x: 0, y: 0, width, height, scale: 1, refreshRateMilliHz: 60000, ...extra });

export const makeOutput = (
  outputInstanceId = 1,
  name = "DP-1",
  width = 1440,
  height = 900,
  extra: Record<string, unknown> = {},
) => ({
  output_instance_id: outputInstanceId,
  name,
  description: name,
  make: "Test",
  model: `${width}x${height}`,
  x: 0,
  y: 0,
  width,
  height,
  mode_width: width,
  mode_height: height,
  refresh_mhz: 60000,
  scale: 1,
  physical_width_mm: null,
  physical_height_mm: null,
  ...extra,
});

export const makeOutputsTopic = (...outputs: readonly Record<string, unknown>[]) => ({
  capability: "connected",
  outputs,
});

export function makeWorkspacesTopic(
  specs: readonly {
    readonly id: number;
    readonly name?: string;
    readonly idStr?: string | null;
    readonly groupId?: number | null;
    readonly coordinates?: readonly number[];
    readonly active?: boolean;
    readonly urgent?: boolean;
  }[],
  groups: readonly {
    readonly group_id: number;
    readonly output_instance_ids: readonly number[];
  }[] = [{ group_id: 1, output_instance_ids: [1] }],
) {
  return {
    capability: "connected",
    groups,
    workspaces: specs.map((s) => ({
      workspace_id: s.id,
      group_id: s.groupId !== undefined ? s.groupId : (groups[0]?.group_id ?? null),
      name: s.name ?? String(s.id),
      id_str: s.idStr !== undefined ? s.idStr : String(s.id),
      coordinates: s.coordinates ?? [s.id],
      active: s.active ?? false,
      urgent: s.urgent ?? false,
      hidden: false,
      capabilities: ["activate"],
    })),
  };
}

export const makeWindow = (
  windowId: number,
  appId: string,
  title: string,
  extra: Record<string, unknown> = {},
) => ({
  window_id: windowId,
  app_id: appId,
  title,
  activated: false,
  minimized: false,
  maximized: false,
  fullscreen: false,
  output_instance_ids: [1],
  ...extra,
});

export const makeSampleSettingsSnapshot = () => ({
  general: { offline_mode: false, log_level: "info" },
  bar: DEFAULT_FIXTURE_BAR_SETTINGS,
  theme: {
    mode: "dark",
    variant: "tonal",
    seed_color: null,
    backend: "builtin",
    gtk_linking: false,
    backdrop_blur: false,
  },
  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
  polkit: { enabled: true },
  wallpaper: { directories: [], fit: "cover", sync_theme: true, slideshow_seconds: 300 },
  clipboard: { persist_history: true, max_entries: 100 },
  notifications: { persist_history: true, max_entries: 100 },
  pre_action_fade_seconds: 0,
  configured_plugins: [],
});

export function makeSettings(overrides: Record<string, unknown> = {}) {
  const base = makeSampleSettingsSnapshot();
  const merge = (k: keyof typeof base) =>
    overrides[k] && typeof base[k] === "object"
      ? { ...(base[k] as Record<string, unknown>), ...(overrides[k] as Record<string, unknown>) }
      : base[k];
  return {
    ...base,
    ...overrides,
    general: merge("general"),
    bar: merge("bar"),
    theme: merge("theme"),
    ime: merge("ime"),
    wallpaper: merge("wallpaper"),
    clipboard: merge("clipboard"),
    notifications: merge("notifications"),
  };
}

export const makeNotification = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  revision: 1,
  app_name: "System",
  summary: `Notification ${id}`,
  body: `Notification body ${id}`,
  icon: null,
  attachment: null,
  actions: [],
  urgency: 1,
  ...overrides,
});

export const makeBlobHandle = (
  token: string,
  byteLen: number,
  dimensions?: { readonly width: number; readonly height: number },
  mime = "image/png",
) => ({
  kind: "blob_handle",
  token,
  mime,
  byte_len: byteLen,
  ...(dimensions ? { dimensions } : {}),
});

export const makeNotificationsTopic = (
  popups: readonly Record<string, unknown>[] = [],
  history: readonly Record<string, unknown>[] = [],
  extra: Record<string, unknown> = {},
) => ({
  available: true,
  dnd: false,
  locked: "unlocked",
  persistence: { mode: "encrypted" },
  history_count: history.length,
  popups,
  history,
  ...extra,
});

export const makeClipboardEntry = (
  id: number,
  preview: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  kind: "text",
  mime: "text/plain",
  preview,
  pinned: false,
  byte_len: preview.length,
  dimensions: null,
  media: null,
  ...extra,
});

export const makeClipboardTopic = (
  entries: readonly Record<string, unknown>[] = [],
  extra: Record<string, unknown> = {},
) => ({
  persistence: { mode: "encrypted" },
  transport: { status: "ready" },
  locked: "unlocked",
  entry_count: entries.length,
  entries,
  ...extra,
});

export const makeTrayMenuNode = (
  id: number,
  label: string | null,
  extra: Record<string, unknown> = {},
) => ({
  id,
  label,
  enabled: true,
  visible: true,
  separator: false,
  toggle_type: null,
  toggle_state: null,
  children: [],
  ...extra,
});

export const makeTrayItem = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  app_id: id,
  title: id,
  category: "ApplicationStatus",
  status: "Active",
  icon_name: id,
  item_is_menu: false,
  tooltip: null,
  icon: null,
  menu: null,
  ...overrides,
});

export function makeMediaPlayer(id = "spotify", overrides: Record<string, unknown> = {}) {
  const meta = (overrides.metadata ?? {}) as Record<string, unknown>;
  const caps = (overrides.capabilities ?? {}) as Record<string, unknown>;
  return {
    id,
    identity: id.charAt(0).toUpperCase() + id.slice(1),
    playback_status: "playing",
    position_us: 60_000_000,
    ...overrides,
    metadata: {
      track_id: `${id}-track`,
      title: "Ambient Flow",
      album: "Focus",
      artists: ["z-shell"],
      length_us: 240_000_000,
      ...meta,
    },
    capabilities: {
      can_control: true,
      can_play: true,
      can_pause: true,
      can_go_next: true,
      can_go_previous: true,
      can_seek: true,
      ...caps,
    },
  };
}

export const makeMediaTopic = (
  players: readonly Record<string, unknown>[],
  selectedPlayerId: string | null = (players[0]?.id as string | undefined) ?? null,
) => ({
  available: true,
  selected_player_id: selectedPlayerId,
  any_playing: players.some((p) => p.playback_status === "playing"),
  cover: null,
  players,
});

export const makeAudioSink = (
  index: number,
  name: string,
  description: string,
  volume = 0.65,
  extra: Record<string, unknown> = {},
) => ({
  index,
  name,
  description,
  channels: 2,
  volume,
  muted: false,
  ...extra,
});

export const makeAudioTopic = (volume = 0.65, overrides: Record<string, unknown> = {}) => ({
  availability: "available",
  default_sink: "sink-1",
  default_source: "source-1",
  sinks: [makeAudioSink(7, "sink-1", "Speakers", volume)],
  sources: [makeAudioSink(8, "source-1", "Microphone", 0.5, { channels: 1 })],
  sink_inputs: [],
  source_outputs: [],
  ...overrides,
});

export const makeWifiAp = (id: string, ssid: string, extra: Record<string, unknown> = {}) => ({
  id,
  ssid,
  strength: 82,
  secured: true,
  active: false,
  ...extra,
});

export function makeNetworkTopic(
  opts: {
    readonly activeSsid?: string | null;
    readonly activeApId?: string | null;
    readonly aps?: readonly Record<string, unknown>[];
    readonly wifi?: Record<string, unknown>;
    readonly ethernet?: readonly Record<string, unknown>[];
    readonly vpn?: readonly Record<string, unknown>[];
    readonly [key: string]: unknown;
  } = {},
) {
  const {
    activeSsid = "Studio-5G",
    activeApId = "ap-studio",
    aps,
    wifi,
    ethernet,
    vpn,
    ...rest
  } = opts;
  const access_points =
    aps ?? (activeSsid ? [makeWifiAp(activeApId ?? "ap-1", activeSsid, { active: true })] : []);
  return {
    available: true,
    connectivity: "full",
    ethernet: ethernet ?? [],
    vpn: vpn ?? [],
    wifi: {
      enabled: true,
      hardware_enabled: true,
      scanning: false,
      devices: [
        {
          id: "wlan0",
          interface: "wlan0",
          active_ap_id: activeApId,
          active_connection: activeSsid,
          access_points,
        },
      ],
      profiles: [],
      ...wifi,
    },
    ...rest,
  };
}

export const makeWallpaperCatalog = (
  names: readonly string[],
  dir = "/home/hewel/Pictures/Wallpapers",
) =>
  names.map((name, i) => ({
    id: `wp-${i + 1}`,
    name,
    source_path: `${dir}/${name}`,
    width: 2560,
    height: 1440,
    thumbnail: null,
  }));

export function makeWallpaperTopic(
  currentPath: string | null = null,
  catalogCount = 0,
  extra: Record<string, unknown> = {},
) {
  const current = currentPath
    ? { source_path: currentPath, media: null, width: 2560, height: 1440, fit: "cover" }
    : null;
  return {
    available: true,
    fit: "cover",
    sync_theme: true,
    slideshow_seconds: 300,
    catalog_count: catalogCount,
    current,
    per_output: {},
    last_error: null,
    ...extra,
  };
}

export const makeImeTopic = (extra: Record<string, unknown> = {}) => ({
  mode: "kimpanel",
  candidate_layout: "horizontal",
  switch_osd: false,
  available: true,
  enabled: true,
  active_im: null,
  properties: [],
  group_ims: [],
  exec_menu: null,
  ...extra,
});

export const makePowerTopic = (overrides: Record<string, unknown> = {}) => ({
  available: true,
  on_ac: false,
  battery: {
    percentage: 84,
    state: "discharging",
    time_to_empty_seconds: 15_000,
    time_to_full_seconds: null,
    energy_rate_watts: 12,
    capacity_percent: 96,
    charge_cycles: 95,
  },
  profiles: {
    available: true,
    active_profile: "balanced",
    profiles: ["performance", "balanced", "power-saver"],
  },
  ...overrides,
});

export const makeIdleRule = (
  name: string,
  action: string,
  timeoutSeconds: number,
  extra: Record<string, unknown> = {},
) => ({
  name,
  enabled: true,
  timeout_seconds: timeoutSeconds,
  locked_timeout_seconds: null,
  action,
  resume_command: null,
  pre_action_fade_seconds: 2,
  ...extra,
});

export const makeIdleTopic = (overrides: Record<string, unknown> = {}) => ({
  caffeine: false,
  media_playing: false,
  active_inhibitors: [],
  warning: null,
  rules: [],
  service_status: { status: "running" },
  ...overrides,
});

export const makeLockTopic = (
  phase: string,
  lockId: number | null,
  extra: Record<string, unknown> = {},
) => ({
  phase,
  lock_id: lockId,
  sleep_hold: false,
  host_connected: true,
  ui_session_generation: 1,
  last_error: null,
  ...extra,
});

export const makePolkitPrompt = (requestId: number, extra: Record<string, unknown> = {}) => ({
  request_id: requestId,
  action_id: "org.zshell.preview.authorize",
  message: "Authentication is required to change system settings.",
  icon_name: "system-lock-screen",
  details: { Vendor: "Shoji" },
  identities: [{ uid: 1000, username: "hewel" }],
  selected_uid: 1000,
  prompt: "Password:",
  echo_on: false,
  info_message: null,
  error_message: null,
  authenticating: false,
  ...extra,
});

export const makePolkitTopic = (active: Record<string, unknown> | null = null) => ({
  enabled: true,
  registered: true,
  locked_suppressed: false,
  last_error: null,
  active,
});

function expandCurveTo60(pattern: readonly (number | null)[], round = false): (number | null)[] {
  return Array.from({ length: 60 }, (_, i) => {
    const pos = (i / 59) * (pattern.length - 1);
    const a = pattern[Math.floor(pos)] ?? null;
    const b = pattern[Math.min(pattern.length - 1, Math.ceil(pos))] ?? null;
    if (a === null || b === null) return null;
    const val = a + (b - a) * (pos - Math.floor(pos));
    return round ? Math.round(val) : Math.round(val * 10) / 10;
  });
}

/** Rich hardware telemetry fixture with 60-slot 60s/5m/15m history curves (and a null gap in 15m). */
export function makeSampleTelemetrySnapshot(
  options: { readonly includeGpu?: boolean; readonly legacy?: boolean } = {},
) {
  const [GiB, MiB] = [1024 ** 3, 1024 ** 2];
  const base = {
    cpu_usage_percent: 24.0,
    memory: {
      total_bytes: 32 * GiB,
      available_bytes: Math.round(20.6 * GiB),
      used_bytes: Math.round(11.4 * GiB),
      ...(options.legacy
        ? {}
        : {
            cached_bytes: Math.round(4.1 * GiB),
            buffers_bytes: Math.round(0.4 * GiB),
            reclaimable_bytes: Math.round(0.6 * GiB),
          }),
    },
    temperatures: [
      { zone: 0, kind: "x86_pkg_temp", temperature_millicelsius: 52_000 },
      { zone: 1, kind: "battery", temperature_millicelsius: 31_000 },
    ],
  };
  if (options.legacy) return base;

  const includeGpu = options.includeGpu !== false;
  const [rxBps, txBps, sessionRx, sessionTx] = [
    Math.round(4.2 * MiB),
    310 * 1024,
    Math.round(1.8 * GiB),
    240 * MiB,
  ];
  const win = (
    bucket_seconds: number,
    latest_bucket_id: number,
    curves: readonly (readonly (number | null)[])[],
  ) => {
    const [cpu, mem, gpu, rx, tx, dr, dw] = curves;
    const netRx = expandCurveTo60(rx!, true);
    const netTx = expandCurveTo60(tx!, true);
    return {
      bucket_seconds,
      latest_bucket_id,
      cpu_percent: expandCurveTo60(cpu!),
      memory_percent: expandCurveTo60(mem!),
      ...(includeGpu ? { gpu_percent: expandCurveTo60(gpu!) } : {}),
      net_rx_bytes_per_sec: netRx,
      net_tx_bytes_per_sec: netTx,
      aggregate_net_rx_bytes_per_sec: netRx,
      aggregate_net_tx_bytes_per_sec: netTx,
      disk_read_bytes_per_sec: expandCurveTo60(dr!, true),
      disk_write_bytes_per_sec: expandCurveTo60(dw!, true),
    };
  };
  const iface = (name: string, up: boolean, rx: number, tx: number, sRx: number, sTx: number) => ({
    name,
    up,
    rx_bytes_per_sec: rx,
    tx_bytes_per_sec: tx,
    session_rx_bytes: sRx,
    session_tx_bytes: sTx,
  });
  const mnt = (
    mount_point: string,
    device: string,
    fs_type: string,
    tot: number,
    avail: number,
    used: number,
  ) => ({
    mount_point,
    device,
    fs_type,
    total_bytes: tot * GiB,
    available_bytes: avail * GiB,
    used_bytes: used * GiB,
  });
  const sensor = (label: string, category: string, source: string, mc: number) => ({
    label,
    category,
    source,
    temperature_millicelsius: mc,
  });

  return {
    ...base,
    poll_interval_ms: 1000,
    cpu: {
      core_count: 8,
      per_core_usage_percent: [48, 28, 62, 18, 42, 12, 24, 14],
      frequency_mhz: 3820,
      model_name: "AMD Ryzen 7 7840U w/ Radeon 780M Graphics",
      load_average: [1.42, 1.28, 1.05],
      uptime_seconds: 15_480,
    },
    swap: {
      total_bytes: 8 * GiB,
      free_bytes: Math.round(7.6 * GiB),
      used_bytes: Math.round(0.4 * GiB),
    },
    gpus: includeGpu
      ? [
          {
            id: "card0",
            name: "Radeon 780M",
            driver: "amdgpu",
            pci_slot: "0000:c1:00.0",
            utilization_percent: 18,
            vram_used_bytes: Math.round(2.1 * GiB),
            vram_total_bytes: 12 * GiB,
            temperature_millicelsius: 46_000,
            power_milliwatts: 14_200,
            clock_mhz: 1450,
          },
        ]
      : [],
    network: {
      active_interface: "enp4s0",
      rx_bytes_per_sec: rxBps,
      tx_bytes_per_sec: txBps,
      session_rx_bytes: sessionRx,
      session_tx_bytes: sessionTx,
      aggregate: {
        active_interface_count: 1,
        active_interfaces: ["enp4s0"],
        rx_bytes_per_sec: rxBps,
        tx_bytes_per_sec: txBps,
        session_rx_bytes: sessionRx,
        session_tx_bytes: sessionTx,
      },
      interfaces: [
        iface("enp4s0", true, rxBps, txBps, sessionRx, sessionTx),
        iface("wlan0", false, 0, 0, 12 * MiB, 4 * MiB),
      ],
    },
    storage: {
      read_bytes_per_sec: 48 * MiB,
      write_bytes_per_sec: 12 * MiB,
      mounts: [
        mnt("/", "nvme0n1p2", "btrfs", 866, 312, 554),
        mnt("/home", "nvme0n1p3", "ext4", 983, 580, 403),
      ],
    },
    sensors: [
      sensor("CPU", "cpu", "k10temp", 52_000),
      ...(includeGpu ? [sensor("GPU", "gpu", "amdgpu", 46_000)] : []),
      sensor("NVMe", "nvme", "nvme", 38_000),
      sensor("Battery", "battery", "BAT0", 31_000),
    ],
    history: {
      window_60s: win(1, 120, [
        [18, 21, 22, 24, 29, 31, 34, 32, 27, 25, 29, 31, 26, 24],
        [34, 34, 35, 35, 36, 36, 36, 36, 35, 36, 36, 36, 36, 36],
        [12, 14, 15, 18, 22, 19, 17, 18, 20, 18, 17, 16, 18, 18],
        [420e3, 950e3, 1.4e6, 2.8e6, 2.1e6, 3.6e6, 4.8e6, 3.9e6, 4.4e6, 3.2e6, 4.2e6],
        [120e3, 180e3, 220e3, 310e3, 260e3, 400e3, 350e3, 290e3, 330e3, 280e3, 310e3],
        [22e6, 36e6, 48e6, 32e6, 28e6, 44e6, 52e6, 48e6],
        [8e6, 12e6, 10e6, 14e6, 9e6, 11e6, 13e6, 12e6],
      ]),
      window_5m: win(5, 24, [
        [72, 78, 84, 88, 92, 95, 91, 86, 89, 94, 96, 90, 84, 88],
        [58, 60, 63, 66, 70, 74, 76, 75, 72, 71, 70, 68, 64, 62],
        [68, 72, 76, 80, 82, 78, 74, 79, 85, 81, 77, 74, 72, 70],
        [8.2e6, 9.1e6, 7.6e6, 8.8e6, 9.5e6, 8.4e6, 7.9e6, 9.2e6, 8.6e6, 8.1e6, 8.9e6],
        [1.2e6, 1.5e6, 1.8e6, 1.6e6, 1.9e6, 1.7e6, 1.4e6, 1.6e6, 1.5e6, 1.3e6, 1.4e6],
        [90e6, 110e6, 105e6, 98e6, 120e6, 115e6, 108e6, 102e6],
        [40e6, 48e6, 52e6, 46e6, 55e6, 50e6, 44e6, 42e6],
      ]),
      window_15m: win(15, 8, [
        [42, 46, 52, 48, null, null, 18, 22, 35, 60, 74, 68, 45, 24],
        [30, 32, 35, 38, null, null, 45, 48, 52, 50, 44, 40, 37, 36],
        [30, 34, 38, 36, null, null, 14, 16, 22, 28, 25, 20, 18, 18],
        [2e6, 3e6, null, null, 1e6, 4e6, 5e6, 3e6],
        [200e3, 300e3, null, null, 150e3, 320e3, 360e3, 310e3],
        [30e6, 40e6, null, null, 20e6, 50e6, 48e6, 44e6],
        [10e6, 14e6, null, null, 8e6, 12e6, 11e6, 12e6],
      ]),
    },
  };
}

function defaultTopicSnapshots(): Record<ShellTopic, unknown> {
  return {
    theme: makeSampleThemeSnapshot(),
    settings: makeSampleSettingsSnapshot(),
    wallpaper: makeWallpaperTopic(null, 0, { available: false }),
    "wayland.outputs": { capability: "disconnected", outputs: [] },
    "wayland.workspaces": { capability: "disconnected", groups: [], workspaces: [] },
    "wayland.windows": { capability: "disconnected", windows: [] },
    "desktop.apps": { available: true, count: 0, pinned_apps: [] },
    "desktop.media": {
      available: false,
      players: [],
      selected_player_id: null,
      any_playing: false,
      cover: null,
    },
    "desktop.tray": { available: false, items: [] },
    "desktop.notifications": makeNotificationsTopic([], [], { available: false }),
    "desktop.ime": makeImeTopic({
      mode: "disabled",
      candidate_layout: "auto",
      available: false,
      enabled: false,
    }),
    "desktop.ime.panel": {
      visible: false,
      aux: "",
      preedit: "",
      caret: 0,
      lookup_table: {
        labels: [],
        texts: [],
        attrs: [],
        has_prev: false,
        has_next: false,
        cursor: -1,
        layout: "auto",
      },
      spot_rect: null,
    },
    "system.audio": {
      availability: "unavailable",
      default_sink: null,
      default_source: null,
      sinks: [],
      sources: [],
      sink_inputs: [],
      source_outputs: [],
    },
    "system.privacy": {
      audio_capture: { state: "unknown" },
      camera: { state: "unknown" },
      screencast: { state: "unknown" },
    },
    "system.network": makeNetworkTopic({
      available: false,
      connectivity: "unknown",
      wifi: { enabled: false, hardware_enabled: false, scanning: false, devices: [], profiles: [] },
    }),
    "system.bluetooth": { available: false, adapters: [], devices: [] },
    "system.power": {
      available: false,
      on_ac: null,
      battery: null,
      profiles: { available: false, active_profile: null, profiles: [] },
    },
    clipboard: makeClipboardTopic(),
    "system.brightness": {
      available: true,
      devices: [
        { device: "intel_backlight", brightness: 760, max_brightness: 1000, controllable: true },
      ],
    },
    "system.telemetry": {
      cpu_usage_percent: 18,
      memory: { total_bytes: 34359738368, available_bytes: 22119081984, used_bytes: 12240656384 },
      temperatures: [{ zone: 0, kind: "x86_pkg_temp", temperature_millicelsius: 46000 }],
    },
    "system.user": { uid: 1000, username: "hewel", display_name: "hewel", avatar: null },
    "session.idle": makeIdleTopic(),
    "session.lock": makeLockTopic("unlocked", null),
    "session.polkit": makePolkitTopic(null),
  };
}

const msg = (atMs: number, value: unknown) => ({
  kind: "message",
  atMs,
  text: JSON.stringify(value),
});
const rpcReq = (id: number, method: string, params: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const cmdReq = (c: FixtureCommandExpectation, id: number) =>
  rpcReq(id, "command.invoke", {
    name: c.name,
    args: c.args ?? [],
    ...(c.payload === undefined ? {} : { payload: c.payload }),
  });
const cmdReply = (c: FixtureCommandExpectation, id: number) =>
  msg(c.atMs, { jsonrpc: "2.0", id, result: c.result ?? {} });
const sortEvents = <T extends Record<string, unknown>>(events: readonly T[]): T[] =>
  events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => Number(a.event.atMs) - Number(b.event.atMs) || a.index - b.index)
    .map(({ event }) => event);

export function buildShellPreviewFixture(options: ShellPreviewFixtureOptions = {}) {
  const waylandDisplay = options.waylandDisplay ?? "wayland-1";
  const xdgRuntimeDir = options.xdgRuntimeDir ?? "/zgui-preview-only/runtime";
  const homeDir = "/zgui-preview-only/home";
  const initialTopics = defaultTopicSnapshots();
  const commands = options.commands ?? [];
  const publicCommands = commands.filter((c) => (c.socket ?? "public") === "public");
  const hostCommands = commands.filter((c) => c.socket === "host");
  const expectHostRegister = options.expectHostRegister !== false;
  const mediaTicket =
    options.mediaSocket !== undefined
      ? (options.mediaSocket.ticket ?? "preview-media-ticket")
      : undefined;
  const hostRegisterCommand: FixtureCommandExpectation = {
    name: "host.session-register",
    args: [],
    payload: { ui_session_generation: 1 },
    atMs: options.hostRegisterAtMs ?? 2,
    ...(mediaTicket !== undefined ? { result: { data: { media_ticket: mediaTicket } } } : {}),
  };
  const publicCommandIds = publicCommands.map((c, i) => c.id ?? SHELL_TOPIC_ORDER.length + 2 + i);
  const hostCommandIds = hostCommands.map((c, i) => c.id ?? (expectHostRegister ? 3 : 2) + i);

  // Deliver initial snapshots at 20ms (past the first 60Hz frame) to avoid resize-pacing decline.
  const snapshotEvents = SHELL_TOPIC_ORDER.map((topic, index) => {
    const data =
      options.initialTopics && Object.hasOwn(options.initialTopics, topic)
        ? options.initialTopics[topic]
        : initialTopics[topic];
    return msg(options.initialTopicAtMs?.[topic] ?? INITIAL_SNAPSHOT_AT_MS, {
      jsonrpc: "2.0",
      id: index + 2,
      result: {
        daemon_instance_id: DAEMON_INSTANCE_ID,
        topic_instance_id: index + 1,
        topic,
        revision: 1,
        data,
      },
    });
  });

  const extraSubs = options.publicTopicSubscriptions ?? [];
  const extraUnsubs = options.publicTopicUnsubscribes ?? [];
  const updateEvents = (options.topicUpdates ?? []).map((u) => {
    const knownIndex = SHELL_TOPIC_ORDER.indexOf(u.topic as ShellTopic);
    return msg(u.atMs, {
      jsonrpc: "2.0",
      method: "topic.update",
      params: {
        daemon_instance_id: DAEMON_INSTANCE_ID,
        topic_instance_id:
          u.topicInstanceId ?? (knownIndex >= 0 ? knownIndex + 1 : SHELL_TOPIC_ORDER.length + 1),
        topic: u.topic,
        revision: u.revision,
        source_baseline: u.sourceBaseline ?? false,
        data: u.data,
      },
    });
  });

  const orderedPublicExtraSends = [
    ...extraSubs.map((s, order) => ({
      id: s.id,
      order,
      line: rpcReq(s.id, "topic.subscribe", { topic: s.topic }),
    })),
    ...extraUnsubs.map((u, order) => ({
      id: u.id,
      order: extraSubs.length + order,
      line: rpcReq(u.id, "topic.unsubscribe", { topic: u.topic }),
    })),
    ...publicCommands.map((c, i) => ({
      id: publicCommandIds[i]!,
      order: extraSubs.length + extraUnsubs.length + i,
      line: cmdReq(c, publicCommandIds[i]!),
    })),
  ]
    .sort((a, b) => a.id - b.id || a.order - b.order)
    .map((e) => e.line);

  const makeSocket = (
    name: string,
    client_name: string,
    client_id: number,
    role: string,
    send: readonly string[],
    events: readonly Record<string, unknown>[],
  ) => ({
    path: `${xdgRuntimeDir}/z-shell/${name}-${waylandDisplay}.sock`,
    framing: "line",
    send: [rpcReq(1, "bus.hello", { protocol_version: 1, client_name }), ...send],
    events: [
      msg(1, {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocol_version: 1,
          daemon_version: "0.1.0-preview",
          daemon_instance_id: DAEMON_INSTANCE_ID,
          client_id,
          role,
          media_dir: `${xdgRuntimeDir}/z-shell/media`,
        },
      }),
      ...sortEvents(events),
    ],
  });

  return {
    schemaVersion: 1,
    id: options.id ?? "z-shell-daemon",
    runtimeEnvironment: {
      xdgRuntimeDir,
      homeDir,
      xdgDataHome: `${homeDir}/.local/share`,
      waylandDisplay,
      namedSockets: { niri: "/zgui-preview-only/niri.sock" },
    },
    services: {
      sockets: [
        makeSocket(
          "bus",
          "z-shell-ui",
          1,
          "public",
          [
            ...SHELL_TOPIC_ORDER.map((topic, i) => rpcReq(i + 2, "topic.subscribe", { topic })),
            ...orderedPublicExtraSends,
            ...(options.extraPublicSends ?? []),
          ],
          [
            ...snapshotEvents,
            ...extraSubs.map((s) =>
              "error" in s
                ? msg(s.atMs, { jsonrpc: "2.0", id: s.id, error: s.error })
                : msg(s.atMs, {
                    jsonrpc: "2.0",
                    id: s.id,
                    result: {
                      daemon_instance_id: DAEMON_INSTANCE_ID,
                      topic_instance_id: s.topicInstanceId ?? SHELL_TOPIC_ORDER.length + 1,
                      topic: s.topic,
                      revision: s.revision ?? 1,
                      data: s.data,
                    },
                  }),
            ),
            ...extraUnsubs.map((u) => msg(u.atMs, { jsonrpc: "2.0", id: u.id, result: {} })),
            ...updateEvents,
            ...publicCommands.map((c, i) => cmdReply(c, publicCommandIds[i]!)),
            ...(options.extraPublicEvents ?? []),
          ],
        ),
        makeSocket(
          "host",
          "z-shell-host",
          2,
          "privileged_host",
          [
            ...(expectHostRegister ? [cmdReq(hostRegisterCommand, 2)] : []),
            ...hostCommands.map((c, i) => cmdReq(c, hostCommandIds[i]!)),
            ...(options.extraHostSends ?? []),
          ],
          [
            ...(expectHostRegister ? [cmdReply(hostRegisterCommand, 2)] : []),
            ...hostCommands.map((c, i) => cmdReply(c, hostCommandIds[i]!)),
            ...(options.extraHostEvents ?? []),
          ],
        ),
        ...(options.mediaSocket !== undefined && mediaTicket !== undefined
          ? [
              {
                path: `${xdgRuntimeDir}/z-shell/media-${waylandDisplay}.sock`,
                framing: "length",
                send: [
                  JSON.stringify({
                    type: "hello",
                    protocol_version: 1,
                    ticket: mediaTicket,
                  }),
                  ...(options.mediaSocket.send ?? []),
                ],
                events: [
                  msg(options.mediaSocket.helloAtMs ?? (options.hostRegisterAtMs ?? 2) + 2, {
                    type: "hello_ok",
                    protocol_version: 1,
                    daemon_instance_id: DAEMON_INSTANCE_ID,
                    max_image_bytes: options.mediaSocket.maxImageBytes ?? 2 * 1024 * 1024,
                  }),
                  ...sortEvents(options.mediaSocket.events ?? []),
                ],
              },
            ]
          : []),
      ],
      control: {},
      ...(options.sessionLock === undefined ? {} : { sessionLock: options.sessionLock }),
      ...(options.images === undefined ? {} : { images: options.images }),
    },
    events: [],
  };
}

export function writePreviewScenario(
  workspace: string,
  id: string,
  fixtureOptions: ShellPreviewFixtureOptions,
  steps: readonly Record<string, unknown>[],
  options: {
    readonly requiredCapabilities?: readonly string[];
    readonly fixtureName?: string;
    readonly scenarioName?: string;
    readonly mutateFixture?: (fixture: ReturnType<typeof buildShellPreviewFixture>) => void;
  } = {},
): { readonly fixture: string; readonly scenario: string } {
  const fixture = join(workspace, options.fixtureName ?? "fixture.json");
  const scenario = join(workspace, options.scenarioName ?? "scenario.json");
  const fixtureValue = buildShellPreviewFixture({ id, ...fixtureOptions });
  options.mutateFixture?.(fixtureValue);
  writeFileSync(fixture, JSON.stringify(fixtureValue));
  writeFileSync(
    scenario,
    JSON.stringify({
      schemaVersion: 1,
      id,
      requiredCapabilities: options.requiredCapabilities ?? [
        "pixels",
        "capture.transparent",
        "surface.multiple",
        "virtual-time",
      ],
      steps,
    }),
  );
  return { fixture, scenario };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, 8 + data.length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return chunk;
}

export function makeSolidPngBytes(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): number[] {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rowBytes = 1 + width * 4;
  const pixels = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * rowBytes + 1 + x * 4;
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
  return Array.from(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(pixels)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

export const makeTinyPngBytes = (r: number, g: number, b: number): number[] =>
  makeSolidPngBytes(1, 1, r, g, b);

export const makeSamplePluginsTopicSnapshot = (overrides: Record<string, unknown> = {}) => ({
  desired_revision: 3,
  applied_desired_revision: null,
  runtime_overlay_supported: false,
  offline_mode: false,
  plugins: [
    {
      id: "acme/weather",
      name: "Weather Strip",
      version: "1.2.0",
      plugin_api: 1,
      shared_runtime_abi: "z-shell-plugin-v1",
      source_identity: "https://plugins.z-shell.dev/catalog-v1.json",
      catalog_source_id: "official",
      content_digest: "sha256:aaa111bbb222",
      enabled: true,
      revoked: false,
      migration_reapproval_required: false,
      approved: true,
      runtime_state: "unknown",
    },
  ],
  sources: [
    {
      id: "official",
      name: "Official Registry",
      kind: "https_json",
      url: "https://plugins.z-shell.dev/catalog-v1.json",
      enabled: true,
      priority: 100,
      has_local_seed: false,
      cached: true,
    },
  ],
  counts: { total: 1, enabled: 1, approved: 1, pending_approval: 0, revoked: 0 },
  ...overrides,
});
