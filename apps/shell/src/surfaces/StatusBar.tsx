import {
  Button,
  For,
  Image,
  Show,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  getWindowRect,
  observeGeometry,
  onCleanup,
  untrack,
  type Accessor,
  type NativeChild,
  type NativeContextMenuEvent,
  type NativePointerDownEvent,
  type Monitor,
  type NativeNode,
  type NativeStyle,
  type NativeWheelEvent,
  type NativeWindowRect,
} from "@hewel/zgui";
import { ShellLayerSurface, useDaemonMedia } from "@z-shell/sdk/zgui";
import { activateTrayItemWithFallback } from "../activation.ts";
import {
  BAR_ZONES,
  decodeBarLayout,
  resolveBarItems,
  type BarBuiltin,
  type BarItemOccurrence,
  type BarLayoutItem,
  type BarZone,
} from "../bar-items.ts";
import { MiniSparkline, SplitDualArcGauge } from "../charts/TelemetryCharts.tsx";
import { MediaEqIcon, ShellIcon } from "../icons.tsx";
import { SPRING_EPSILON, createEnterProgress, createM3Spring, useMotionScheme } from "../motion.ts";
import { useShellStore, type PluginBarWidgetSlot } from "../store.ts";
import { useShellTheme } from "../theme.ts";
import {
  DEFAULT_BAR_SETTINGS,
  barPluginOutputMatches,
  computeMemoryBreakdown,
  filterWorkspacesForMonitor,
  findActiveWindowForMonitor,
  formatBarClock,
  formatSurfaceName,
  hasTrayMenu,
  isImeTrayItem,
  isMediaPlayerAudible,
  partitionTrayItems,
  resolveBarLayout,
  resolveBarPopupAnchor,
  resolveDesktopApp,
  resolveMonitorLogicalSize,
  resolveWorkspaceLabel,
  selectActiveMediaPlayer,
  type ResolvedBarLayout,
  type TrayItem,
  type WaylandWindow,
  type WaylandWorkspace,
} from "../topics.ts";
import {
  BarZoneTrack,
  contextHandlers,
  contextRect,
  type BarTrackGroup,
  type OpenContext,
  type SecondaryBarAction,
} from "./bar-customize/BarZoneTrack.tsx";
import {
  barDragBridge,
  barSurfaceOrigin,
  offsetRect,
  orderedMeasuredZones,
  type MeasuredBarItem,
} from "./bar-customize/drag.ts";
import { barEditor, rememberBarContextAction } from "./bar-customize/editor.ts";
import { itemIdentity } from "./bar-customize/model.ts";
import styles from "./StatusBar.module.css";

interface BarClock {
  readonly horizontal: string;
  readonly hours: string;
  readonly minutes: string;
  readonly seconds: string;
}

type StyleObj = Exclude<NativeStyle, string>;
type TrackBlurNode = (node: NativeNode) => () => void;

function useBlurRef(track: TrackBlurNode): (node: NativeNode) => void {
  let detach: (() => void) | undefined;
  onCleanup(() => {
    detach?.();
    detach = undefined;
  });
  return (node) => {
    detach?.();
    detach = track(node);
  };
}

function Divider(props: { vertical: boolean; short?: boolean }) {
  return (
    <box
      ariaHidden
      data-vertical={props.vertical ? "true" : "false"}
      data-short={props.short ? "true" : "false"}
      class={styles.divider}
    />
  );
}

function wheelDirection(event: NativeWheelEvent): number {
  return Math.sign(
    Math.abs(event.delta.y) >= Math.abs(event.delta.x) ? event.delta.y : event.delta.x,
  );
}

const WS_SLOT_WIDTH_H = 24;
const WS_SLOT_GAP = 2;

function WorkspaceButton(props: {
  workspace: WaylandWorkspace;
  ordinalIndex: number;
  vertical: boolean;
  docked: boolean;
  workspaceNumbers: boolean;
  activate: () => void;
  registerNode: (id: number, node: NativeNode) => void;
}) {
  const scheme = useMotionScheme();
  const activeFade = createM3Spring(() => (props.workspace.active ? 1 : 0), "fastEffects", {
    scheme,
  });
  const label = () =>
    resolveWorkspaceLabel(props.workspace, props.workspaceNumbers, props.ordinalIndex);
  const compact = () => props.docked || props.vertical;
  return (
    <Button
      ref={(node) => props.registerNode(props.workspace.workspace_id, node)}
      testId={`ws-${props.workspace.workspace_id}`}
      ariaLabel={label() ? `Workspace ${label()}` : `Workspace ${props.ordinalIndex + 1}`}
      onClick={props.activate}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      data-wide-active={
        !props.vertical && props.workspace.active && label().length > 1 ? "true" : "false"
      }
      class={styles.wsButton}
    >
      <box data-press-visual="compact" ariaHidden class={styles.wsButtonInner}>
        <Show
          when={props.workspace.active}
          fallback={
            <box
              testId={`ws-dot-${props.workspace.workspace_id}`}
              ariaHidden
              data-compact={compact() ? "true" : "false"}
              data-urgent={props.workspace.urgent ? "true" : "false"}
              class={styles.wsDot}
              style={{
                opacity: props.workspace.urgent ? 1 : Math.max(0.15, (1 - activeFade()) * 0.55),
                transform:
                  scheme() === "reduced" ? "none" : `scale(${(1 - activeFade() * 0.3).toFixed(4)})`,
              }}
            />
          }
        >
          <Show
            when={label().length > 0}
            fallback={
              <box
                testId={`ws-cutout-${props.workspace.workspace_id}`}
                ariaHidden
                data-compact={compact() ? "true" : "false"}
                data-docked={props.docked ? "true" : "false"}
                class={styles.wsCutout}
                style={{ opacity: Math.max(0, Math.min(1, activeFade())) }}
              />
            }
          >
            <text
              data-vertical={props.vertical ? "true" : "false"}
              data-urgent={props.workspace.urgent ? "true" : "false"}
              class={styles.wsActiveLabel}
              style={{ opacity: Math.max(0, Math.min(1, activeFade())) }}
            >
              {label()}
            </text>
          </Show>
        </Show>
      </box>
    </Button>
  );
}

function WorkspaceTrack(props: {
  workspaces: Accessor<readonly WaylandWorkspace[]>;
  vertical: boolean;
  docked: boolean;
  workspaceNumbers: boolean;
  activate: (id: number) => void;
}) {
  const scheme = useMotionScheme();
  const indexedWorkspaces = createMemo(() =>
    props.workspaces().map((workspace, ordinalIndex) => ({ workspace, ordinalIndex })),
  );
  const activeIndex = createMemo(() => props.workspaces().findIndex((ws) => ws.active));
  const activeWorkspace = createMemo(() => {
    const idx = activeIndex();
    return idx >= 0 ? props.workspaces()[idx] : undefined;
  });
  let trackNode: NativeNode | undefined;
  const buttonNodes = new Map<number, NativeNode>();
  const registerNode = (id: number, node: NativeNode) => {
    buttonNodes.set(id, node);
  };

  const fallbackRect = (): { readonly offset: number; readonly size: number } => {
    const idx = Math.max(0, activeIndex());
    const ws = activeWorkspace();
    if (props.vertical) {
      const btnSize = props.docked ? 24 : 28;
      return { offset: idx * (btnSize + WS_SLOT_GAP), size: btnSize };
    }
    const minSlot = WS_SLOT_WIDTH_H;
    const label = ws ? resolveWorkspaceLabel(ws, props.workspaceNumbers, idx) : "";
    const estWidth = label.length > 1 ? Math.max(minSlot, label.length * 7 + 12) : minSlot;
    return { offset: idx * (minSlot + WS_SLOT_GAP), size: estWidth };
  };

  const measureActiveRect = (): { readonly offset: number; readonly size: number } | null => {
    const ws = activeWorkspace();
    if (!ws || !trackNode) return null;
    const btn = buttonNodes.get(ws.workspace_id);
    if (!btn) return null;
    const trackRect = getWindowRect(trackNode);
    const btnRect = getWindowRect(btn);
    if (!trackRect || !btnRect || btnRect.width <= 1 || btnRect.height <= 1) return null;
    if (props.vertical) {
      return { offset: btnRect.y - trackRect.y, size: btnRect.height };
    }
    return { offset: btnRect.x - trackRect.x, size: Math.max(WS_SLOT_WIDTH_H, btnRect.width) };
  };

  const [targetOffset, setTargetOffset] = createSignal(fallbackRect().offset);
  const [targetSize, setTargetSize] = createSignal(fallbackRect().size);
  const slideOffset = createM3Spring(targetOffset, "fastSpatial", {
    scheme,
    epsilon: SPRING_EPSILON.px,
  });
  const slideSize = createM3Spring(targetSize, "fastSpatial", {
    scheme,
    epsilon: SPRING_EPSILON.px,
  });
  const pillOpacity = createM3Spring(() => (activeIndex() >= 0 ? 1 : 0), "fastEffects", { scheme });

  let initialized = false;
  createEffect(
    () =>
      [
        activeWorkspace()?.workspace_id,
        props.workspaces().length,
        props.vertical,
        props.docked,
        props.workspaceNumbers,
      ] as const,
    ([activeId]) => {
      if (activeId === undefined) return;
      const shouldJump = !initialized;
      initialized = true;
      const apply = (snap: boolean) => {
        const next = measureActiveRect() ?? fallbackRect();
        if (snap) {
          slideOffset.jump(next.offset);
          slideSize.jump(next.size);
          pillOpacity.jump(1);
        }
        setTargetOffset(next.offset);
        setTargetSize(next.size);
      };
      apply(shouldJump);
      queueMicrotask(() => apply(shouldJump));
    },
  );

  return (
    <box
      ref={(node) => {
        trackNode = node;
      }}
      data-vertical={props.vertical ? "true" : "false"}
      class={styles.wsTrack}
    >
      <box
        data-active-indicator="true"
        ariaHidden
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-urgent={activeWorkspace()?.urgent ? "true" : "false"}
        class={styles.wsIndicator}
        style={
          props.vertical
            ? {
                height: `${Math.max(props.docked ? 24 : 28, slideSize()).toFixed(2)}px`,
                opacity: Math.max(0, Math.min(1, pillOpacity())),
                transform: `translateY(${slideOffset().toFixed(2)}px)`,
              }
            : {
                width: `${Math.max(WS_SLOT_WIDTH_H, slideSize()).toFixed(2)}px`,
                opacity: Math.max(0, Math.min(1, pillOpacity())),
                transform: `translateX(${slideOffset().toFixed(2)}px)`,
              }
        }
      />
      <For each={indexedWorkspaces()} keyed={(entry) => entry.workspace.workspace_id}>
        {(entry) => (
          <WorkspaceButton
            workspace={entry().workspace}
            ordinalIndex={entry().ordinalIndex}
            vertical={props.vertical}
            docked={props.docked}
            workspaceNumbers={props.workspaceNumbers}
            activate={() => props.activate(entry().workspace.workspace_id)}
            registerNode={registerNode}
          />
        )}
      </For>
    </box>
  );
}

function ActiveWindowPill(props: {
  window: Accessor<WaylandWindow>;
  vertical: boolean;
  docked: boolean;
  trackBlur: TrackBlurNode;
}) {
  const { apps, mediaClient } = useShellStore();
  const app = createMemo(() => resolveDesktopApp(apps.data()?.apps, props.window().app_id));
  const { src } = useDaemonMedia(mediaClient, () => app()?.icon, {
    fetchCommand: "launcher.fetch-blob",
  });
  const blurRef = useBlurRef((node) => props.trackBlur(node));
  return (
    <box
      ref={blurRef}
      testId="bar-active-window"
      ariaLabel={props.window().title}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={cx(styles.segment, styles.segmentSurface, styles.activeWindow)}
    >
      <Show
        when={src()}
        fallback={
          props.vertical ? (
            <box data-docked={props.docked ? "true" : "false"} class={styles.activeWindowFallback}>
              <ShellIcon name="terminal" size={14} color="var(--color-primary)" />
            </box>
          ) : (
            <ShellIcon name="terminal" size={16} color="var(--color-primary)" />
          )
        }
      >
        {(image) => (
          <Image
            ariaHidden
            src={image()}
            data-vertical={props.vertical ? "true" : "false"}
            class={styles.activeWindowIcon}
          />
        )}
      </Show>
      <Show when={!props.vertical}>
        <text testId="bar-active-window-title" class={styles.activeWindowTitle}>
          {props.window().title ?? app()?.title ?? props.window().app_id}
        </text>
      </Show>
    </box>
  );
}

function TrayButton(props: {
  item: TrayItem;
  vertical: boolean;
  docked: boolean;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
  openContext: OpenContext;
}) {
  const { mediaClient, invokePublic, openTrayMenu } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => props.item.icon, {
    fetchCommand: "tray.fetch-blob",
  });
  const anchorFor = (node: NativeNode): NativeWindowRect =>
    resolveBarPopupAnchor(props.layout, { align: "target", targetRect: getWindowRect(node) });
  const fallbackLetter = () => {
    const trimmed = props.item.title?.trim() ?? "";
    const first = trimmed ? Array.from(trimmed)[0] : undefined;
    return first && /^[\p{L}\p{N}]$/u.test(first) ? first.toUpperCase() : null;
  };
  const large = () => props.vertical && !props.docked;
  return (
    <Button
      testId={`tray-item-${props.item.id}`}
      ariaLabel={props.item.title || props.item.id}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={styles.trayButton}
      onClick={(event) => {
        const { item, monitorId, surfaceName } = props;
        const anchorRect = anchorFor(event.currentTarget);
        if (item.item_is_menu && hasTrayMenu(item)) {
          event.stopPropagation();
          openTrayMenu({ itemId: item.id, monitorId, parentSurface: surfaceName, anchorRect });
        } else {
          activateTrayItemWithFallback(invokePublic, item.id, () => {
            openTrayMenu({
              itemId: item.id,
              monitorId,
              parentSurface: surfaceName,
              anchorRect,
            });
          });
        }
      }}
      {...contextHandlers((event) =>
        props.openContext(event, {
          label: `Open ${props.item.title || "tray item"} menu`,
          run: (anchorRect) => {
            const item = props.item;
            if (hasTrayMenu(item)) {
              openTrayMenu({
                itemId: item.id,
                monitorId: props.monitorId,
                parentSurface: props.surfaceName,
                anchorRect,
              });
            } else {
              void invokePublic("tray.context-menu", { id: item.id });
            }
          },
        }),
      )}
    >
      <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
        <Show
          when={src()}
          fallback={
            <Show
              when={fallbackLetter()}
              fallback={
                <box data-large={large() ? "true" : "false"} class={styles.trayFallback}>
                  <ShellIcon name="apps" size={12} color="var(--color-on-surface-variant)" />
                </box>
              }
            >
              {(letter) => (
                <box data-large={large() ? "true" : "false"} class={styles.trayLetterFallback}>
                  <text>{letter()}</text>
                </box>
              )}
            </Show>
          }
        >
          {(image) => (
            <Image
              src={image()}
              data-large={large() ? "true" : "false"}
              class={styles.trayIconImage}
            />
          )}
        </Show>
      </box>
    </Button>
  );
}

function NotificationBadgePill(props: {
  count: number;
  dnd: boolean;
  vertical: boolean;
  docked?: boolean;
  onActiveContainer?: boolean;
}) {
  const scheme = useMotionScheme();
  const pop = createEnterProgress("fastSpatial", { scheme });
  return (
    <box
      testId="bar-notifications-badge"
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      data-on-active={props.onActiveContainer ? "true" : "false"}
      class={styles.notificationBadge}
      style={{
        transform: scheme() === "reduced" ? "none" : `scale(${(0.7 + pop() * 0.3).toFixed(4)})`,
      }}
    >
      <ShellIcon
        name={props.dnd ? "bellOff" : "bell"}
        size={props.vertical ? 10 : props.docked ? 11 : 12}
        color="var(--color-on-primary-container)"
      />
      <text
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        class={styles.notificationCount}
      >
        {props.count}
      </text>
    </box>
  );
}

function ClockPill(props: {
  vertical: boolean;
  docked: boolean;
  active: boolean;
  clock: Accessor<BarClock>;
  seconds: boolean;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
  trackBlur: TrackBlurNode;
}) {
  const { notifications, togglePanel, setNotificationAnchor } = useShellStore();
  const count = () => notifications.data()?.history.length ?? 0;
  const dnd = () => notifications.data()?.dnd ?? false;
  const hasBadge = () => count() > 0 || dnd();
  const blurRef = useBlurRef((node) => {
    const detach = props.trackBlur(node);
    const output = props.monitorId;
    const stop = observeGeometry(node, "borderBox", (rect) => setNotificationAnchor(output, rect));
    return () => {
      stop();
      detach();
      setNotificationAnchor(output, undefined);
    };
  });
  return (
    <Button
      ref={blurRef}
      testId="bar-clock"
      ariaLabel={props.clock().horizontal}
      data-bar-segment={props.docked ? "docked" : "floating"}
      data-active={props.active ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      data-has-badge={hasBadge() ? "true" : "false"}
      class={cx(styles.segment, styles.clockButton)}
      onClick={(event) => {
        event.stopPropagation();
        togglePanel("calendar", {
          monitorId: props.monitorId,
          parentSurface: props.surfaceName,
          anchorRect: resolveBarPopupAnchor(props.layout, {
            align: "target",
            targetRect: getWindowRect(event.currentTarget),
          }),
        });
      }}
    >
      <box
        data-press-visual="compact"
        data-vertical={props.vertical ? "true" : "false"}
        class={styles.clockInner}
      >
        <Show
          when={props.vertical}
          fallback={
            <text testId="bar-clock-text" class={styles.clockText}>
              {props.clock().horizontal}
            </text>
          }
        >
          <box testId="bar-clock-text" class={styles.clockStack}>
            <text class={styles.clockDigit}>{props.clock().hours}</text>
            <text class={styles.clockDigit}>{props.clock().minutes}</text>
            <Show when={props.seconds}>
              <text class={styles.clockSeconds}>{props.clock().seconds}</text>
            </Show>
          </box>
        </Show>
        <Show when={hasBadge()}>
          <Divider vertical={props.vertical} short />
          <NotificationBadgePill
            count={count()}
            dnd={dnd()}
            vertical={props.vertical}
            docked={props.docked}
            onActiveContainer={props.active && props.docked}
          />
        </Show>
      </box>
    </Button>
  );
}

function SystemMonitorTrigger(props: {
  vertical: boolean;
  docked: boolean;
  active: boolean;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
  trackBlur: TrackBlurNode;
}) {
  const { telemetry, togglePanel } = useShellStore();
  const blurRef = useBlurRef((node) => props.trackBlur(node));
  const cpuPct = () => telemetry.data()?.cpu_usage_percent ?? null;
  const ramPct = () => computeMemoryBreakdown(telemetry.data()?.memory)?.usedPercent ?? null;
  const cpuLabel = () => (cpuPct() === null ? "—" : `${Math.round(cpuPct()!)}%`);
  const ramLabel = () => (ramPct() === null ? "—" : `${Math.round(ramPct()!)}%`);
  const sparkline = () => telemetry.data()?.history?.window_60s.cpu_percent ?? null;
  const onActiveDocked = () => props.active && props.docked;

  return (
    <Button
      ref={blurRef}
      testId="bar-sysmon"
      ariaLabel={`System monitor · CPU ${cpuLabel()} · RAM ${ramLabel()}`}
      data-bar-segment={props.docked ? "docked" : "floating"}
      data-active={props.active ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={cx(styles.segment, styles.sysmonButton)}
      onClick={(event) => {
        event.stopPropagation();
        togglePanel("system-monitor", {
          monitorId: props.monitorId,
          parentSurface: props.surfaceName,
          anchorRect: resolveBarPopupAnchor(props.layout, {
            align: "target",
            targetRect: getWindowRect(event.currentTarget),
          }),
        });
      }}
    >
      <Show
        when={props.vertical}
        fallback={
          <row data-press-visual="compact" class={styles.sysmonRow}>
            <box
              ariaHidden
              data-docked={props.docked ? "true" : "false"}
              data-on-active={onActiveDocked() ? "true" : "false"}
              class={styles.sysmonBadge}
            >
              <ShellIcon name="pulse" size={13} color="var(--color-on-primary-container)" />
            </box>
            <text
              testId="bar-sysmon-cpu"
              data-tabular="true"
              data-on-active={onActiveDocked() ? "true" : "false"}
              class={styles.sysmonCpu}
            >
              {cpuLabel()}
            </text>
            <Show when={sparkline()}>
              {(series) => (
                <MiniSparkline
                  values={series()}
                  color={
                    onActiveDocked() ? "var(--color-on-primary-container)" : "var(--color-primary)"
                  }
                />
              )}
            </Show>
            <Divider vertical={false} short />
            <text
              testId="bar-sysmon-ram"
              data-tabular="true"
              data-on-active={onActiveDocked() ? "true" : "false"}
              class={styles.sysmonRam}
            >
              {ramLabel()}
            </text>
          </row>
        }
      >
        <box data-press-visual="compact" class={styles.pressInner}>
          <SplitDualArcGauge
            cpuPercent={cpuPct()}
            ramPercent={ramPct()}
            size={props.docked ? 26 : 30}
            iconColor={
              onActiveDocked() ? "var(--color-on-primary-container)" : "var(--color-on-surface)"
            }
          />
        </box>
      </Show>
    </Button>
  );
}

interface BarModuleProps {
  vertical: boolean;
  docked: boolean;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
  openContext: OpenContext;
}

function ImeIndicator(props: BarModuleProps) {
  const store = useShellStore();
  const vertical = () => String(props.vertical);
  const docked = () => String(props.docked);
  return (
    <Button
      testId="bar-ime"
      ariaLabel="Input method"
      ariaHasPopup="menu"
      data-vertical={vertical()}
      data-docked={docked()}
      data-active={store.activeImeMenu()?.parentSurface === props.surfaceName ? "true" : "false"}
      class={styles.imeButton}
      onClick={() => void store.invokePublic("ime.toggle", {})}
      {...contextHandlers((event) =>
        props.openContext(event, {
          label: "Input method menu",
          run: (anchorRect) =>
            store.openImeMenu({
              monitorId: props.monitorId,
              parentSurface: props.surfaceName,
              anchorRect,
            }),
        }),
      )}
    >
      <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
        <text>{store.ime.data()?.active_im?.short_label || "EN"}</text>
      </box>
    </Button>
  );
}

function SystemIndicator(props: BarModuleProps & { id: "keep_awake" | "privacy" }) {
  const store = useShellStore();
  const awake = () => props.id === "keep_awake";
  return (
    <Button
      testId={awake() ? "bar-keep-awake" : "bar-privacy"}
      ariaLabel={awake() ? "Keep awake active" : "Microphone in use"}
      data-vertical={String(props.vertical)}
      data-docked={String(props.docked)}
      class={cx(styles.sysBtn, !awake() && styles.privacyButton)}
      onClick={(event) => {
        event.stopPropagation();
        if (awake()) store.openSettingsWindow("idle");
        else
          store.toggleQuickSettingsPage("sound", {
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: resolveBarPopupAnchor(props.layout, {
              align: "target",
              targetRect: getWindowRect(event.currentTarget),
            }),
          });
      }}
    >
      <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
        <ShellIcon
          name={awake() ? "coffee" : "mic"}
          size={14}
          color={awake() ? "var(--color-primary)" : "var(--color-on-error-container)"}
        />
      </box>
    </Button>
  );
}

function SystemPill(props: BarModuleProps) {
  const {
    network,
    bluetooth,
    audio,
    power,
    activePanel,
    activePanelTarget,
    quickSettingsPage,
    togglePanel,
    toggleQuickSettingsPage,
    invokePublic,
  } = useShellStore();
  let systemNode: NativeNode | undefined;
  const anchorFor = (targetNode: NativeNode): NativeWindowRect =>
    resolveBarPopupAnchor(props.layout, {
      align: "end",
      targetRect: getWindowRect(props.vertical ? (systemNode ?? targetNode) : targetNode),
    });
  const qsOpenHere = () =>
    activePanel() === "quick-settings" &&
    (activePanelTarget()?.parentSurface === props.surfaceName ||
      activePanelTarget()?.monitorId === props.monitorId);
  const batteryPanelHere = () =>
    activePanel() === "battery" &&
    (activePanelTarget()?.parentSurface === props.surfaceName ||
      activePanelTarget()?.monitorId === props.monitorId);
  const networkActive = () => qsOpenHere() && quickSettingsPage() === "wifi";
  const bluetoothActive = () => qsOpenHere() && quickSettingsPage() === "bluetooth";
  const audioActive = () => qsOpenHere() && quickSettingsPage() === "sound";
  const batteryActive = () =>
    batteryPanelHere() || (qsOpenHere() && quickSettingsPage() === "battery");
  const mainQsActive = () => qsOpenHere() && quickSettingsPage() === "main";
  const networkIcon = createMemo(() => {
    const state = network.data();
    if (!state?.available) return "wifiOff";
    if (state.ethernet.some((device) => device.carrier)) return "ethernet";
    return state.wifi.enabled && state.wifi.hardware_enabled ? "wifi" : "wifiOff";
  });
  const bluetoothPowered = createMemo(
    () => bluetooth.data()?.adapters.some((adapter) => adapter.powered) ?? false,
  );
  const bluetoothConnected = createMemo(
    () => bluetooth.data()?.devices.some((device) => device.connected) ?? false,
  );
  const sink = createMemo(() => {
    const state = audio.data();
    return state?.sinks.find((device) => device.name === state.default_sink);
  });
  const audioIcon = createMemo(() => {
    const device = sink();
    return !device || device.muted || device.volume <= 0
      ? "volumeMute"
      : device.volume < 0.5
        ? "volumeLow"
        : "volumeHigh";
  });

  return (
    <box
      ref={(node) => {
        systemNode = node;
      }}
      testId="bar-system"
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={styles.systemControls}
    >
      <Button
        testId="bar-network"
        ariaLabel="Network settings"
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-active={networkActive() ? "true" : "false"}
        class={styles.sysBtn}
        onClick={(event) => {
          event.stopPropagation();
          toggleQuickSettingsPage("wifi", {
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: anchorFor(event.currentTarget),
          });
        }}
      >
        <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
          <ShellIcon
            name={networkIcon()}
            size={15}
            color={
              networkActive()
                ? "var(--color-on-primary-container)"
                : networkIcon() === "wifiOff"
                  ? "var(--color-on-surface-variant)"
                  : "var(--color-on-surface)"
            }
          />
        </box>
      </Button>
      <Button
        testId="bar-bluetooth"
        ariaLabel="Bluetooth settings"
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-active={bluetoothActive() ? "true" : "false"}
        class={styles.sysBtn}
        onClick={(event) => {
          event.stopPropagation();
          toggleQuickSettingsPage("bluetooth", {
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: anchorFor(event.currentTarget),
          });
        }}
      >
        <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
          <ShellIcon
            name={bluetoothPowered() || bluetoothConnected() ? "bluetooth" : "bluetoothOff"}
            size={15}
            color={
              bluetoothActive()
                ? "var(--color-on-primary-container)"
                : bluetoothConnected()
                  ? "var(--color-primary)"
                  : bluetoothPowered()
                    ? "var(--color-on-surface)"
                    : "var(--color-on-surface-variant)"
            }
          />
        </box>
      </Button>
      <Button
        testId="bar-audio"
        ariaLabel="Audio settings"
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-active={audioActive() ? "true" : "false"}
        class={styles.sysBtn}
        onClick={(event) => {
          event.stopPropagation();
          toggleQuickSettingsPage("sound", {
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: anchorFor(event.currentTarget),
          });
        }}
        onWheel={(event) => {
          const device = sink();
          const direction = wheelDirection(event);
          if (!device || direction === 0) return;
          event.preventDefault();
          const volume = Math.max(0, Math.min(1, device.volume - direction * 0.05));
          void invokePublic("audio.set-volume", { kind: "sink", index: device.index, volume });
        }}
        {...contextHandlers((event) => {
          const device = sink();
          props.openContext(
            event,
            device && {
              label: device.muted ? "Unmute audio" : "Mute audio",
              run: () =>
                void invokePublic("audio.set-mute", {
                  kind: "sink",
                  index: device.index,
                  muted: !device.muted,
                }),
            },
          );
        })}
      >
        <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
          <ShellIcon
            name={audioIcon()}
            size={15}
            color={audioActive() ? "var(--color-on-primary-container)" : "var(--color-on-surface)"}
          />
        </box>
      </Button>
      <Show when={power.data()?.battery}>
        {(battery) => (
          <Button
            testId="bar-battery"
            ariaLabel="Battery"
            data-vertical={props.vertical ? "true" : "false"}
            data-docked={props.docked ? "true" : "false"}
            data-active={batteryActive() ? "true" : "false"}
            class={styles.batteryButton}
            onClick={(event) => {
              event.stopPropagation();
              togglePanel("battery", {
                monitorId: props.monitorId,
                parentSurface: props.surfaceName,
                anchorRect: anchorFor(event.currentTarget),
              });
            }}
          >
            <box
              data-press-visual="compact"
              ariaHidden
              data-vertical={props.vertical ? "true" : "false"}
              class={styles.batteryInner}
            >
              <ShellIcon
                name={
                  battery().state === "charging" || battery().state === "full"
                    ? "batteryCharging"
                    : "battery"
                }
                size={15}
                color={
                  batteryActive()
                    ? "var(--color-on-primary-container)"
                    : battery().state === "discharging" && (battery().percentage ?? 100) < 20
                      ? "var(--color-error)"
                      : battery().state === "charging"
                        ? "var(--color-primary)"
                        : "var(--color-on-surface)"
                }
              />
              <text testId="bar-battery-text" data-tabular="true" class={styles.batteryText}>
                {battery().percentage == null ? "—" : `${Math.round(battery().percentage ?? 0)}%`}
              </text>
            </box>
          </Button>
        )}
      </Show>
      <Button
        testId="bar-quick-settings"
        ariaLabel="Quick settings"
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-active={mainQsActive() ? "true" : "false"}
        class={styles.sysBtn}
        onClick={(event) => {
          event.stopPropagation();
          toggleQuickSettingsPage("main", {
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: anchorFor(event.currentTarget),
          });
        }}
      >
        <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
          <ShellIcon
            name="tune"
            size={15}
            color={mainQsActive() ? "var(--color-on-primary-container)" : "var(--color-on-surface)"}
          />
        </box>
      </Button>
    </box>
  );
}

function PluginSlotIsland(props: {
  slot: PluginBarWidgetSlot;
  vertical: boolean;
  docked: boolean;
  monitorId: string;
  trackBlur: TrackBlurNode;
}) {
  const { activePluginPanelTarget } = useShellStore();
  const blurRef = useBlurRef((node) => props.trackBlur(node));
  const active = () => {
    const target = activePluginPanelTarget();
    return Boolean(
      target &&
      props.slot.pluginId &&
      target.pluginId === props.slot.pluginId &&
      (target.monitorId == null || target.monitorId === props.monitorId),
    );
  };
  return (
    <box
      ref={blurRef}
      testId={`bar-plugin-slot-${props.slot.id}`}
      data-active={active() ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      onClick={(event) => event.stopPropagation()}
      class={cx(styles.segment, styles.segmentSurface, styles.pluginSlot)}
    >
      {props.slot.render({ vertical: props.vertical })}
    </box>
  );
}

function BarContent(props: {
  monitor: Monitor;
  layout: ResolvedBarLayout;
  launcher: boolean;
  workspaceNumbers: boolean;
  clock: Accessor<BarClock>;
  seconds: boolean;
  trackBlur: TrackBlurNode;
}) {
  const store = useShellStore();
  const { activePanel, togglePanel, dismissOverlay, invokePublic } = store;
  useShellTheme(store.theme.data, store.backdropBlurEnabled);
  const vertical = createMemo(() => props.layout.isVertical);
  const docked = createMemo(() => props.layout.style === "docked");
  const surfaceName = () => formatSurfaceName("bar", props.monitor.id);
  const workspaces = createMemo(() =>
    filterWorkspacesForMonitor(store.workspaces.data(), store.outputs.data(), props.monitor.name),
  );
  const activeWindow = createMemo(() =>
    findActiveWindowForMonitor(store.windows.data(), store.outputs.data(), props.monitor.name),
  );
  const player = createMemo(() => selectActiveMediaPlayer(store.media.data()));
  const mediaLabel = createMemo(() => {
    const active = player();
    return active
      ? [active.metadata.title, active.metadata.artists.join(", ")].filter(Boolean).join(" — ") ||
          active.identity
      : "";
  });
  const editor = barEditor(store);
  const draft = () => editor.state().draft;
  const config = () => editor.state().settings;
  const resolved = createMemo(() =>
    resolveBarItems(
      decodeBarLayout(config().layout),
      config().plugins,
      store.pluginBarWidgets(),
      props.monitor,
    ),
  );
  const livePlugins = createMemo(() => {
    const plugins = new Map<string, PluginBarWidgetSlot>();
    for (const zone of BAR_ZONES) {
      for (const item of resolved()[zone]) {
        if (item.kind === "plugin") plugins.set(itemIdentity(item), item.registration);
      }
    }
    return plugins;
  });
  const showImeIndicator = createMemo(() =>
    Boolean(store.ime.data()?.available && store.ime.data()?.mode !== "disabled"),
  );
  const trayItems = createMemo(() =>
    (store.tray.data()?.items ?? []).filter((item) => !(showImeIndicator() && isImeTrayItem(item))),
  );
  const trayPartition = createMemo(() =>
    partitionTrayItems(trayItems(), store.settings.data()?.bar.tray),
  );
  const activateWorkspace = (id: number) => {
    void invokePublic("wayland.workspace.activate", { workspace_id: id });
  };

  const editSession = createMemo(() => {
    const session = store.editSession();
    return session?.kind === "bar" && session.monitorId === props.monitor.id ? session : null;
  });
  const editing = () => editSession() !== null;
  const dragBridge = barDragBridge(store);
  const barOrigin = createMemo(() =>
    barSurfaceOrigin(props.layout, resolveMonitorLogicalSize(props.monitor, store.outputs.data())),
  );
  let barRootNode: NativeNode | undefined;
  const zoneNodes = new Map<BarZone, NativeNode>();
  const itemNodes = new Map<BarZone, Map<string, NativeNode>>();
  const registerZone = (zone: BarZone, node: NativeNode) => {
    zoneNodes.set(zone, node);
    return () => {
      if (zoneNodes.get(zone) === node) zoneNodes.delete(zone);
    };
  };
  const registerItem = (zone: BarZone, key: string, node: NativeNode) => {
    let entries = itemNodes.get(zone);
    if (!entries) {
      entries = new Map();
      itemNodes.set(zone, entries);
    }
    entries.set(key, node);
    return () => {
      if (entries.get(key) === node) entries.delete(key);
    };
  };
  createEffect(editing, (isEditing) => {
    if (!isEditing) {
      if (dragBridge.activeDrag()?.monitorId === props.monitor.id) dragBridge.cancelDrag();
      return;
    }
    return dragBridge.registerBar(props.monitor.id, () =>
      untrack(() => {
        if (!barRootNode) return null;
        const rootRect = getWindowRect(barRootNode);
        if (!rootRect) return null;
        const origin = barOrigin();
        const zoneRects = new Map<BarZone, NativeWindowRect>();
        const itemsByZone = new Map<BarZone, readonly MeasuredBarItem[]>();
        const currentDraft = draft();
        for (const zone of BAR_ZONES) {
          const zoneNode = zoneNodes.get(zone);
          const rawZone = zoneNode ? getWindowRect(zoneNode) : null;
          if (!rawZone) continue;
          zoneRects.set(zone, offsetRect(rawZone, origin));
          const measured: MeasuredBarItem[] = [];
          const zoneItems = itemNodes.get(zone);
          for (const occurrence of currentDraft.zones[zone]) {
            const itemNode = zoneItems?.get(occurrence.key);
            const rawItem = itemNode ? getWindowRect(itemNode) : null;
            if (rawItem) measured.push({ key: occurrence.key, rect: offsetRect(rawItem, origin) });
          }
          itemsByZone.set(zone, measured);
        }
        return {
          vertical: vertical(),
          barRect: offsetRect(rootRect, origin),
          zones: orderedMeasuredZones(zoneRects, itemsByZone),
        };
      }),
    );
  });
  const activeDrag = () => {
    const current = dragBridge.activeDrag();
    return current?.monitorId === props.monitor.id ? current : null;
  };
  const hover = () => {
    const target = activeDrag()?.target;
    return target?.kind === "slot" ? target.slot : null;
  };
  const draggingKey = () => {
    const current = activeDrag();
    return current?.source === "bar" && "key" in current.selection ? current.selection.key : null;
  };
  let press: { at: number; pointer: string } | undefined;
  let suppressActivation = false;
  function openContext(
    event: NativePointerDownEvent | NativeContextMenuEvent,
    zone: BarZone,
    key: string | null,
    action?: SecondaryBarAction,
  ) {
    if (editing()) return;
    suppressActivation = true;
    if (
      event.type === "contextmenu" &&
      press?.pointer === event.pointerId &&
      event.timestamp - press.at < 500
    ) {
      press = undefined;
      return;
    }
    press =
      event.type === "contextmenu" ? undefined : { at: event.timestamp, pointer: event.pointerId };
    const anchorRect = resolveBarPopupAnchor(props.layout, {
      align: "target",
      targetRect: contextRect(event, key === null),
    });
    const target = {
      parentSurface: surfaceName(),
      monitorId: props.monitor.id,
      zone,
      occurrenceKey: key,
      anchorRect,
    };
    if (action) rememberBarContextAction(target, action);
    store.openBarContext(target);
  }

  const visible: Readonly<Partial<Record<BarBuiltin, () => boolean>>> = {
    launcher: () => props.launcher,
    active_window: () => Boolean(activeWindow()),
    media: () => Boolean(player()),
    tray: () => trayPartition().visible.length > 0 || trayPartition().collapsed.length > 0,
    ime: showImeIndicator,
    keep_awake: () => store.idle.data()?.caffeine === true,
    privacy: () => store.privacy.data()?.audio_capture.state === "active",
  };
  const isLive = ({ item }: BarItemOccurrence): boolean =>
    item.kind === "builtin"
      ? (visible[item.id]?.() ?? true)
      : item.kind === "plugin"
        ? livePlugins().has(itemIdentity(item))
        : true;
  const isSystem = ({ item }: BarItemOccurrence) =>
    item.kind === "builtin" &&
    (item.id === "ime" ||
      item.id === "keep_awake" ||
      item.id === "privacy" ||
      item.id === "system");

  function groupsFor(zone: BarZone): BarTrackGroup[] {
    const result: BarTrackGroup[] = [];
    let previous: BarItemOccurrence | undefined;
    let run: BarItemOccurrence[] | undefined;
    let systemRuns = 0;
    const add = (occurrence: BarItemOccurrence) => {
      const noGap = (candidate: BarItemOccurrence | undefined) =>
        candidate?.item.kind === "blank_spacer" || candidate?.item.kind === "flex_spacer";
      const spaced = previous !== undefined && !noGap(previous) && !noGap(occurrence);
      if (isSystem(occurrence) && !editing()) {
        if (!run) {
          run = [];
          if (zone === "right" && config().layout === undefined && docked()) {
            result.push({ kind: "legacy-divider", key: "legacy-divider", items: [], spaced: true });
          }
          result.push({
            kind: "system",
            key: `system:${systemRuns++}`,
            items: run,
            spaced: spaced || result.at(-1)?.kind === "legacy-divider",
          });
        }
        run.push(occurrence);
      } else {
        run = undefined;
        result.push({ kind: "item", ...occurrence, items: [occurrence], spaced });
      }
      previous = occurrence;
    };
    const authored = draft().zones[zone];
    if (editing()) {
      for (const occurrence of authored) {
        if (
          occurrence.item.kind === "plugin" &&
          !barPluginOutputMatches(occurrence.item.output, props.monitor)
        )
          continue;
        add(occurrence);
      }
    } else {
      // Use the per-output resolution (including aliased selectors and the canonical plugin order).
      let spacerCursor = 0;
      for (const item of resolved()[zone]) {
        const identity = itemIdentity(item);
        const repeatable = item.kind !== "plugin" && item.kind !== "builtin";
        const index = authored.findIndex(
          ({ item }, index) =>
            (!repeatable || index >= spacerCursor) && itemIdentity(item) === identity,
        );
        if (repeatable && index !== -1) spacerCursor = index + 1;
        const occurrence = { key: authored[index]?.key ?? `live:${identity}`, item };
        if (isLive(occurrence)) add(occurrence);
      }
    }
    return result;
  }

  const rootStyle = createMemo((): StyleObj => {
    const isDocked = docked();
    const isVertical = vertical();
    const bleed = props.layout.shadowBleed;
    const sizeStyle: StyleObj = isVertical
      ? { width: `${props.layout.width}px`, height: `${props.layout.height}px` }
      : { height: `${props.layout.height}px` };
    if (isDocked) return sizeStyle;
    return {
      ...sizeStyle,
      padding: `${bleed.top}px ${bleed.right}px ${bleed.bottom}px ${bleed.left}px`,
    };
  });

  function renderItem(
    item: BarLayoutItem,
    open: OpenContext,
    joinedAfter: () => boolean,
  ): NativeChild {
    if (item.kind === "plugin") {
      return (
        <Show when={livePlugins().get(itemIdentity(item))}>
          {(slot) => (
            <PluginSlotIsland
              slot={slot()}
              vertical={vertical()}
              docked={docked()}
              monitorId={props.monitor.id}
              trackBlur={props.trackBlur}
            />
          )}
        </Show>
      );
    }
    if (item.kind !== "builtin") return null;
    const moduleProps = {
      get vertical() {
        return vertical();
      },
      get docked() {
        return docked();
      },
      get monitorId() {
        return props.monitor.id;
      },
      get surfaceName() {
        return surfaceName();
      },
      get layout() {
        return props.layout;
      },
      openContext: open,
    };
    switch (item.id) {
      case "launcher":
      case "clipboard": {
        const panel = item.id;
        const launcher = panel === "launcher";
        const launcherRef = useBlurRef(props.trackBlur);
        return (
          <Button
            ref={launcherRef}
            testId={`bar-${panel}`}
            ariaLabel={launcher ? "Launcher" : "Clipboard"}
            data-bar-segment={docked() ? "docked" : "floating"}
            data-active={activePanel() === panel ? "true" : null}
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx(styles.segment, styles.launcherButton)}
            onClick={(event) => {
              event.stopPropagation();
              togglePanel(panel, { monitorId: props.monitor.id });
            }}
          >
            <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
              <ShellIcon name={launcher ? "apps" : "copy"} size={18} color="var(--color-primary)" />
            </box>
          </Button>
        );
      }
      case "workspaces": {
        const workspacesRef = useBlurRef(props.trackBlur);
        return (
          <box
            ref={workspacesRef}
            testId="bar-workspaces"
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx(styles.segment, styles.segmentSurface, styles.workspacesIsland)}
            onWheel={(event) => {
              const direction = wheelDirection(event);
              const items = workspaces();
              if (!direction || items.length === 0) return;
              event.preventDefault();
              const active = items.findIndex((workspace) => workspace.active);
              const next =
                active < 0
                  ? direction > 0
                    ? 0
                    : items.length - 1
                  : (active + direction + items.length) % items.length;
              const target = items[next];
              if (next !== active && target) activateWorkspace(target.workspace_id);
            }}
          >
            <WorkspaceTrack
              workspaces={workspaces}
              vertical={vertical()}
              docked={docked()}
              workspaceNumbers={props.workspaceNumbers}
              activate={activateWorkspace}
            />
            <Show when={workspaces().length > 0}>
              <Divider vertical={vertical()} short />
            </Show>
            <Button
              testId="bar-overview"
              ariaLabel="Overview"
              selected={activePanel() === "overview"}
              data-vertical={vertical() ? "true" : "false"}
              data-docked={docked() ? "true" : "false"}
              class={styles.overviewButton}
              onClick={(event) => {
                event.stopPropagation();
                togglePanel("overview", { monitorId: props.monitor.id });
              }}
            >
              <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
                <ShellIcon
                  name="overview"
                  size={docked() ? 14 : 15}
                  color={
                    activePanel() === "overview"
                      ? "var(--color-primary)"
                      : "var(--color-on-surface-variant)"
                  }
                />
              </box>
            </Button>
          </box>
        );
      }
      case "active_window":
        return (
          <Show when={activeWindow()}>
            {(window) => (
              <ActiveWindowPill
                window={window}
                vertical={vertical()}
                docked={docked()}
                trackBlur={props.trackBlur}
              />
            )}
          </Show>
        );
      case "clock":
        return (
          <ClockPill
            vertical={vertical()}
            docked={docked()}
            active={activePanel() === "calendar"}
            clock={props.clock}
            seconds={props.seconds}
            monitorId={props.monitor.id}
            surfaceName={surfaceName()}
            layout={props.layout}
            trackBlur={props.trackBlur}
          />
        );
      case "media":
        return (
          <Show when={player()}>
            {(active) => {
              const mediaRef = useBlurRef(props.trackBlur);
              const mediaAudible = () => isMediaPlayerAudible(active(), store.audio.data());
              const dockedMediaActive = () => docked() && activePanel() === "media";
              const mediaActiveColor = () =>
                dockedMediaActive() ? "var(--color-on-primary-container)" : "var(--color-primary)";
              const mediaInactiveColor = () =>
                dockedMediaActive()
                  ? "var(--color-on-primary-container)"
                  : "var(--color-on-surface-variant)";
              return (
                <Button
                  ref={mediaRef}
                  testId="bar-media"
                  ariaLabel={mediaLabel()}
                  data-bar-segment={docked() ? "docked" : "floating"}
                  data-active={activePanel() === "media" ? "true" : null}
                  data-vertical={vertical() ? "true" : "false"}
                  data-docked={docked() ? "true" : "false"}
                  class={cx(styles.segment, styles.mediaButton)}
                  onClick={(event) => {
                    event.stopPropagation();
                    togglePanel("media", {
                      monitorId: props.monitor.id,
                      parentSurface: surfaceName(),
                      anchorRect: resolveBarPopupAnchor(props.layout, {
                        align: "target",
                        targetRect: getWindowRect(event.currentTarget),
                      }),
                    });
                  }}
                  {...contextHandlers((event) => {
                    const player = active();
                    open(event, {
                      label: player.playback_status === "playing" ? "Pause media" : "Play media",
                      run: () => void invokePublic("media.play-pause", { player_id: player.id }),
                    });
                  })}
                  onWheel={(event) => {
                    const direction = wheelDirection(event);
                    if (!direction) return;
                    event.preventDefault();
                    void invokePublic(direction > 0 ? "media.next" : "media.previous", {
                      player_id: active().id,
                    });
                  }}
                >
                  <row
                    data-press-visual="compact"
                    data-docked={docked() ? "true" : "false"}
                    class={styles.mediaInner}
                  >
                    <MediaEqIcon
                      active={mediaAudible()}
                      stepMs={42}
                      size={16}
                      color={mediaActiveColor()}
                      inactiveColor={mediaInactiveColor()}
                      testId="bar-media-eq"
                    />
                    <Show when={!vertical()}>
                      <text testId="bar-media-text" class={styles.mediaText}>
                        {mediaLabel()}
                      </text>
                    </Show>
                  </row>
                </Button>
              );
            }}
          </Show>
        );
      case "sysmon":
        return (
          <SystemMonitorTrigger
            vertical={vertical()}
            docked={docked()}
            active={activePanel() === "system-monitor"}
            monitorId={props.monitor.id}
            surfaceName={surfaceName()}
            layout={props.layout}
            trackBlur={props.trackBlur}
          />
        );
      case "tray": {
        const trayRef = useBlurRef(props.trackBlur);
        const overflowActive = () => store.activeTrayOverflow()?.parentSurface === surfaceName();
        const overflowIcon = () => {
          const pos = props.layout.position;
          const open = overflowActive();
          if (pos === "left") return open ? "chevronLeft" : "chevronRight";
          if (pos === "right") return open ? "chevronRight" : "chevronLeft";
          return open ? "expandLess" : "expandMore";
        };
        return (
          <box
            ref={trayRef}
            testId="bar-tray"
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx(styles.segment, styles.segmentSurface, styles.trayIsland)}
            {...contextHandlers((event) =>
              open(event, {
                label: "Tray rules…",
                run: () => store.openSettingsWindow("bar", "tray-rules"),
              }),
            )}
          >
            <Show when={trayPartition().collapsed.length > 0}>
              <Button
                testId="bar-tray-overflow-toggle"
                ariaLabel={`Hidden tray icons (${trayPartition().collapsed.length})`}
                ariaHasPopup="menu"
                expanded={overflowActive()}
                data-vertical={vertical() ? "true" : "false"}
                data-docked={docked() ? "true" : "false"}
                data-active={overflowActive() ? "true" : "false"}
                class={styles.trayOverflowToggle}
                onClick={(event) => {
                  event.stopPropagation();
                  store.openTrayOverflow({
                    monitorId: props.monitor.id,
                    parentSurface: surfaceName(),
                    anchorRect: resolveBarPopupAnchor(props.layout, {
                      align: "target",
                      targetRect: getWindowRect(event.currentTarget),
                    }),
                  });
                }}
                {...contextHandlers((event) =>
                  open(event, {
                    label: "Tray rules…",
                    run: () => store.openSettingsWindow("bar", "tray-rules"),
                  }),
                )}
              >
                <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
                  <ShellIcon
                    name={overflowIcon()}
                    size={14}
                    color={
                      overflowActive()
                        ? "var(--color-on-primary-container)"
                        : "var(--color-on-surface-variant)"
                    }
                  />
                </box>
              </Button>
            </Show>
            <For each={trayPartition().visible} keyed={(item) => item.id}>
              {(item) => (
                <TrayButton
                  item={item()}
                  vertical={vertical()}
                  docked={docked()}
                  monitorId={props.monitor.id}
                  surfaceName={surfaceName()}
                  layout={props.layout}
                  openContext={open}
                />
              )}
            </For>
          </box>
        );
      }
      case "system":
        return <SystemPill {...moduleProps} />;
      case "ime":
        return (
          <>
            <ImeIndicator {...moduleProps} />
            <Show when={!docked() && joinedAfter()}>
              <Divider vertical={vertical()} />
            </Show>
          </>
        );
      case "keep_awake":
      case "privacy":
        return <SystemIndicator {...moduleProps} id={item.id} />;
    }
  }

  return (
    <box
      ref={(node) => {
        barRootNode = node;
      }}
      testId={`bar-root-${props.monitor.id}`}
      data-theme-rev={String(store.theme.revision())}
      data-position={props.layout.position}
      data-bar-style={props.layout.style}
      data-vertical={vertical() ? "true" : "false"}
      data-active-panel={activePanel() ?? "none"}
      onPointerDownCapture={(event) => {
        store.recordBarPointerDown();
        if (event.button !== "secondary") {
          press = undefined;
          suppressActivation = false;
        }
      }}
      {...contextHandlers((event) => openContext(event, "center", null))}
      onClickCapture={(event) => {
        if (!suppressActivation) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={() => {
        if (!editing()) dismissOverlay();
      }}
      class={styles.barRoot}
      style={rootStyle()}
    >
      <For each={BAR_ZONES} keyed={(zone) => zone}>
        {(zone) => {
          const groups = createMemo(() => groupsFor(zone()));
          return (
            <BarZoneTrack
              monitorId={props.monitor.id}
              zone={zone()}
              vertical={vertical()}
              editing={editing()}
              barOrigin={barOrigin}
              groups={groups()}
              centerFills={groups().some(({ items }) =>
                items.some(({ item }) => item.kind === "flex_spacer"),
              )}
              isLive={isLive}
              open={openContext}
              render={renderItem}
              renderSystem={(items, hasIme) => (
                <SystemCapsule
                  vertical={vertical()}
                  docked={docked()}
                  hasIme={hasIme()}
                  trackBlur={props.trackBlur}
                >
                  {items}
                </SystemCapsule>
              )}
              renderLegacyDivider={() => <Divider vertical={vertical()} />}
              hover={hover()}
              draggingKey={draggingKey()}
              registerZone={registerZone}
              registerItem={registerItem}
            />
          );
        }}
      </For>
    </box>
  );
}

function SystemCapsule(props: {
  vertical: boolean;
  docked: boolean;
  hasIme: boolean;
  trackBlur: TrackBlurNode;
  children: NativeChild;
}) {
  const ref = useBlurRef((node) => props.trackBlur(node));
  return (
    <box
      ref={ref}
      testId="bar-system-capsule"
      data-vertical={String(props.vertical)}
      data-docked={String(props.docked)}
      data-has-ime={String(props.hasIme)}
      class={cx(styles.segment, styles.segmentSurface, styles.systemPill)}
    >
      {props.children}
    </box>
  );
}
export function StatusBar() {
  const store = useShellStore();
  const { monitors, outputs, settings, backdropBlurEnabled } = store;
  const editor = barEditor(store);
  let previousRegistrations = store.pluginBarWidgets();
  let previousMonitors = monitors();
  createEffect(
    () => ({
      settings: settings.data()?.bar ?? DEFAULT_BAR_SETTINGS,
      registrations: store.pluginBarWidgets(),
      monitors: monitors(),
    }),
    ({ settings, registrations, monitors }) => {
      editor.observe(
        settings,
        registrations !== previousRegistrations || monitors !== previousMonitors,
      );
      previousRegistrations = registrations;
      previousMonitors = monitors;
    },
  );
  createEffect(store.editSession, () => editor.clearSelection());
  const barSettings = () => editor.state().settings;
  const [now, setNow] = createSignal(Date.now());
  const clockSeconds = () => barSettings().clock_seconds;
  const clockDelay = createDelay();
  createEffect(clockSeconds, (seconds) => {
    const period = seconds ? 1_000 : 60_000;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      clockDelay.schedule(period - (time % period), tick);
    };
    tick();
    return () => clockDelay.cancel();
  });
  const clock = createMemo(() =>
    formatBarClock(now(), { clock24h: barSettings().clock_24h, clockSeconds: clockSeconds() }),
  );

  return (
    <For each={monitors()} keyed={(monitor) => monitor.id}>
      {(monitor) => {
        const layout = createMemo(() => resolveBarLayout(barSettings(), monitor(), outputs.data()));
        const [blurNodes, setBlurNodes] = createSignal<readonly NativeNode[]>([]);
        let disposed = false;
        onCleanup(() => {
          disposed = true;
        });
        const trackBlur: TrackBlurNode = (node) => {
          if (disposed) return () => {};
          setBlurNodes((nodes) => (nodes.includes(node) ? nodes : [...nodes, node]));
          return () => {
            if (disposed) return;
            setBlurNodes((nodes) => nodes.filter((candidate) => candidate !== node));
          };
        };
        return (
          <ShellLayerSurface
            namespace="z-shell-bar"
            name={formatSurfaceName("bar", monitor().id)}
            output={monitor().id}
            layer="top"
            anchor={[...layout().anchor]}
            width={layout().width}
            height={layout().height}
            margin={layout().margin}
            exclusiveZone={layout().exclusiveZone}
            inputRegion={layout().inputRegion ? [...layout().inputRegion!] : "full"}
            blurRegion={
              backdropBlurEnabled() && layout().style === "floating" && blurNodes().length > 0
                ? blurNodes()
                : "none"
            }
            keyboard="none"
          >
            <Show when={layout().style} keyed>
              {(_style) => (
                <BarContent
                  monitor={monitor()}
                  layout={layout()}
                  launcher={barSettings().launcher_enabled !== false}
                  workspaceNumbers={barSettings().workspace_numbers !== false}
                  clock={clock}
                  seconds={clockSeconds()}
                  trackBlur={trackBlur}
                />
              )}
            </Show>
          </ShellLayerSurface>
        );
      }}
    </For>
  );
}
