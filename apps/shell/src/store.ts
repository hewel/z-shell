import {
  createContext,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  flush,
  getSessionGeneration,
  onCleanup,
  runWithOwner,
  untrack,
  useContext,
  useMonitors,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeNode,
  type NativeWindowRect,
} from "@hewel/zgui";
import { mountOwned } from "@hewel/zgui/renderer";
import { getResolvedCapabilities, onControlMessage, type JsonValue } from "@hewel/zgui-services";
import { Predicate } from "effect";
import type { PluginEntryKind } from "@z-shell/plugin-api";
import { ZShellClient, type BusHelloResult, type CommandInvokeResult } from "@z-shell/sdk";
import {
  busEffect,
  connectClientScoped,
  invokeCommandEffect,
  toBusError,
  type BusError,
} from "@z-shell/sdk/effect";
import {
  createDaemonMediaCache,
  createZguiSocketTransport,
  getMountedShellLayerNamespaces,
  openZguiMediaConnection,
  setGlobalMotionScheme,
  useGlobalMotionScheme,
  useTopic,
  type BarWidgetDensity,
  type DaemonMediaCache,
  type DaemonMediaClient,
  type DaemonMediaSource,
  type TopicState,
} from "@z-shell/sdk/zgui";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import { decodeBarLayout, type BarLayout } from "./bar-items.ts";
import {
  DEFAULT_DESKTOP_WIDGETS,
  EMPTY_QUICK_TASKS,
  decodeDesktopWidgets,
  decodeQuickTasks,
  type DesktopWidgetsSettings,
  type QuickTasksList,
} from "./desktop-widget-layout.ts";
import { shellServiceRuntime } from "./plugins/services.ts";
import {
  readHostBackgroundBlurSupported,
  useSessionAppearance,
  type ThemeCatalogSnapshot,
  type ThemeTopicSnapshot,
  type ThemePresetPayload,
} from "./theme.ts";
import {
  resolveShellAppearance,
  setActiveIconPack,
  type ResolvedShellAppearance,
} from "./appearance/index.ts";
import { resolveChromeGeometry } from "./bento/chrome-geometry.ts";
import {
  formatSurfaceName,
  isSessionLockActive,
  resolveActiveMonitor,
  resolveBarPopupAnchor,
  resolvePinnedOutput,
} from "./topics.ts";
import type {
  ClipboardSnapshot,
  DesktopAppsSnapshot,
  DesktopImePanelSnapshot,
  DesktopImeSnapshot,
  DesktopMediaSnapshot,
  DesktopNotificationsSnapshot,
  DesktopTraySnapshot,
  IdleSnapshot,
  LockSnapshot,
  NotificationItem,
  OsdPayload,
  PinnedOutputState,
  PluginBarWidgetRegistration,
  PolkitSnapshot,
  PowerConfirmAction,
  PublicSettingsSummary,
  QuickTasksOperation,
  SystemAudioSnapshot,
  SystemBluetoothSnapshot,
  SystemBrightnessSnapshot,
  SystemNetworkSnapshot,
  SystemPowerSnapshot,
  SystemPrivacySnapshot,
  SystemTelemetrySnapshot,
  SystemUserSnapshot,
  WallpaperListResponse,
  WallpaperSnapshot,
  WaylandOutputsSnapshot,
  WaylandWindowsSnapshot,
  WaylandWorkspacesSnapshot,
} from "./topics.ts";

export const SHELL_SUBSCRIBED_TOPICS = [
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

export type SocketStatus = "disconnected" | "connecting" | "ready" | "error";

export type ShellSocketPaths = {
  readonly publicSocket: string | null;
  readonly hostSocket: string | null;
  readonly mediaSocket: string | null;
};

const PANEL_IDS = [
  "launcher",
  "overview",
  "calendar",
  "media",
  "quick-settings",
  "battery",
  "system-monitor",
  "clipboard",
] as const;
export type PanelId = (typeof PANEL_IDS)[number];

export const SYSTEM_MONITOR_TABS = ["overview", "cpu", "memory", "gpu", "storage"] as const;
export type SystemMonitorTab = (typeof SYSTEM_MONITOR_TABS)[number];

function isSystemMonitorTab(value: unknown): value is SystemMonitorTab {
  return typeof value === "string" && (SYSTEM_MONITOR_TABS as readonly string[]).includes(value);
}

export type PanelTarget = {
  readonly id: PanelId;
  /** The native popup keeps its original name across navigation at the same anchor. */
  readonly popup?: { readonly name: string };
  readonly parentSurface: string;
  readonly anchorRect: NativeWindowRect;
  readonly monitorId?: string;
};

export type PanelAnchor = {
  readonly parentSurface?: string;
  readonly anchorRect?: NativeWindowRect;
  readonly monitorId?: string;
};

export type TrayMenuTarget = {
  readonly itemId: string;
  readonly parentSurface: string;
  readonly anchorRect: NativeWindowRect;
  readonly monitorId?: string;
};

export type TrayOverflowTarget = {
  readonly parentSurface: string;
  readonly anchorRect: NativeWindowRect;
  readonly monitorId?: string;
  readonly visibleLimit?: Accessor<number | undefined>;
};

export interface BarMoreTarget {
  readonly parentSurface: string;
  readonly anchorRect: NativeWindowRect;
  readonly monitorId: string;
  readonly width: number;
  readonly render: () => NativeChild;
}

export type SettingsSubpage =
  | "wallpaper-library"
  | "bar-layout"
  | "tray-rules"
  | "bar-plugins"
  | { readonly pluginView: "installed" | "discover"; readonly pluginId: string | null };

export type ImeMenuTarget = {
  readonly parentSurface: string;
  readonly anchorRect: NativeWindowRect;
  readonly monitorId?: string;
};

export type PluginBarWidgetSlot = PluginBarWidgetRegistration & {
  readonly pluginId: string;
  readonly render: (props: {
    readonly vertical: boolean;
    readonly density: BarWidgetDensity;
    readonly anchor?: NativeNode;
  }) => NativeChild;
};

export type PluginSettingsPageEntry = {
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly render: () => NativeChild;
};

export interface PluginRuntimeError {
  readonly pluginId: string;
  readonly entryId: string;
  readonly instanceId?: string;
  readonly kind: PluginEntryKind;
  readonly message: string;
}

export type LayoutEditSession = {
  readonly kind: "widgets";
  readonly monitorId: string;
};

export type BarOverlay =
  | { readonly kind: "panel"; readonly target: PanelTarget }
  | { readonly kind: "tray"; readonly target: TrayMenuTarget }
  | { readonly kind: "tray-overflow"; readonly target: TrayOverflowTarget }
  | { readonly kind: "bar-more"; readonly target: BarMoreTarget }
  | { readonly kind: "ime"; readonly target: ImeMenuTarget }
  | {
      readonly kind: "plugin";
      readonly instanceId: string;
      readonly pluginId?: string;
      readonly monitorId?: string;
    };

export type BarOverlayKind = BarOverlay["kind"];

export function resolveShellSocketPaths(unixSockets: readonly string[]): ShellSocketPaths {
  const find = (kind: "bus" | "host" | "media") => {
    const prefix = `${kind}-`;
    const plain = `${kind}.sock`;
    return (
      unixSockets.find((path) => {
        const name = path.slice(path.lastIndexOf("/") + 1);
        return (
          name === plain ||
          (name.startsWith(prefix) && name.endsWith(".sock") && name.length > prefix.length + 5)
        );
      }) ?? null
    );
  };
  return { publicSocket: find("bus"), hostSocket: find("host"), mediaSocket: find("media") };
}

function extractMediaTicket(data: unknown): string | undefined {
  if (!Predicate.isObject(data) || !("media_ticket" in data)) return undefined;
  return typeof data.media_ticket === "string" && data.media_ticket.length > 0
    ? data.media_ticket
    : undefined;
}

interface ShellTopics {
  readonly theme: TopicState<ThemeTopicSnapshot>;
  readonly settings: TopicState<PublicSettingsSummary>;
  readonly wallpaper: TopicState<WallpaperSnapshot>;
  readonly outputs: TopicState<WaylandOutputsSnapshot>;
  readonly workspaces: TopicState<WaylandWorkspacesSnapshot>;
  readonly windows: TopicState<WaylandWindowsSnapshot>;
  readonly media: TopicState<DesktopMediaSnapshot>;
  readonly tray: TopicState<DesktopTraySnapshot>;
  readonly notifications: TopicState<DesktopNotificationsSnapshot>;
  readonly ime: TopicState<DesktopImeSnapshot>;
  readonly audio: TopicState<SystemAudioSnapshot>;
  readonly privacy: TopicState<SystemPrivacySnapshot>;
  readonly network: TopicState<SystemNetworkSnapshot>;
  readonly bluetooth: TopicState<SystemBluetoothSnapshot>;
  readonly power: TopicState<SystemPowerSnapshot>;
  readonly clipboard: TopicState<ClipboardSnapshot>;
  readonly brightness: TopicState<SystemBrightnessSnapshot>;
  readonly telemetry: TopicState<SystemTelemetrySnapshot>;
  readonly user: TopicState<SystemUserSnapshot>;
  readonly idle: TopicState<IdleSnapshot>;
  readonly apps: TopicState<DesktopAppsSnapshot>;
  readonly imePanel: TopicState<DesktopImePanelSnapshot>;
  readonly sessionLock: TopicState<LockSnapshot>;
  readonly polkit: TopicState<PolkitSnapshot>;
}

export type QuickSettingsPageId = "main" | "wifi" | "bluetooth" | "sound" | "battery";

export type ShellCommandResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export interface ShellStore extends ShellTopics {
  readonly backdropBlurEnabled: Accessor<boolean>;
  readonly monitors: Accessor<readonly Monitor[]>;
  readonly activeMonitor: Accessor<Monitor | undefined>;
  readonly powerDialogMonitor: Accessor<Monitor | undefined>;
  recordActiveMonitor(monitorId: string): void;
  readonly notificationPopupTarget: Accessor<{
    readonly output: string;
    readonly inPanel: boolean;
    readonly popups: readonly NotificationItem[];
  } | null>;
  notificationAnchor(output: string): NativeWindowRect | undefined;
  setNotificationAnchor(output: string, rect: NativeWindowRect | undefined): void;
  readonly publicClient: Accessor<ZShellClient | undefined>;
  readonly hostClient: Accessor<ZShellClient | undefined>;
  readonly mediaClient: Accessor<DaemonMediaSource | undefined>;
  readonly publicStatus: Accessor<SocketStatus>;
  readonly hostStatus: Accessor<SocketStatus>;
  readonly mediaStatus: Accessor<SocketStatus>;
  readonly publicHello: Accessor<BusHelloResult | undefined>;
  readonly hostHello: Accessor<BusHelloResult | undefined>;
  readonly lastError: Accessor<string | undefined>;
  readonly notificationMediaCache: DaemonMediaCache;
  readonly themeMediaCache: DaemonMediaCache;
  toggleDoNotDisturb(): void;
  readonly presetUndo: Accessor<Record<string, unknown> | undefined>;
  setPresetUndo(snapshot: Record<string, unknown> | undefined): void;
  readonly themeCatalog: Accessor<ThemeCatalogSnapshot | undefined>;
  readonly resolvedAppearance: Accessor<ResolvedShellAppearance>;
  fetchThemePreset(id?: string | null): Promise<ThemePresetPayload | null>;
  loadThemeCatalog(): Promise<void>;
  rescanThemeCatalog(): Promise<void>;
  readonly wallpaperCatalog: Accessor<WallpaperListResponse | undefined>;
  readonly wallpaperCatalogKey: Accessor<string>;
  loadWallpaperCatalog(options?: {
    readonly full?: boolean;
    readonly force?: boolean;
  }): Promise<WallpaperListResponse | undefined>;
  rescanWallpaperCatalog(): Promise<CommandInvokeResult | undefined>;
  invokePublic<T = unknown>(
    name: string,
    payload?: unknown,
  ): Promise<(CommandInvokeResult & { readonly data?: T }) | undefined>;
  invokeHost(name: string, payload?: unknown): Promise<CommandInvokeResult | undefined>;
  readonly invokeHostResult: (
    name: string,
    payload?: unknown,
  ) => Promise<
    | { readonly ok: true; readonly result: CommandInvokeResult }
    | { readonly ok: false; readonly error: string }
  >;
  getStateTable(
    key: string,
    options?: { readonly fresh?: boolean },
  ): Promise<ShellCommandResult<unknown>>;
  readQuickTasks(): Promise<ShellCommandResult<QuickTasksList>>;
  applyQuickTasks(operation: QuickTasksOperation): Promise<ShellCommandResult<QuickTasksList>>;
  extendKeepAwake(seconds?: number): Promise<CommandInvokeResult | undefined>;
  readonly barLayout: Accessor<BarLayout | undefined>;
  readonly desktopWidgetSettings: Accessor<DesktopWidgetsSettings>;
  readonly editSession: Accessor<LayoutEditSession | null>;
  openLayoutEditor(session: LayoutEditSession): boolean;
  finishLayoutEdit(): void;
  readonly activePanel: Accessor<PanelId | null>;
  readonly activePanelTarget: Accessor<PanelTarget | null>;
  readonly overlayKind: Accessor<BarOverlayKind | null>;
  readonly barPopupGrab: Accessor<boolean>;
  readonly ungrabbedBarPopupMonitorId: Accessor<string | null>;
  recordBarPointerDown(): void;
  dismissBarPopupFromCompositor(kind: BarOverlayKind): void;
  togglePanel(id: PanelId, target?: PanelAnchor): void;
  registerOverviewHandler(handler: () => void | Promise<void>): () => void;
  readonly quickSettingsPage: Accessor<QuickSettingsPageId>;
  setQuickSettingsPage(page: QuickSettingsPageId): void;
  toggleQuickSettingsPage(page: QuickSettingsPageId, target?: PanelAnchor): void;
  openQuickSettingsSubpage(page: Exclude<QuickSettingsPageId, "main">): void;
  closePanels(): void;
  dismissOverlay(): void;
  readonly activePluginPanelId: Accessor<string | null>;
  readonly activePluginPanelTarget: Accessor<{
    readonly instanceId: string;
    readonly pluginId?: string;
    readonly monitorId?: string;
  } | null>;
  togglePluginPanel(instanceId: string, monitorId?: string, pluginId?: string): boolean;
  openPluginPanel(instanceId: string, monitorId?: string, pluginId?: string): void;
  closePluginPanel(): void;
  readonly activeTrayMenu: Accessor<TrayMenuTarget | null>;
  openTrayMenu(target: TrayMenuTarget): void;
  closeTrayMenu(): void;
  readonly activeTrayOverflow: Accessor<TrayOverflowTarget | null>;
  openTrayOverflow(target: TrayOverflowTarget): void;
  closeTrayOverflow(): void;
  readonly activeBarMore: Accessor<BarMoreTarget | null>;
  toggleBarMore(target: BarMoreTarget): void;
  closeBarMore(): void;
  readonly activeImeMenu: Accessor<ImeMenuTarget | null>;
  openImeMenu(target: ImeMenuTarget): void;
  closeImeMenu(): void;
  readonly pendingPowerAction: Accessor<PowerConfirmAction | null>;
  readonly requestPowerDialog: (action: PowerConfirmAction, monitorId?: string) => void;
  readonly closePowerDialog: () => void;
  readonly activeOsd: Accessor<OsdPayload | null>;
  showOsd(osd: Omit<OsdPayload, "seq">): void;
  readonly pluginBarWidgets: Accessor<readonly PluginBarWidgetSlot[]>;
  registerPluginBarWidget(slot: PluginBarWidgetSlot): () => void;
  readonly pluginSettingsPages: Accessor<readonly PluginSettingsPageEntry[]>;
  registerPluginSettingsPage(page: PluginSettingsPageEntry): () => void;
  readonly pluginRuntimeErrors: Accessor<Readonly<Record<string, readonly PluginRuntimeError[]>>>;
  reportPluginRuntimeError(error: PluginRuntimeError): void;
  clearPluginRuntimeErrors(pluginId?: string, key?: string): void;
  readonly pluginUpdatesCount: Accessor<number>;
  setPluginUpdatesCount(count: number): void;
  readonly settingsWindowOpen: Accessor<boolean>;
  readonly settingsWindowTab: Accessor<string>;
  readonly settingsSubpage: Accessor<SettingsSubpage | null>;
  setSettingsSubpage(subpage: SettingsSubpage | null): void;
  openSettingsWindow(tab?: string, subpage?: SettingsSubpage | null): void;
  closeSettingsWindow(): void;
  readonly systemMonitorWindowOpen: Accessor<boolean>;
  readonly systemMonitorWindowTab: Accessor<SystemMonitorTab>;
  openSystemMonitorWindow(tab?: SystemMonitorTab): void;
  closeSystemMonitorWindow(): void;
}

function isBarPopupOverlay(active: BarOverlay | null): boolean {
  if (!active) return false;
  if (active.kind !== "panel") return true;
  return (
    active.target.parentSurface.length > 0 &&
    active.target.id !== "launcher" &&
    active.target.id !== "overview" &&
    active.target.id !== "clipboard"
  );
}

interface CompositorDismiss {
  readonly overlay: BarOverlay;
  readonly quickSettingsPage: QuickSettingsPageId;
  readonly atMs: number;
  fromBarPress: boolean;
}

interface OverlayTransition {
  readonly current: BarOverlay | null;
  readonly recent: CompositorDismiss | null;
  readonly effective: BarOverlay | null;
}

const COMPOSITOR_DISMISS_PRESS_WINDOW_MS = 80;

export function createShellStore(): ShellStore {
  const monitors = useMonitors();
  const [notificationAnchors, setNotificationAnchors] = createSignal<
    ReadonlyMap<string, NativeWindowRect>
  >(new Map());
  const { publicSocket, hostSocket, mediaSocket } = resolveShellSocketPaths(
    getResolvedCapabilities().unixSockets,
  );
  const [lastError, setLastError] = createSignal<string>();
  const [lastMonitorId, setLastMonitorId] = createSignal<string | null>(null);
  const [powerDialogMonitorId, setPowerDialogMonitorId] = createSignal<string | null>(null);
  let disposed = false;
  const [overlay, setOverlay] = createSignal<BarOverlay | null>(null);
  const [editSession, setEditSession] = createSignal<LayoutEditSession | null>(null);
  const [barPopupGrab, setBarPopupGrab] = createSignal(true);
  let lastBarPointerDownAtMs: number | null = null;
  let lastCompositorDismiss: CompositorDismiss | null = null;
  const [quickSettingsPage, setQuickSettingsPage] = createSignal<QuickSettingsPageId>("main");
  const recordActiveMonitor = (monitorId: string) => {
    if (monitorId.length > 0) setLastMonitorId(monitorId);
  };
  const activeMonitor = () =>
    resolveActiveMonitor(monitors(), {
      windows: topics?.windows.data(),
      outputs: topics?.outputs.data(),
      lastMonitorId: lastMonitorId(),
    });
  const powerDialogMonitor = () =>
    resolveActiveMonitor(monitors(), {
      preferredMonitorId: powerDialogMonitorId(),
      windows: topics?.windows.data(),
      outputs: topics?.outputs.data(),
      lastMonitorId: lastMonitorId(),
    });
  const activePanelTarget = () => {
    const active = overlay();
    return active?.kind === "panel" ? active.target : null;
  };
  const activePanel = () => activePanelTarget()?.id ?? null;
  const activeTrayMenu = () => {
    const active = overlay();
    return active?.kind === "tray" ? active.target : null;
  };
  const activeTrayOverflow = () => {
    const active = overlay();
    return active?.kind === "tray-overflow" ? active.target : null;
  };
  const activeBarMore = () => {
    const active = overlay();
    return active?.kind === "bar-more" ? active.target : null;
  };
  const activeImeMenu = () => {
    const active = overlay();
    return active?.kind === "ime" ? active.target : null;
  };
  const activePluginPanelTarget = () => {
    const active = overlay();
    return active?.kind === "plugin"
      ? {
          instanceId: active.instanceId,
          ...(active.pluginId !== undefined ? { pluginId: active.pluginId } : {}),
          ...(active.monitorId !== undefined ? { monitorId: active.monitorId } : {}),
        }
      : null;
  };
  const activePluginPanelId = () => activePluginPanelTarget()?.instanceId ?? null;
  const overlayKind = () => overlay()?.kind ?? null;
  function inferMonitorId(
    parentSurface: string | undefined,
    outputs: readonly Monitor[],
  ): string | undefined {
    if (!parentSurface) return undefined;
    return outputs.find((monitor) => formatSurfaceName("bar", monitor.id) === parentSurface)?.id;
  }
  function overlayMonitorId(
    active: BarOverlay | null,
    outputs: readonly Monitor[],
  ): string | undefined {
    if (!active) return undefined;
    if (active.kind === "plugin") return active.monitorId;
    return active.target.monitorId ?? inferMonitorId(active.target.parentSurface, outputs);
  }
  const ungrabbedBarPopupMonitorId = createMemo((): string | null => {
    const active = overlay();
    if (!isBarPopupOverlay(active) || barPopupGrab()) return null;
    if (active?.kind === "tray") {
      const item = topics?.tray
        .data()
        ?.items.find((candidate) => candidate.id === active.target.itemId);
      if (!item?.menu) return null;
    }
    return overlayMonitorId(active, monitors()) ?? activeMonitor()?.id ?? null;
  });
  function defaultPanelAnchor(
    id: PanelId,
    outputs: readonly Monitor[],
    preferredMonitorId?: string | null,
  ): Omit<PanelTarget, "id"> {
    const monitor = resolveActiveMonitor(outputs, {
      preferredMonitorId,
      windows: topics?.windows.data(),
      outputs: topics?.outputs.data(),
      lastMonitorId: lastMonitorId(),
    });
    const size = 32;
    // Keep the logical panel state available to control callers without an output.
    if (!monitor)
      return { parentSurface: "", anchorRect: { x: 0, y: 0, width: size, height: size } };
    const { bar: layout } = resolveChromeGeometry(
      topics.settings.data()?.bar,
      monitor,
      topics.outputs.data(),
    );
    const align = id === "calendar" ? "center" : "end";
    return {
      parentSurface: formatSurfaceName("bar", monitor.id),
      anchorRect: resolveBarPopupAnchor(layout, { align }),
      monitorId: monitor.id,
    };
  }
  const overviewHandlers: { readonly run: () => void | Promise<void> }[] = [];
  function registerOverviewHandler(handler: () => void | Promise<void>): () => void {
    const registration = { run: handler };
    overviewHandlers.push(registration);
    return () => {
      const index = overviewHandlers.indexOf(registration);
      if (index !== -1) overviewHandlers.splice(index, 1);
    };
  }
  const recordBarPointerDown = () => {
    const now = Date.now();
    lastBarPointerDownAtMs = now;
    if (lastCompositorDismiss) {
      if (now - lastCompositorDismiss.atMs <= COMPOSITOR_DISMISS_PRESS_WINDOW_MS) {
        lastCompositorDismiss.fromBarPress = true;
      } else {
        lastCompositorDismiss = null;
      }
    }
  };
  const dismissBarPopupFromCompositor = (kind: BarOverlayKind) => {
    const active = overlay();
    if (active?.kind !== kind) return;
    const now = Date.now();
    lastCompositorDismiss = {
      overlay: active,
      quickSettingsPage: quickSettingsPage(),
      atMs: now,
      fromBarPress:
        lastBarPointerDownAtMs !== null &&
        now - lastBarPointerDownAtMs <= COMPOSITOR_DISMISS_PRESS_WINDOW_MS,
    };
    setOverlay(null);
    setBarPopupGrab(true);
  };
  const consumeBarCompositorDismiss = () => {
    const record = lastCompositorDismiss;
    lastCompositorDismiss = null;
    if (!record) return null;
    return record.fromBarPress || Date.now() - record.atMs <= COMPOSITOR_DISMISS_PRESS_WINDOW_MS
      ? record
      : null;
  };
  const readOverlayTransition = (): OverlayTransition => {
    const current = overlay();
    const recent =
      current === null ? consumeBarCompositorDismiss() : ((lastCompositorDismiss = null), null);
    const effective = current ?? recent?.overlay ?? null;
    return { current, recent, effective };
  };
  const clearOverlayWithGrab = () => {
    lastCompositorDismiss = null;
    setBarPopupGrab(true);
    setOverlay(null);
  };
  const commitBarOverlay = (
    next: BarOverlay,
    inPlace: boolean,
    recent: CompositorDismiss | null,
    current: BarOverlay | null,
  ) => {
    // Switching directly between bar popups skips seat grab on the replacement popup so
    // Smithay/Niri does not immediately dismiss it against the outgoing popup's press serial.
    if (!inPlace) {
      const hadActiveGrab = recent !== null || (isBarPopupOverlay(current) && barPopupGrab());
      setBarPopupGrab(!hadActiveGrab);
    }
    setOverlay(next);
  };
  function resolveAnchor(
    target: PanelAnchor | undefined,
    id: PanelId,
    fallbackOverlay: BarOverlay | null,
  ): Omit<PanelTarget, "id"> {
    const currentOutputs = monitors();
    const explicitMonitorId =
      target?.monitorId ?? inferMonitorId(target?.parentSurface, currentOutputs);
    if (explicitMonitorId) recordActiveMonitor(explicitMonitorId);
    if (target?.parentSurface !== undefined && target.anchorRect !== undefined) {
      return {
        parentSurface: target.parentSurface,
        anchorRect: target.anchorRect,
        ...(explicitMonitorId ? { monitorId: explicitMonitorId } : {}),
      };
    }
    return defaultPanelAnchor(
      id,
      currentOutputs,
      explicitMonitorId ?? overlayMonitorId(fallbackOverlay, currentOutputs),
    );
  }
  function commitPanel(
    id: PanelId,
    anchor: Omit<PanelTarget, "id">,
    { current, recent }: OverlayTransition,
  ) {
    const previous = current?.kind === "panel" ? current.target : null;
    const rect = anchor.anchorRect;
    // Quick Settings shortcuts navigate within the open page stack, even when
    // the bar button clicked is not the one that originally anchored it.
    const inPlace =
      previous?.popup !== undefined &&
      previous.parentSurface === anchor.parentSurface &&
      previous.monitorId === anchor.monitorId &&
      previous.id !== "calendar" &&
      id !== "calendar" &&
      (previous.id === id ||
        (previous.anchorRect.x === rect.x &&
          previous.anchorRect.y === rect.y &&
          previous.anchorRect.width === rect.width &&
          previous.anchorRect.height === rect.height));
    const target = inPlace
      ? { ...previous, id }
      : { ...anchor, id, popup: { name: `panel-${id}` } };
    commitBarOverlay({ kind: "panel", target }, inPlace, recent, current);
  }
  const isLocked = () => isSessionLockActive(topics?.sessionLock.data());
  const togglePanel = (id: PanelId, target?: PanelAnchor) => {
    if (isLocked()) return;
    const currentOutputs = monitors();
    const explicitMonitorId =
      target?.monitorId ?? inferMonitorId(target?.parentSurface, currentOutputs);
    if (explicitMonitorId) recordActiveMonitor(explicitMonitorId);
    const overviewHandler = id === "overview" ? overviewHandlers.at(-1)?.run : undefined;
    if (overviewHandler) {
      clearOverlayWithGrab();
      try {
        void overviewHandler()?.catch(reportError);
      } catch (error) {
        reportError(error);
      }
      return;
    }
    if (id === "launcher" || id === "overview" || id === "clipboard") {
      lastCompositorDismiss = null;
      setBarPopupGrab(true);
      setOverlay((active) => {
        const resolved = resolveAnchor(target, id, active);
        if (
          active?.kind === "panel" &&
          active.target.id === id &&
          (target === undefined || active.target.parentSurface === resolved.parentSurface)
        ) {
          return null;
        }
        return { kind: "panel", target: { ...resolved, id } };
      });
      return;
    }
    const transition = readOverlayTransition();
    const { effective } = transition;
    const resolved = resolveAnchor(target, id, effective);
    if (
      effective?.kind === "panel" &&
      effective.target.id === id &&
      (target === undefined || effective.target.parentSurface === resolved.parentSurface)
    ) {
      clearOverlayWithGrab();
      return;
    }
    if (id === "quick-settings") setQuickSettingsPage("main");
    commitPanel(id, resolved, transition);
  };
  const toggleQuickSettingsPage = (page: QuickSettingsPageId, target?: PanelAnchor) => {
    if (isLocked()) return;
    const transition = readOverlayTransition();
    const { current, recent, effective } = transition;
    const resolved = resolveAnchor(target, "quick-settings", effective);
    const effectiveQsPage = current
      ? quickSettingsPage()
      : (recent?.quickSettingsPage ?? quickSettingsPage());
    const sameSurfaceOpen =
      effective?.kind === "panel" &&
      effective.target.id === "quick-settings" &&
      (target === undefined || effective.target.parentSurface === resolved.parentSurface);
    if (sameSurfaceOpen && effectiveQsPage === page) {
      clearOverlayWithGrab();
      return;
    }
    setQuickSettingsPage(page);
    commitPanel("quick-settings", resolved, transition);
  };
  const closeOverlay = (kind: BarOverlay["kind"]) => {
    if (overlay()?.kind !== kind) return;
    clearOverlayWithGrab();
  };
  const togglePluginPanel = (
    instanceId: string,
    monitorId?: string,
    pluginId?: string,
  ): boolean => {
    if (isLocked()) return false;
    if (monitorId) recordActiveMonitor(monitorId);
    const { current, recent, effective } = readOverlayTransition();
    if (
      effective?.kind === "plugin" &&
      effective.instanceId === instanceId &&
      (monitorId === undefined || effective.monitorId === monitorId)
    ) {
      clearOverlayWithGrab();
      return false;
    }
    const inPlace =
      current?.kind === "plugin" &&
      current.instanceId === instanceId &&
      current.monitorId === monitorId;
    commitBarOverlay(
      {
        kind: "plugin",
        instanceId,
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(monitorId ? { monitorId } : {}),
      },
      inPlace,
      recent,
      current,
    );
    return true;
  };

  const [pendingPowerAction, setPendingPowerAction] = createSignal<PowerConfirmAction | null>(null);
  const requestPowerDialog = (action: PowerConfirmAction, monitorId?: string) => {
    const currentOutputs = monitors();
    const active = overlay();
    const targetMonitorId = monitorId ?? overlayMonitorId(active, currentOutputs) ?? null;
    if (targetMonitorId) recordActiveMonitor(targetMonitorId);
    setPowerDialogMonitorId(targetMonitorId);
    clearOverlayWithGrab();
    setPendingPowerAction(action);
  };
  const closePowerDialog = () => {
    setPendingPowerAction(null);
    setPowerDialogMonitorId(null);
  };

  const [activeOsd, setActiveOsd] = createSignal<OsdPayload | null>(null);
  let osdSeq = 0;
  const osdDelay = createDelay();
  function showOsd(osd: Omit<OsdPayload, "seq">): void {
    if (disposed) return;
    setActiveOsd({ ...osd, seq: ++osdSeq });
    osdDelay.schedule(1500, () => {
      setActiveOsd(null);
    });
  }

  const [pluginBarWidgets, setPluginBarWidgets] = createSignal<readonly PluginBarWidgetSlot[]>([]);
  function registerPluginBarWidget(slot: PluginBarWidgetSlot): () => void {
    const registration = { ...slot };
    setPluginBarWidgets((slots) => [...slots, registration]);
    return () =>
      setPluginBarWidgets((slots) =>
        slots.includes(registration)
          ? slots.filter((candidate) => candidate !== registration)
          : slots,
      );
  }

  const [pluginSettingsPages, setPluginSettingsPages] = createSignal<
    readonly PluginSettingsPageEntry[]
  >([]);
  function registerPluginSettingsPage(page: PluginSettingsPageEntry): () => void {
    const registration = { ...page };
    setPluginSettingsPages((pages) => [...pages, registration]);
    return () =>
      setPluginSettingsPages((pages) =>
        pages.includes(registration)
          ? pages.filter((candidate) => candidate !== registration)
          : pages,
      );
  }

  const [pluginRuntimeErrors, setPluginRuntimeErrors] = createSignal<
    Readonly<Record<string, readonly PluginRuntimeError[]>>
  >({});
  function reportPluginRuntimeError(entry: PluginRuntimeError): void {
    if (disposed) return;
    setPluginRuntimeErrors((prev) => {
      const existing = prev[entry.pluginId] ?? [];
      const key = entry.instanceId ?? entry.entryId;
      const filtered = existing.filter((item) => (item.instanceId ?? item.entryId) !== key);
      return {
        ...prev,
        [entry.pluginId]: [...filtered, entry],
      };
    });
  }
  function clearPluginRuntimeErrors(pluginId?: string, key?: string): void {
    if (disposed) return;
    if (pluginId === undefined) {
      setPluginRuntimeErrors({});
      return;
    }
    setPluginRuntimeErrors((prev) => {
      const existing = prev[pluginId];
      if (!existing) return prev;
      if (key === undefined) {
        const next = { ...prev };
        delete next[pluginId];
        return next;
      }
      const remaining = existing.filter((item) => (item.instanceId ?? item.entryId) !== key);
      if (remaining.length === existing.length) return prev;
      const next = { ...prev };
      if (remaining.length === 0) delete next[pluginId];
      else next[pluginId] = remaining;
      return next;
    });
  }

  const [pluginUpdatesCount, setPluginUpdatesCount] = createSignal(0);
  const [settingsWindowOpen, setSettingsWindowOpen] = createSignal(false);
  const [settingsWindowTab, setSettingsWindowTab] = createSignal("appearance");
  const [settingsSubpage, setSettingsSubpage] = createSignal<SettingsSubpage | null>(null);
  function openSettingsWindow(tab?: string, subpage?: SettingsSubpage | null): void {
    if (tab) {
      setSettingsWindowTab(tab);
      setSettingsSubpage(subpage ?? null);
    }
    clearOverlayWithGrab();
    setSettingsWindowOpen(true);
  }
  function closeSettingsWindow(): void {
    setSettingsWindowOpen(false);
  }

  const [systemMonitorWindowOpen, setSystemMonitorWindowOpen] = createSignal(false);
  const [systemMonitorWindowTab, setSystemMonitorWindowTab] =
    createSignal<SystemMonitorTab>("overview");
  function openSystemMonitorWindow(tab?: SystemMonitorTab): void {
    if (tab) setSystemMonitorWindowTab(tab);
    clearOverlayWithGrab();
    setSystemMonitorWindowOpen(true);
  }
  function closeSystemMonitorWindow(): void {
    setSystemMonitorWindowOpen(false);
  }

  function reportError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (!disposed) setLastError(message);
    return message;
  }

  function invoke(client: ZShellClient | undefined, name: string, payload?: unknown) {
    if (!client) return Promise.resolve(undefined);
    return shellServiceRuntime.runPromise(
      invokeCommandEffect(client, name, [], payload).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            reportError(error);
            return undefined;
          }),
        ),
      ),
    );
  }

  function invokeHostResult(name: string, payload?: unknown) {
    const client = hostClient();
    if (!client) return Promise.resolve({ ok: false as const, error: "Host bus is not connected" });
    return shellServiceRuntime.runPromise(
      invokeCommandEffect(client, name, [], payload).pipe(
        Effect.match({
          onSuccess: (result) => ({ ok: true as const, result }),
          onFailure: (error) => ({ ok: false as const, error: reportError(error) }),
        }),
      ),
    );
  }

  async function getStateTable(
    key: string,
    options?: { readonly fresh?: boolean },
  ): Promise<ShellCommandResult<unknown>> {
    const result = await invokeHostResult("state.get-table", {
      key,
      ...(options?.fresh ? { fresh: true } : {}),
    });
    if (!result.ok) return result;
    const data = result.result.data;
    return Predicate.isObject(data) && "key" in data && data.key === key && "value" in data
      ? { ok: true, value: data.value }
      : { ok: false, error: "Invalid state table response" };
  }

  async function readQuickTasks(): Promise<ShellCommandResult<QuickTasksList>> {
    const result = await getStateTable("quick_tasks", { fresh: true });
    if (!result.ok) return result;
    const value = result.value === null ? EMPTY_QUICK_TASKS : decodeQuickTasks(result.value);
    return value ? { ok: true, value } : { ok: false, error: "Invalid Quick Tasks table" };
  }

  async function applyQuickTasks(
    operation: QuickTasksOperation,
  ): Promise<ShellCommandResult<QuickTasksList>> {
    const result = await invokeHostResult("quick-tasks.apply", operation);
    if (!result.ok) return result;
    const value = decodeQuickTasks(result.result.data);
    return value ? { ok: true, value } : { ok: false, error: "Invalid Quick Tasks response" };
  }

  function open(
    path: string | null,
    name: string,
    onConnected?: (client: ZShellClient) => Effect.Effect<void, BusError>,
    onDisconnected?: () => void,
  ) {
    const [client, setClient] = createSignal<ZShellClient>();
    const [status, setStatus] = createSignal<SocketStatus>(
      path === null ? "disconnected" : "connecting",
    );
    const hello = () => client()?.helloInfo;
    if (path === null) return { client, status, hello, close: undefined };

    const socketPath = path;
    const STABLE_CONNECTION_MS = 2_000;
    let ownerClosed = false;
    let retryDelay = 100;
    const onClientError = (error: unknown) => {
      if (disposed || ownerClosed) return;
      reportError(error);
    };
    const onConnectionError = (error: unknown) => {
      if (disposed || ownerClosed) return;
      reportError(error);
      setStatus("error");
    };

    const connectAttempt = Effect.scoped(
      Effect.gen(function* () {
        const { client: connected, closed } = yield* connectClientScoped(
          () =>
            runWithOwner(null, () =>
              createZguiSocketTransport(socketPath, { onError: onConnectionError }),
            ),
          name,
          { onError: onClientError },
        );
        if (onConnected && !disposed && !ownerClosed && !Deferred.isDoneUnsafe(closed)) {
          yield* onConnected(connected);
        }
        if (disposed || ownerClosed || Deferred.isDoneUnsafe(closed)) return;
        const connectedAt = Date.now();
        setClient(connected);
        setStatus("ready");
        yield* Deferred.await(closed).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (disposed || ownerClosed) return;
              if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) retryDelay = 100;
              setClient(undefined);
              setStatus((previous) => (previous === "error" ? previous : "disconnected"));
            }),
          ),
        );
      }),
    ).pipe(
      Effect.catch((error) => Effect.sync(() => onConnectionError(error))),
      Effect.ensuring(Effect.sync(() => onDisconnected?.())),
    );

    const supervisor = shellServiceRuntime.fork(
      Effect.gen(function* () {
        while (!disposed && !ownerClosed) {
          yield* connectAttempt;
          if (disposed || ownerClosed) break;
          const delayMs = retryDelay;
          retryDelay = Math.min(retryDelay * 2, 5_000);
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      }),
    );

    const close = () => {
      ownerClosed = true;
      supervisor.interruptUnsafe();
    };
    return { client, status, hello, close };
  }

  const [themeCatalog, setThemeCatalog] = createSignal<ThemeCatalogSnapshot>();
  let themeCatalogRequest = 0;
  const [wallpaperCatalog, setWallpaperCatalog] = createSignal<WallpaperListResponse>();
  const [wallpaperCatalogScanRev, setWallpaperCatalogScanRev] = createSignal(0);
  let wallpaperCatalogCachedKey = "";
  let wallpaperCatalogCachedFull = false;
  let wallpaperCatalogInFlight:
    | {
        readonly key: string;
        readonly full: boolean;
        readonly promise: Promise<WallpaperListResponse | undefined>;
      }
    | undefined;
  let wallpaperCatalogReqSeq = 0;

  function resetWallpaperCatalogCache(): void {
    wallpaperCatalogCachedKey = "";
    wallpaperCatalogCachedFull = false;
    wallpaperCatalogInFlight = undefined;
    wallpaperCatalogReqSeq += 1;
    setWallpaperCatalog(undefined);
  }

  let lastPublicDaemonInstanceId: string | undefined;
  const {
    client: publicClient,
    status: publicStatus,
    hello: publicHello,
    close: closePublic,
  } = open(publicSocket, "z-shell-ui", (connected) =>
    Effect.sync(() => {
      const instanceId = connected.helloInfo?.daemon_instance_id;
      if (
        lastPublicDaemonInstanceId !== undefined &&
        instanceId !== undefined &&
        instanceId !== lastPublicDaemonInstanceId
      ) {
        resetWallpaperCatalogCache();
        setThemeCatalog(undefined);
      }
      if (instanceId !== undefined) lastPublicDaemonInstanceId = instanceId;
    }),
  );
  const notificationMediaCache = createDaemonMediaCache({ maxEntries: 32 });
  const themeMediaCache = createDaemonMediaCache({ maxEntries: 32 });
  const [presetUndo, setPresetUndo] = createSignal<Record<string, unknown>>();
  onCleanup(() => themeMediaCache.clear());
  const [binaryMediaClient, setBinaryMediaClient] = createSignal<DaemonMediaClient>();
  const [mediaStatus, setMediaStatus] = createSignal<SocketStatus>("disconnected");
  const [mediaChannelSupported, setMediaChannelSupported] = createSignal(false);
  let activeMediaSession: { readonly stop: () => void } | undefined;

  function stopMediaSession(): void {
    const current = activeMediaSession;
    activeMediaSession = undefined;
    current?.stop();
    setBinaryMediaClient(undefined);
    setMediaStatus("disconnected");
    setMediaChannelSupported(false);
  }

  function startMediaSession(ticket: string): void {
    stopMediaSession();
    if (mediaSocket === null || disposed) return;
    setMediaChannelSupported(true);

    const socketPath = mediaSocket;
    const STABLE_CONNECTION_MS = 2_000;
    let sessionStopped = false;
    let mediaRetryDelay = 100;
    let activeSocketClose: (() => void) | undefined;
    const onMediaError = (error: unknown) => {
      if (disposed || sessionStopped) return;
      reportError(error);
      setMediaStatus("error");
    };

    const connectMediaAttempt = Effect.scoped(
      Effect.gen(function* () {
        setMediaStatus("connecting");
        const { client: connected, closed } = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const closed = Deferred.makeUnsafe<void>();
            const pending = yield* Effect.try({
              try: () =>
                runWithOwner(null, () =>
                  openZguiMediaConnection(socketPath, ticket, { onError: onMediaError }),
                ),
              catch: toBusError,
            });
            activeSocketClose = pending.close;
            const client = yield* busEffect(() => pending.ready).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  if (activeSocketClose === pending.close) activeSocketClose = undefined;
                  pending.close();
                }),
              ),
              Effect.onError(() =>
                Effect.sync(() => {
                  if (activeSocketClose === pending.close) activeSocketClose = undefined;
                  pending.close();
                }),
              ),
            );
            const stopWatchingClose = client.onClose(() => {
              Deferred.doneUnsafe(closed, Effect.void);
            });
            if (client.closed) Deferred.doneUnsafe(closed, Effect.void);
            return { client, closed, stopWatchingClose, closeFn: pending.close };
          }),
          ({ client, stopWatchingClose, closeFn }) =>
            Effect.sync(() => {
              stopWatchingClose();
              if (activeSocketClose === closeFn) activeSocketClose = undefined;
              client.close();
            }),
        );
        if (disposed || sessionStopped || Deferred.isDoneUnsafe(closed)) return;
        const connectedAt = Date.now();
        setBinaryMediaClient(connected);
        setMediaStatus("ready");
        yield* Deferred.await(closed).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (disposed || sessionStopped) return;
              if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) mediaRetryDelay = 100;
              setBinaryMediaClient(undefined);
              setMediaStatus((previous) => (previous === "error" ? previous : "disconnected"));
            }),
          ),
        );
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (disposed || sessionStopped) return;
          reportError(error);
          setMediaStatus("error");
        }),
      ),
    );

    const mediaFiber: Fiber.Fiber<void, never> = shellServiceRuntime.fork(
      Effect.gen(function* () {
        while (!disposed && !sessionStopped) {
          yield* connectMediaAttempt;
          if (disposed || sessionStopped) break;
          const delayMs = mediaRetryDelay;
          mediaRetryDelay = Math.min(mediaRetryDelay * 2, 5_000);
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      }),
    );

    activeMediaSession = {
      stop() {
        sessionStopped = true;
        activeSocketClose?.();
        activeSocketClose = undefined;
        mediaFiber.interruptUnsafe();
      },
    };
  }

  let lastHostDaemonInstanceId: string | undefined;
  const {
    client: hostClient,
    status: hostStatus,
    hello: hostHello,
    close: closeHost,
  } = open(
    hostSocket,
    "z-shell-host",
    (connected) => {
      const instanceId = connected.helloInfo?.daemon_instance_id;
      if (
        lastHostDaemonInstanceId !== undefined &&
        instanceId !== undefined &&
        instanceId !== lastHostDaemonInstanceId
      ) {
        notificationMediaCache.clear();
      }
      if (instanceId !== undefined) lastHostDaemonInstanceId = instanceId;
      // Complete Host session registration before services can use the connection.
      return invokeCommandEffect(connected, "host.session-register", [], {
        ui_session_generation: getSessionGeneration(),
      }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const ticket = extractMediaTicket(result.data);
            if (ticket !== undefined && mediaSocket !== null) {
              startMediaSession(ticket);
            } else {
              stopMediaSession();
            }
          }),
        ),
        Effect.asVoid,
      );
    },
    stopMediaSession,
  );
  // Once the daemon advertises `media_ticket`, never silently downgrade blob fetches to `hostClient`.
  const mediaClient: Accessor<DaemonMediaSource | undefined> = () =>
    mediaChannelSupported() ? binaryMediaClient() : hostClient();

  const canEditOn = (monitorId: string) =>
    !disposed &&
    !isLocked() &&
    publicStatus() === "ready" &&
    hostStatus() === "ready" &&
    monitors().some(({ id }) => id === monitorId);

  let disposeTopics: (() => void) | undefined;
  onCleanup(() => {
    disposed = true;
    osdDelay.cancel();
    stopMediaSession();
    closePublic?.();
    closeHost?.();
    disposeTopics?.();
    notificationMediaCache.clear();
    resetWallpaperCatalogCache();
  });

  function subscribeOsd<T>(
    topic: string,
    compare: (current: T, previous: T) => void,
  ): TopicState<T> {
    let previous: T | undefined;
    const reset = () => {
      previous = undefined;
    };
    const state = useTopic<T>(publicClient, topic, {
      onLiveUpdate({ data }) {
        const lastSeen = previous;
        previous = data;
        if (lastSeen !== undefined) compare(data, lastSeen);
      },
      onBaselineUpdate({ data }) {
        previous = data;
      },
      onRemoved: reset,
      onReset: reset,
    });
    // Initial subscribe snapshots are only exposed through data(). Update
    // callbacks also remember samples synchronously, before Solid flushes.
    createEffect(state.data, (data) => {
      previous = data;
    });
    return state;
  }

  // Solid disposes child effects first. Close the bus before topic cleanup to
  // avoid sending an unsubscribe on a connection that is about to disappear.
  let topics!: ShellTopics;
  disposeTopics = runWithOwner(null, () =>
    mountOwned(() => {
      topics = {
        theme: useTopic<ThemeTopicSnapshot>(publicClient, "theme"),
        settings: useTopic<PublicSettingsSummary>(publicClient, "settings"),
        wallpaper: useTopic<WallpaperSnapshot>(publicClient, "wallpaper"),
        outputs: useTopic<WaylandOutputsSnapshot>(publicClient, "wayland.outputs"),
        workspaces: useTopic<WaylandWorkspacesSnapshot>(publicClient, "wayland.workspaces"),
        windows: useTopic<WaylandWindowsSnapshot>(publicClient, "wayland.windows"),
        media: useTopic<DesktopMediaSnapshot>(publicClient, "desktop.media"),
        tray: useTopic<DesktopTraySnapshot>(publicClient, "desktop.tray"),
        notifications: useTopic<DesktopNotificationsSnapshot>(
          publicClient,
          "desktop.notifications",
        ),
        ime: subscribeOsd<DesktopImeSnapshot>("desktop.ime", (current, previous) => {
          const im = current.active_im;
          if (
            current.switch_osd === true &&
            im &&
            (im.unique_name !== previous.active_im?.unique_name ||
              im.short_label !== previous.active_im?.short_label)
          ) {
            showOsd({ kind: "ime", label: im.label || im.short_label });
          }
        }),
        audio: subscribeOsd<SystemAudioSnapshot>("system.audio", (current, previous) => {
          const sink = current.sinks.find((device) => device.name === current.default_sink);
          const lastSink = previous.sinks.find((device) => device.name === previous.default_sink);
          if (!sink || !lastSink) return;
          const { volume, muted } = sink;
          if (muted !== lastSink.muted) {
            showOsd({
              kind: "mute",
              label: muted ? "Muted" : "Unmuted",
              value: Math.round(volume * 100),
              muted,
            });
          } else if (volume !== lastSink.volume) {
            showOsd({ kind: "volume", label: "Volume", value: Math.round(volume * 100), muted });
          }
        }),
        privacy: useTopic<SystemPrivacySnapshot>(publicClient, "system.privacy"),
        network: useTopic<SystemNetworkSnapshot>(publicClient, "system.network"),
        bluetooth: useTopic<SystemBluetoothSnapshot>(publicClient, "system.bluetooth"),
        power: useTopic<SystemPowerSnapshot>(publicClient, "system.power"),
        clipboard: useTopic<ClipboardSnapshot>(publicClient, "clipboard"),
        brightness: subscribeOsd<SystemBrightnessSnapshot>(
          "system.brightness",
          (current, previous) => {
            const device = current.devices[0];
            const lastDevice = previous.devices[0];
            if (
              !device ||
              !lastDevice ||
              device.max_brightness <= 0 ||
              lastDevice.max_brightness <= 0
            )
              return;
            const ratio = device.brightness / device.max_brightness;
            if (ratio !== lastDevice.brightness / lastDevice.max_brightness) {
              showOsd({ kind: "brightness", label: "Brightness", value: Math.round(ratio * 100) });
            }
          },
        ),
        telemetry: useTopic<SystemTelemetrySnapshot>(publicClient, "system.telemetry"),
        user: useTopic<SystemUserSnapshot>(publicClient, "system.user"),
        idle: useTopic<IdleSnapshot>(publicClient, "session.idle"),
        apps: useTopic<DesktopAppsSnapshot>(publicClient, "desktop.apps"),
        imePanel: useTopic<DesktopImePanelSnapshot>(publicClient, "desktop.ime.panel"),
        sessionLock: useTopic<LockSnapshot>(publicClient, "session.lock"),
        polkit: useTopic<PolkitSnapshot>(publicClient, "session.polkit"),
      };
      createEffect(() => topics.settings.data()?.theme.motion_scheme, setGlobalMotionScheme);
      createEffect(
        () => isSessionLockActive(topics.sessionLock.data()),
        (locked) => {
          if (locked) {
            clearOverlayWithGrab();
            notificationMediaCache.clear();
          }
        },
      );
      createEffect(topics.notifications.data, (snapshot) => {
        if (!snapshot || snapshot.locked === "locked") {
          notificationMediaCache.clear();
          return;
        }
        const activeTokens = new Set<string>();
        const collect = (items: readonly NotificationItem[]) => {
          for (const item of items) {
            if (item.icon && typeof item.icon !== "string" && item.icon.kind === "blob_handle") {
              activeTokens.add(item.icon.token);
            }
            if (item.attachment?.kind === "blob_handle") {
              activeTokens.add(item.attachment.token);
            }
          }
        };
        collect(snapshot.popups);
        collect(snapshot.history);
        notificationMediaCache.retainTokens(activeTokens);
      });
      createEffect(
        () => {
          const edit = editSession();
          return edit !== null && !canEditOn(edit.monitorId);
        },
        (staleEdit) => {
          if (staleEdit) setEditSession(null);
        },
      );
    }),
  );
  const barLayout = createMemo(() => decodeBarLayout(topics.settings.data()?.bar.layout));
  const desktopWidgetSettings = createMemo(() => {
    const widgets = topics.settings.data()?.desktop_widgets;
    if (!widgets) return DEFAULT_DESKTOP_WIDGETS;
    // Project only the classic fields into the strict v1 decoder. The original topic retains
    // independently inherited Bento grids, including explicit empty output overrides.
    const { enabled, material, items, outputs } = widgets;
    const classic = {
      enabled,
      material,
      items,
      outputs: Object.fromEntries(
        Object.entries(outputs ?? {}).map(([name, layout]) => [name, { items: layout?.items }]),
      ),
    };
    return decodeDesktopWidgets(classic) ?? DEFAULT_DESKTOP_WIDGETS;
  });
  const backdropBlurEnabled = () => topics.settings.data()?.theme.backdrop_blur === true;
  const motionScheme = useGlobalMotionScheme();
  const resolvedAppearance = createMemo(() => {
    const theme = topics.theme.data();
    return resolveShellAppearance({
      theme,
      settings: topics.settings.data(),
      dark: theme?.dark ?? true,
      backdropBlur: backdropBlurEnabled() && readHostBackgroundBlurSupported(),
      reducedMotion: motionScheme() === "reduced",
    });
  });
  useSessionAppearance(resolvedAppearance);
  createEffect(
    () => resolvedAppearance().iconPack,
    (pack) => {
      setActiveIconPack(pack);
    },
  );
  onCleanup(() => setActiveIconPack("tabler"));

  const invokePublic: ShellStore["invokePublic"] = <T = unknown>(name: string, payload?: unknown) =>
    invoke(publicClient(), name, payload) as Promise<
      (CommandInvokeResult & { readonly data?: T }) | undefined
    >;

  function requestThemeCatalog(command: "theme.list" | "theme.rescan"): Promise<void> {
    const client = publicClient();
    const request = ++themeCatalogRequest;
    return invokePublic<ThemeCatalogSnapshot>(command, {}).then((result) => {
      if (
        !disposed &&
        request === themeCatalogRequest &&
        client === publicClient() &&
        result?.data
      ) {
        setThemeCatalog(result.data);
      }
    });
  }

  function currentWallpaperCatalogKey(client: ZShellClient | undefined): string {
    if (!client) return "";
    const snap = topics.wallpaper.data();
    const instanceId = client.helloInfo?.daemon_instance_id ?? "";
    return `${instanceId}:${wallpaperCatalogScanRev()}:${snap?.available ? 1 : 0}:${snap?.catalog_count ?? -1}`;
  }
  const wallpaperCatalogKey = createMemo(() => currentWallpaperCatalogKey(publicClient()));

  function loadWallpaperCatalog(options?: {
    readonly full?: boolean;
    readonly force?: boolean;
  }): Promise<WallpaperListResponse | undefined> {
    const client = publicClient();
    if (!client) return Promise.resolve(undefined);
    const full = options?.full === true;
    const force = options?.force === true;
    const key = currentWallpaperCatalogKey(client);
    if (!force && wallpaperCatalogCachedKey === key && (!full || wallpaperCatalogCachedFull)) {
      return Promise.resolve(untrack(wallpaperCatalog));
    }
    if (
      !force &&
      wallpaperCatalogInFlight &&
      wallpaperCatalogInFlight.key === key &&
      (!full || wallpaperCatalogInFlight.full)
    ) {
      return wallpaperCatalogInFlight.promise;
    }
    const seq = ++wallpaperCatalogReqSeq;
    const payload = full ? {} : { offset: 0, limit: 16 };
    const promise = invoke(client, "wallpaper.list", payload).then((result) => {
      if (wallpaperCatalogInFlight?.promise === promise) {
        wallpaperCatalogInFlight = undefined;
      }
      if (disposed || seq !== wallpaperCatalogReqSeq) return undefined;
      const data = result?.data as WallpaperListResponse | undefined;
      if (data) {
        wallpaperCatalogCachedKey = key;
        wallpaperCatalogCachedFull = full;
        setWallpaperCatalog(data);
      }
      return data;
    });
    wallpaperCatalogInFlight = { key, full, promise };
    return promise;
  }

  function rescanWallpaperCatalog(): Promise<CommandInvokeResult | undefined> {
    const keyBefore = currentWallpaperCatalogKey(publicClient());
    return invoke(publicClient(), "wallpaper.rescan", {}).then((result) => {
      if (!disposed && result && currentWallpaperCatalogKey(publicClient()) === keyBefore) {
        setWallpaperCatalogScanRev((rev) => rev + 1);
      }
      return result;
    });
  }

  onControlMessage((args): JsonValue | undefined => {
    switch (args[0]) {
      case "status":
        return {
          publicStatus: publicStatus(),
          hostStatus: hostStatus(),
          themeDark: topics.theme.data()?.dark ?? true,
          daemonVersion: publicHello()?.daemon_version ?? hostHello()?.daemon_version ?? null,
          monitors: monitors().map((monitor) => monitor.name),
          activePanel: activePanel(),
        };
      case "ping":
        return "pong";
      case "layer-namespaces":
        return getMountedShellLayerNamespaces();
      case "panel": {
        const panel = PANEL_IDS.find((id) => id === args[1]);
        if (args[1] === "close" || panel !== undefined) {
          // Solid commits signal writes after the callback unless we flush before replying.
          flush(() => (panel === undefined ? clearOverlayWithGrab() : togglePanel(panel)));
          return { activePanel: activePanel() };
        }
        break;
      }
      case "settings": {
        const action = args[1];
        if (action === "close") {
          flush(closeSettingsWindow);
          return { settingsWindowOpen: false };
        }
        if (
          action === "privacy" &&
          !pluginSettingsPages().some((page) => page.id === action || page.pluginId === action)
        ) {
          return {
            error:
              'Settings tab "privacy" was replaced. Use "settings notifications" or "settings clipboard".',
          };
        }
        flush(() =>
          openSettingsWindow(typeof action === "string" && action !== "open" ? action : undefined),
        );
        return { settingsWindowOpen: settingsWindowOpen(), settingsWindowTab: settingsWindowTab() };
      }
      case "monitor": {
        const action = args[1];
        if (action === "close") {
          flush(closeSystemMonitorWindow);
          return { systemMonitorWindowOpen: false };
        }
        flush(() => openSystemMonitorWindow(isSystemMonitorTab(action) ? action : undefined));
        return {
          systemMonitorWindowOpen: systemMonitorWindowOpen(),
          systemMonitorWindowTab: systemMonitorWindowTab(),
        };
      }
      case "power": {
        const action = args[1];
        if (action === "close") {
          flush(closePowerDialog);
          return { pendingPowerAction: null };
        }
        if (
          action === "lock" ||
          action === "suspend" ||
          action === "reboot" ||
          action === "poweroff" ||
          action === "logout"
        ) {
          flush(() => requestPowerDialog(action));
          return { pendingPowerAction: pendingPowerAction() };
        }
        break;
      }
    }
  });

  const notificationOutput = createPinnedOutput(
    monitors,
    activeMonitor,
    () => {
      const data = topics.notifications.data();
      if (!data?.popups.length || data.dnd || isSessionLockActive(topics.sessionLock.data()))
        return null;
      return topics.settings.data()?.notifications?.output ?? "active";
    },
    () => topics.settings.data()?.notifications?.output,
  );
  const notificationPopupTarget = createMemo(() => {
    const output = notificationOutput();
    const popups = topics.notifications.data()?.popups;
    if (!output || !popups) return null;
    const panel = activePanelTarget();
    return { output, popups, inPanel: panel?.id === "calendar" && panel.monitorId === output };
  });

  return {
    backdropBlurEnabled,
    resolvedAppearance,
    fetchThemePreset: (id = null) =>
      invokePublic<ThemePresetPayload | null>("theme.preset", { id }).then(
        (result) => result?.data ?? null,
      ),
    notificationPopupTarget,
    monitors,
    activeMonitor,
    powerDialogMonitor,
    recordActiveMonitor,
    notificationAnchor: (output) => notificationAnchors().get(output),
    setNotificationAnchor(output, rect) {
      setNotificationAnchors((previous) => {
        const next = new Map(previous);
        if (rect) next.set(output, rect);
        else next.delete(output);
        return next;
      });
    },
    publicClient,
    hostClient,
    mediaClient,
    publicStatus,
    hostStatus,
    mediaStatus,
    publicHello,
    hostHello,
    lastError,
    notificationMediaCache,
    themeMediaCache,
    toggleDoNotDisturb() {
      const snapshot = topics.notifications.data();
      if (snapshot?.available) void invokePublic("notifications.set-dnd", { dnd: !snapshot.dnd });
    },
    presetUndo,
    setPresetUndo,
    wallpaperCatalog,
    wallpaperCatalogKey,
    loadWallpaperCatalog,
    rescanWallpaperCatalog,
    ...topics,
    themeCatalog,
    loadThemeCatalog: () => requestThemeCatalog("theme.list"),
    rescanThemeCatalog: () => requestThemeCatalog("theme.rescan"),
    invokePublic,
    invokeHost: (name, payload) => invoke(hostClient(), name, payload),
    invokeHostResult,
    getStateTable,
    readQuickTasks,
    applyQuickTasks,
    extendKeepAwake: (seconds = 900) =>
      invoke(publicClient(), "idle.caffeine", { extend_seconds: seconds }),
    barLayout,
    desktopWidgetSettings,
    editSession,
    openLayoutEditor(session) {
      if (!canEditOn(session.monitorId)) return false;
      recordActiveMonitor(session.monitorId);
      clearOverlayWithGrab();
      closeSettingsWindow();
      setEditSession(session);
      return true;
    },
    finishLayoutEdit: () => setEditSession(null),
    activePanel,
    activePanelTarget,
    overlayKind,
    barPopupGrab,
    ungrabbedBarPopupMonitorId,
    recordBarPointerDown,
    dismissBarPopupFromCompositor,
    togglePanel,
    registerOverviewHandler,
    quickSettingsPage,
    setQuickSettingsPage,
    toggleQuickSettingsPage,
    openQuickSettingsSubpage: (page) => {
      if (isLocked()) return;
      const transition = readOverlayTransition();
      const { current, effective } = transition;
      const anchor =
        current?.kind === "panel" && current.target.id === "media"
          ? current.target
          : resolveAnchor(undefined, "quick-settings", effective);
      setQuickSettingsPage(page);
      commitPanel("quick-settings", anchor, transition);
    },
    closePanels: () => {
      const kind = overlay()?.kind;
      if (kind === "panel" || kind === "plugin") clearOverlayWithGrab();
    },
    dismissOverlay: () => clearOverlayWithGrab(),
    activePluginPanelId,
    activePluginPanelTarget,
    togglePluginPanel,
    openPluginPanel: (instanceId, monitorId, pluginId) => {
      if (isLocked()) return;
      if (monitorId) recordActiveMonitor(monitorId);
      const { current, recent } = readOverlayTransition();
      const inPlace =
        current?.kind === "plugin" &&
        current.instanceId === instanceId &&
        current.monitorId === monitorId;
      commitBarOverlay(
        {
          kind: "plugin",
          instanceId,
          ...(pluginId !== undefined ? { pluginId } : {}),
          ...(monitorId ? { monitorId } : {}),
        },
        inPlace,
        recent,
        current,
      );
    },
    closePluginPanel: () => closeOverlay("plugin"),
    activeTrayMenu,
    openTrayMenu: (target) => {
      if (isLocked()) return;
      const monitorId = target.monitorId ?? inferMonitorId(target.parentSurface, monitors());
      if (monitorId) recordActiveMonitor(monitorId);
      const { current, recent } = readOverlayTransition();
      const inPlace =
        current?.kind === "tray" &&
        current.target.itemId === target.itemId &&
        current.target.parentSurface === target.parentSurface;
      commitBarOverlay({ kind: "tray", target }, inPlace, recent, current);
    },
    closeTrayMenu: () => closeOverlay("tray"),
    activeTrayOverflow,
    openTrayOverflow: (target) => {
      if (isLocked()) return;
      const monitorId = target.monitorId ?? inferMonitorId(target.parentSurface, monitors());
      if (monitorId) recordActiveMonitor(monitorId);
      const { current, recent, effective } = readOverlayTransition();
      if (
        effective?.kind === "tray-overflow" &&
        effective.target.parentSurface === target.parentSurface
      ) {
        clearOverlayWithGrab();
        return;
      }
      commitBarOverlay({ kind: "tray-overflow", target }, false, recent, current);
    },
    closeTrayOverflow: () => closeOverlay("tray-overflow"),
    activeBarMore,
    toggleBarMore: (target) => {
      if (isLocked()) return;
      recordActiveMonitor(target.monitorId);
      const { current, recent, effective } = readOverlayTransition();
      if (
        effective?.kind === "bar-more" &&
        effective.target.parentSurface === target.parentSurface
      ) {
        clearOverlayWithGrab();
        return;
      }
      commitBarOverlay({ kind: "bar-more", target }, false, recent, current);
    },
    closeBarMore: () => closeOverlay("bar-more"),
    activeImeMenu,
    openImeMenu: (target) => {
      if (isLocked()) return;
      const monitorId = target.monitorId ?? inferMonitorId(target.parentSurface, monitors());
      if (monitorId) recordActiveMonitor(monitorId);
      const { current, recent } = readOverlayTransition();
      const inPlace =
        current?.kind === "ime" && current.target.parentSurface === target.parentSurface;
      commitBarOverlay({ kind: "ime", target }, inPlace, recent, current);
    },
    closeImeMenu: () => closeOverlay("ime"),
    pendingPowerAction,
    requestPowerDialog,
    closePowerDialog,
    activeOsd,
    showOsd,
    pluginBarWidgets,
    registerPluginBarWidget,
    pluginSettingsPages,
    registerPluginSettingsPage,
    pluginRuntimeErrors,
    reportPluginRuntimeError,
    clearPluginRuntimeErrors,
    pluginUpdatesCount,
    setPluginUpdatesCount,
    settingsWindowOpen,
    settingsWindowTab,
    settingsSubpage,
    setSettingsSubpage,
    openSettingsWindow,
    closeSettingsWindow,
    systemMonitorWindowOpen,
    systemMonitorWindowTab,
    openSystemMonitorWindow,
    closeSystemMonitorWindow,
  };
}

export const ShellProvider = createContext<ShellStore | undefined>();

export function useShellStore(): ShellStore {
  const store = useContext(ShellProvider);
  if (!store) throw new Error("useShellStore requires a ShellProvider");
  return store;
}

/**
 * Pins an overlay to the active output when its session starts.
 * Tracks monitor hotplug, but samples focus only when acquiring an output.
 */
export function usePinnedOutput<K = true>(
  sessionKey: Accessor<K | null | undefined>,
  preferredConnector?: Accessor<string | undefined>,
): Accessor<string | null> {
  const { monitors, activeMonitor } = useShellStore();
  return createPinnedOutput(monitors, activeMonitor, sessionKey, preferredConnector);
}

function createPinnedOutput<K>(
  monitors: ShellStore["monitors"],
  activeMonitor: ShellStore["activeMonitor"],
  sessionKey: Accessor<K | null | undefined>,
  preferredConnector?: Accessor<string | undefined>,
): Accessor<string | null> {
  const pinned = createMemo<PinnedOutputState<K>>((previous) => {
    const key = sessionKey() ?? null;
    return resolvePinnedOutput(previous, key, key === null ? [] : monitors(), () =>
      untrack(() => {
        const connector = preferredConnector?.();
        const preferred =
          connector && connector !== "active"
            ? monitors().find((m) => m.name === connector)
            : undefined;
        return (preferred ?? activeMonitor())?.id ?? null;
      }),
    );
  });
  return () => pinned().outputId;
}
