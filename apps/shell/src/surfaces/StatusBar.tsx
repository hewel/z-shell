import {
  Button,
  For,
  Image,
  LayoutGroup,
  MotionConfig,
  Show,
  Transition,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  getWindowRect,
  observeGeometry,
  onCleanup,
  type Accessor,
  type ButtonProps,
  type NativeChild,
  type Monitor,
  type NativeNode,
  type NativeStyle,
  type NativeWheelEvent,
  type NativeWindowRect,
} from "@hewel/zgui";
import { M3Motion } from "@z-shell/sdk/primitives";
import {
  ShellLayerSurface,
  registerFrameTicker,
  useDaemonMedia,
  type BarWidgetDensity,
} from "@z-shell/sdk/zgui";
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
import { SplitDualArcGauge } from "../charts/TelemetryCharts.tsx";
import { MediaEqIcon, ShellIcon } from "../icons.tsx";
import { M3_DURATIONS, createEnterProgress, createM3Spring, useMotionScheme } from "../motion.ts";
import { useShellStore, type PluginBarWidgetSlot } from "../store.ts";
import { shellThemeRootAttrs, useShellTheme } from "../theme.ts";
import {
  DEFAULT_BAR_SETTINGS,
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
  resolveWorkspaceLabel,
  selectActiveMediaPlayer,
  type BarClock,
  type ResolvedBarLayout,
  type TrayItem,
  type WaylandWindow,
  type WaylandWorkspace,
} from "../topics.ts";
import { BarZoneTrack, type BarTrackGroup } from "./bar-customize/BarZoneTrack.tsx";
import { barEditor } from "./bar-customize/editor.ts";
import {
  fitTopBar,
  trayLimit,
  type BarFit,
  type BarTracks,
  type BarWidths,
} from "./bar-customize/fit.ts";
import { itemIdentity, itemLabel } from "./bar-customize/model.ts";
import styles from "./StatusBar.module.css";

type StyleObj = Exclude<NativeStyle, string>;
type TrackBlurNode = (node: NativeNode) => () => void;

function useBlurRef(
  track: (node: NativeNode) => (() => void) | undefined,
): (node: NativeNode) => void {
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

function Divider(props: { vertical: boolean; short?: boolean; layout?: "position" }) {
  return (
    <box
      layout={props.layout}
      ariaHidden
      data-vertical={props.vertical ? "true" : "false"}
      data-short={props.short ? "true" : "false"}
      class={cx("zs-bar-divider", styles.divider)}
    />
  );
}

function wheelDirection(event: NativeWheelEvent): number {
  return Math.sign(
    Math.abs(event.delta.y) >= Math.abs(event.delta.x) ? event.delta.y : event.delta.x,
  );
}

function secondaryAction(
  activate: (node: NativeNode) => void,
): Pick<ButtonProps, "onPointerDown" | "onContextMenu"> {
  let press: { at: number; pointer: string } | undefined;
  return {
    // zgui emits contextmenu for touch long presses; mouse input arrives as a secondary press.
    onPointerDown(event) {
      if (event.button !== "secondary") return;
      event.preventDefault();
      event.stopPropagation();
      press = { at: event.timestamp, pointer: event.pointerId };
      activate(event.currentTarget);
    },
    onContextMenu(event) {
      event.preventDefault();
      event.stopPropagation();
      if (press?.pointer === event.pointerId && event.timestamp - press.at < 500) {
        press = undefined;
        return;
      }
      press = undefined;
      activate(event.currentTarget);
    },
  };
}

function WorkspaceButton(props: {
  workspace: WaylandWorkspace;
  ordinalIndex: number;
  vertical: boolean;
  docked: boolean;
  workspaceNumbers: boolean;
  activate: () => void;
  active: boolean;
}) {
  const scheme = useMotionScheme();
  const activeFade = createM3Spring(() => (props.active ? 1 : 0), "fastEffects", {
    scheme,
  });
  const label = () =>
    resolveWorkspaceLabel(props.workspace, props.workspaceNumbers, props.ordinalIndex);
  const compact = () => props.docked || props.vertical;
  return (
    <box layout="position" class={styles.wsSlot}>
      <Show when={props.active}>
        <box
          layoutId="active-workspace"
          testId="bar-workspace-indicator"
          data-active-indicator="true"
          ariaHidden
          data-docked={props.docked ? "true" : "false"}
          data-urgent={props.workspace.urgent ? "true" : "false"}
          class={styles.wsIndicator}
        />
      </Show>
      <Button
        testId={`ws-${props.workspace.workspace_id}`}
        ariaLabel={label() ? `Workspace ${label()}` : `Workspace ${props.ordinalIndex + 1}`}
        onClick={props.activate}
        data-vertical={props.vertical ? "true" : "false"}
        data-docked={props.docked ? "true" : "false"}
        data-wide-active={!props.vertical && props.active && label().length > 1 ? "true" : "false"}
        data-urgent={props.workspace.urgent ? "true" : "false"}
        data-active={props.active ? "true" : "false"}
        class={cx("zs-bar-workspace", styles.wsButton)}
      >
        <box data-press-visual="compact" ariaHidden class={styles.wsButtonInner}>
          <Show
            when={props.active}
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
                    scheme() === "reduced"
                      ? "none"
                      : `scale(${(1 - activeFade() * 0.3).toFixed(4)})`,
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
                data-number={props.workspaceNumbers ? "true" : null}
                class={styles.wsActiveLabel}
                style={{ opacity: Math.max(0, Math.min(1, activeFade())) }}
              >
                {label()}
              </text>
            </Show>
          </Show>
        </box>
      </Button>
    </box>
  );
}

function WorkspaceTrack(props: {
  workspaces: Accessor<readonly WaylandWorkspace[]>;
  vertical: boolean;
  docked: boolean;
  workspaceNumbers: boolean;
  activate: (id: number) => void;
}) {
  const activeId = createMemo(
    () => props.workspaces().find((workspace) => workspace.active)?.workspace_id,
  );
  return (
    <M3Motion role="fastSpatial">
      <LayoutGroup>
        <box data-vertical={props.vertical ? "true" : "false"} class={styles.wsTrack}>
          <For each={props.workspaces()} keyed={(workspace) => workspace.workspace_id}>
            {(workspace, index) => (
              <WorkspaceButton
                workspace={workspace()}
                active={workspace().workspace_id === activeId()}
                ordinalIndex={index()}
                vertical={props.vertical}
                docked={props.docked}
                workspaceNumbers={props.workspaceNumbers}
                activate={() => props.activate(workspace().workspace_id)}
              />
            )}
          </For>
        </box>
      </LayoutGroup>
    </M3Motion>
  );
}

function WorkspaceRail(props: {
  items: readonly WaylandWorkspace[];
  index: number;
  horizontal: boolean;
}) {
  const continuous = () => props.items.length > 5;
  const markerOffset = () => {
    const last = props.items.length - 1;
    // Center short lists at a 5px pitch. The 6px slider travels inside a 24px rail.
    return continuous() ? (18 * props.index) / last : 10 + (props.index - last / 2) * 5;
  };
  return (
    <box class={styles.wsRail} data-horizontal={props.horizontal ? "true" : null}>
      <Show
        when={!continuous()}
        fallback={
          <box
            class={styles.wsSpine}
            data-urgent={props.items.some((ws) => ws.urgent) ? "true" : null}
          />
        }
      >
        <For each={props.items} keyed={(ws) => ws.workspace_id}>
          {(ws) => <box class={styles.wsTick} data-urgent={ws().urgent ? "true" : null} />}
        </For>
      </Show>
      <box
        layout
        testId="bar-workspace-marker"
        class={styles.wsMarker}
        data-continuous={continuous() ? "true" : null}
        data-urgent={props.items[props.index]?.urgent ? "true" : null}
        style={props.horizontal ? { left: `${markerOffset()}px` } : { top: `${markerOffset()}px` }}
      />
    </box>
  );
}

function CompactWorkspace(props: {
  items: readonly WaylandWorkspace[];
  index: number;
  label: string;
  numbered: boolean;
  stacked: boolean;
  horizontal: boolean;
  docked: boolean;
}) {
  const position = createMemo<{ index: number; backward: boolean }>((previous) => ({
    index: props.index,
    backward: props.index < (previous?.index ?? 0),
  }));
  const edge = () => {
    if (!props.stacked || props.items.length < 3) return null;
    if (props.index === 0) return "first";
    return props.index === props.items.length - 1 ? "last" : null;
  };
  return (
    <M3Motion role="fastSpatial">
      <row data-press-visual="compact" ariaHidden class={styles.wsSummary}>
        <Show when={!props.stacked}>
          <WorkspaceRail items={props.items} index={props.index} horizontal={props.horizontal} />
        </Show>
        <box
          class={styles.wsDeck}
          data-stack={props.stacked ? (props.horizontal ? "horizontal" : "vertical") : null}
          data-edge={edge()}
          data-docked={props.docked ? "true" : null}
        >
          <Show when={props.stacked}>
            <Show when={edge()}>
              <box class={styles.wsFarCard} />
            </Show>
            <Show when={props.index > 0}>
              <box
                testId="bar-workspace-previous"
                class={styles.wsBackCard}
                data-side="previous"
                data-urgent={
                  props.items.some((ws, i) => ws.urgent && i < props.index) ? "true" : null
                }
              />
            </Show>
            <Show when={props.index < props.items.length - 1}>
              <box
                testId="bar-workspace-next"
                class={styles.wsBackCard}
                data-side="next"
                data-urgent={
                  props.items.some((ws, i) => ws.urgent && i > props.index) ? "true" : null
                }
              />
            </Show>
          </Show>
          <box
            layout="position"
            testId="bar-workspace-indicator"
            class={styles.wsFace}
            data-urgent={props.items[props.index]?.urgent ? "true" : null}
          >
            <Transition
              value={position().index}
              mode="slide"
              direction={
                props.horizontal
                  ? position().backward
                    ? "right"
                    : "left"
                  : position().backward
                    ? "down"
                    : "up"
              }
              distance={14}
              duration={M3_DURATIONS.short3}
              layout={false}
              class={styles.pressInner}
            >
              {() => (
                <row class={styles.pressInner}>
                  <Show
                    when={props.label}
                    fallback={
                      <box
                        class={styles.wsCutout}
                        data-compact="true"
                        data-docked={props.docked ? "true" : null}
                      />
                    }
                  >
                    {(label) => (
                      <text
                        class={styles.wsActiveLabel}
                        data-number={props.numbered ? "true" : null}
                        data-urgent={props.items[props.index]?.urgent ? "true" : null}
                      >
                        {label()}
                      </text>
                    )}
                  </Show>
                </row>
              )}
            </Transition>
          </box>
        </box>
      </row>
    </M3Motion>
  );
}

function ActiveWindowPill(props: {
  window: Accessor<WaylandWindow>;
  vertical: boolean;
  docked: boolean;
  density: BarWidgetDensity;
  trackBlur: TrackBlurNode | undefined;
}) {
  const { apps, mediaClient } = useShellStore();
  const app = createMemo(() => resolveDesktopApp(apps.data()?.apps, props.window().app_id));
  const { src } = useDaemonMedia(mediaClient, () => app()?.icon, {
    fetchCommand: "launcher.fetch-blob",
  });
  const blurRef = useBlurRef((node) => props.trackBlur?.(node));
  return (
    <box
      ref={blurRef}
      layout
      testId="bar-active-window"
      data-density={props.density}
      ariaLabel={props.window().title}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={cx(
        "zs-bar-window",
        "zs-bar-segment",
        styles.segment,
        styles.segmentSurface,
        styles.activeWindow,
      )}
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
      <Show when={!props.vertical && props.density !== "minimal"}>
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
      layout="position"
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
      {...secondaryAction((node) => {
        const item = props.item;
        if (hasTrayMenu(item)) {
          openTrayMenu({
            itemId: item.id,
            monitorId: props.monitorId,
            parentSurface: props.surfaceName,
            anchorRect: anchorFor(node),
          });
        } else {
          void invokePublic("tray.context-menu", { id: item.id });
        }
      })}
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
      layout
      testId="bar-notifications-badge"
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      data-on-active={props.onActiveContainer ? "true" : "false"}
      class={cx("zs-bar-badge", styles.notificationBadge)}
      style={{
        transform: scheme() === "reduced" ? "none" : `scale(${(0.7 + pop() * 0.3).toFixed(4)})`,
      }}
    >
      <ShellIcon
        name={props.dnd ? "bellOff" : "bell"}
        size={props.vertical ? 10 : 12}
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
  density: BarWidgetDensity;
  anchor: NativeNode | undefined;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
  trackBlur: TrackBlurNode | undefined;
}) {
  const { notifications, togglePanel, setNotificationAnchor } = useShellStore();
  const count = () => notifications.data()?.history.length ?? 0;
  const dnd = () => notifications.data()?.dnd ?? false;
  const hasBadge = () => count() > 0 || dnd();
  const label = () => {
    const clock = props.clock();
    if (props.density === "minimal") return clock.time;
    if (props.density === "compact") return clock.compact;
    return clock.horizontal;
  };
  const blurRef = useBlurRef((node) => {
    if (!props.trackBlur) return;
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
      layout
      testId="bar-clock"
      ariaLabel={props.clock().horizontal}
      data-bar-segment={props.docked ? "docked" : "floating"}
      data-active={props.active ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      data-has-badge={hasBadge() ? "true" : "false"}
      class={cx("zs-bar-clock", "zs-bar-segment", styles.segment, styles.clockButton)}
      onClick={(event) => {
        event.stopPropagation();
        togglePanel("calendar", {
          monitorId: props.monitorId,
          parentSurface: props.surfaceName,
          anchorRect: resolveBarPopupAnchor(props.layout, {
            align: "target",
            targetRect: getWindowRect(props.anchor ?? event.currentTarget),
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
              {label()}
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

function SystemMonitorTrigger(
  props: BarModuleProps & {
    active: boolean;
    trackBlur: TrackBlurNode | undefined;
  },
) {
  const { telemetry, togglePanel } = useShellStore();
  const blurRef = useBlurRef((node) => props.trackBlur?.(node));
  const cpuPct = () => telemetry.data()?.cpu_usage_percent ?? null;
  const ramPct = () => computeMemoryBreakdown(telemetry.data()?.memory)?.usedPercent ?? null;
  const cpuLabel = () => (cpuPct() === null ? "—" : `${Math.round(cpuPct()!)}%`);
  const ramLabel = () => (ramPct() === null ? "—" : `${Math.round(ramPct()!)}%`);
  const iconOnly = () => props.vertical || props.density === "minimal";
  const onActiveDocked = () => props.active && props.docked;

  return (
    <Button
      ref={blurRef}
      layout="position"
      testId="bar-sysmon"
      data-density={props.density}
      ariaLabel={`System monitor · CPU ${cpuLabel()} · RAM ${ramLabel()}`}
      data-bar-segment={props.docked ? "docked" : "floating"}
      data-active={props.active ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={cx("zs-bar-segment", styles.segment, styles.sysmonButton)}
      onClick={(event) => {
        event.stopPropagation();
        togglePanel("system-monitor", {
          monitorId: props.monitorId,
          parentSurface: props.surfaceName,
          anchorRect: resolveBarPopupAnchor(props.layout, {
            align: "target",
            targetRect: getWindowRect(props.anchor ?? event.currentTarget),
          }),
        });
      }}
    >
      <row data-press-visual="compact" class={styles.sysmonRow}>
        <SplitDualArcGauge
          cpuPercent={cpuPct()}
          ramPercent={ramPct()}
          iconSize={props.docked ? 11 : 12}
          iconColor={
            onActiveDocked() ? "var(--color-on-primary-container)" : "var(--color-on-surface)"
          }
        />
        <Show when={!iconOnly()}>
          <text testId="bar-sysmon-cpu" data-tabular="true" class={styles.sysmonCpu}>
            {cpuLabel()}
          </text>
          <Show when={props.density === "full"}>
            <Divider vertical={false} short />
            <text testId="bar-sysmon-ram" data-tabular="true" class={styles.sysmonRam}>
              {ramLabel()}
            </text>
          </Show>
        </Show>
      </row>
    </Button>
  );
}

interface BarModuleProps {
  density: BarWidgetDensity;
  anchor: NativeNode | undefined;
  vertical: boolean;
  docked: boolean;
  monitorId: string;
  surfaceName: string;
  layout: ResolvedBarLayout;
}

function ImeIndicator(props: BarModuleProps) {
  const store = useShellStore();
  const vertical = () => String(props.vertical);
  const docked = () => String(props.docked);
  return (
    <Button
      layout="position"
      testId="bar-ime"
      ariaLabel="Input method"
      ariaHasPopup="menu"
      data-vertical={vertical()}
      data-docked={docked()}
      data-active={store.activeImeMenu()?.parentSurface === props.surfaceName ? "true" : "false"}
      class={styles.imeButton}
      onClick={() => void store.invokePublic("ime.toggle", {})}
      {...secondaryAction((node) =>
        store.openImeMenu({
          monitorId: props.monitorId,
          parentSurface: props.surfaceName,
          anchorRect: resolveBarPopupAnchor(props.layout, {
            align: "target",
            targetRect: getWindowRect(props.anchor ?? node),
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
      layout="position"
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
              targetRect: getWindowRect(props.anchor ?? event.currentTarget),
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
      targetRect: getWindowRect(
        props.anchor ?? (props.vertical ? (systemNode ?? targetNode) : targetNode),
      ),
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
      layout="position"
      testId="bar-system"
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      class={styles.systemControls}
    >
      <Show when={props.density !== "minimal"}>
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
          {...secondaryAction(() => {
            const device = sink();
            if (device) {
              void invokePublic("audio.set-mute", {
                kind: "sink",
                index: device.index,
                muted: !device.muted,
              });
            }
          })}
        >
          <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
            <ShellIcon
              name={audioIcon()}
              size={15}
              color={
                audioActive() ? "var(--color-on-primary-container)" : "var(--color-on-surface)"
              }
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
      </Show>
      <Button
        layout="position"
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
  density: BarWidgetDensity;
  anchor: NativeNode | undefined;
  trackBlur: TrackBlurNode | undefined;
}) {
  const { activePluginPanelTarget } = useShellStore();
  const blurRef = useBlurRef((node) => props.trackBlur?.(node));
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
      layout
      testId={`bar-plugin-slot-${props.slot.id}`}
      data-active={active() ? "true" : null}
      data-vertical={props.vertical ? "true" : "false"}
      data-docked={props.docked ? "true" : "false"}
      onClick={(event) => event.stopPropagation()}
      class={cx("zs-bar-segment", styles.segment, styles.segmentSurface, styles.pluginSlot)}
    >
      {props.slot.render({
        get vertical() {
          return props.vertical;
        },
        get density() {
          return props.density;
        },
        ...(props.anchor ? { anchor: props.anchor } : {}),
      })}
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
  useShellTheme(store.theme.data, store.backdropBlurEnabled, store.invokePublic);
  const vertical = createMemo(() => props.layout.isVertical);
  const docked = createMemo(() => props.layout.style === "docked");
  // Wait for the first configured layout on this edge, without remounting live plugins.
  const [root, setRoot] = createSignal<NativeNode>();
  const [placedEdge, setPlacedEdge] = createSignal<ResolvedBarLayout["position"]>();
  const placed = () => placedEdge() === props.layout.position;
  observeGeometry(
    () => (!placed() && store.settings.data() ? root() : undefined),
    "borderSize",
    () => setPlacedEdge(props.layout.position),
  );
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
  const configuredTray = createMemo(() =>
    partitionTrayItems(trayItems(), store.settings.data()?.bar.tray),
  );
  const activateWorkspace = (id: number) => {
    void invokePublic("wayland.workspace.activate", { workspace_id: id });
  };

  const visible: Readonly<Partial<Record<BarBuiltin, () => boolean>>> = {
    launcher: () => props.launcher,
    active_window: () => Boolean(activeWindow()),
    media: () => Boolean(player()),
    tray: () => configuredTray().visible.length > 0 || configuredTray().collapsed.length > 0,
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
      if (isSystem(occurrence)) {
        if (!run) {
          run = [];
          if (zone === "right" && config().layout === undefined && docked()) {
            result.push({ kind: "legacy-divider", key: "legacy-divider", items: [], spaced: true });
          }
          result.push({
            kind: "system",
            key: `${zone}:system:${systemRuns++}`,
            items: run,
            spaced: spaced || result.at(-1)?.kind === "legacy-divider",
          });
        }
        run.push(occurrence);
      } else {
        run = undefined;
        const { item, key } = occurrence;
        result.push({
          kind: "item",
          key: item.kind === "builtin" || item.kind === "plugin" ? itemIdentity(item) : key,
          items: [occurrence],
          spaced,
        });
      }
      previous = occurrence;
    };
    const authored = draft().zones[zone];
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
    return result;
  }

  const tracks = createMemo((): BarTracks => ({
    left: groupsFor("left"),
    center: groupsFor("center"),
    right: groupsFor("right"),
  }));
  const widths = new Map<string, BarWidths>();
  // Native geometry observers run one at a time. Commit a frame's measurements together so a
  // width from the old layout cannot be attributed to a density selected by an earlier callback.
  const [revision, setRevision] = createSignal(0);
  let cancelFit: (() => void) | undefined;
  function scheduleFit() {
    cancelFit ??= registerFrameTicker(() => {
      cancelFit = undefined;
      setRevision((n) => n + 1);
      return false;
    });
  }
  onCleanup(() => cancelFit?.());
  const reportWidth = (key: string, mode: BarWidgetDensity, width: number) => {
    const sizes = widths.get(key) ?? {};
    if (sizes[mode] === width) return;
    sizes[mode] = width;
    widths.set(key, sizes);
    scheduleFit();
  };
  let barWidth = 0;
  observeGeometry(root, "borderSize", ({ width }) => {
    if (barWidth === width) return;
    barWidth = width;
    scheduleFit();
  });
  let measuredWorkspaceStyle = config().workspace_style;
  let measuredWorkspaceDirection = config().workspace_direction;
  const fit = createMemo<BarFit | undefined>((previous) => {
    if (vertical()) return undefined;
    revision();
    // The collapsed control can't report changes to the full indicator's width.
    if (
      config().workspace_style !== measuredWorkspaceStyle ||
      config().workspace_direction !== measuredWorkspaceDirection
    ) {
      measuredWorkspaceStyle = config().workspace_style;
      measuredWorkspaceDirection = config().workspace_direction;
      if (previous?.density.get("workspaces") === "minimal") widths.delete("workspaces");
    }
    const { shadowBleed } = props.layout;
    const inset = docked() ? 20 : shadowBleed.left + shadowBleed.right;
    const tray = configuredTray();
    return fitTopBar(
      tracks(),
      (barWidth || props.layout.width) - inset,
      widths,
      { visible: tray.visible.length, collapsed: tray.collapsed.length > 0 },
      docked(),
      previous,
    );
  });
  const visibleLimit = createMemo(() =>
    fit()?.hidden.has("tray") ? 0 : trayLimit(fit()?.density.get("tray") ?? "full"),
  );
  const trayPartition = createMemo(() =>
    visibleLimit() === undefined
      ? configuredTray()
      : partitionTrayItems(trayItems(), store.settings.data()?.bar.tray, visibleLimit()),
  );
  const moreItems = createMemo(() => {
    const hidden = fit()?.hidden;
    if (!hidden?.size) return [];
    return BAR_ZONES.flatMap((zone) =>
      tracks()[zone].flatMap((group) =>
        hidden.has(group.key)
          ? group.items.filter(({ item }) => item.kind === "builtin" || item.kind === "plugin")
          : [],
      ),
    );
  });
  const moreActive = () => store.activeBarMore()?.parentSurface === surfaceName();
  createEffect(
    () => moreActive() && !moreItems().length,
    (empty) => {
      if (empty) store.closeBarMore();
    },
  );
  onCleanup(() => {
    if (moreActive()) store.closeBarMore();
    if (store.activeTrayOverflow()?.parentSurface === surfaceName()) store.closeTrayOverflow();
  });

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
    joinedAfter: () => boolean,
    density: Accessor<BarWidgetDensity>,
    anchor?: NativeNode,
  ): NativeChild {
    const trackBlur = anchor ? undefined : props.trackBlur;
    const blurRef = (node: NativeNode) => trackBlur?.(node);
    if (item.kind === "plugin") {
      return (
        <Show when={livePlugins().get(itemIdentity(item))}>
          {(slot) => (
            <PluginSlotIsland
              slot={slot()}
              vertical={vertical()}
              docked={docked()}
              monitorId={props.monitor.id}
              density={density()}
              anchor={anchor}
              trackBlur={trackBlur}
            />
          )}
        </Show>
      );
    }
    if (item.kind !== "builtin") return null;
    const moduleProps = {
      anchor,
      get density() {
        return density();
      },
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
    };
    switch (item.id) {
      case "launcher":
      case "clipboard": {
        const panel = item.id;
        const launcher = panel === "launcher";
        const capturePaused = () => !launcher && store.clipboard.data()?.incognito === true;
        const launcherRef = useBlurRef(blurRef);
        return (
          <Button
            ref={launcherRef}
            layout="position"
            testId={`bar-${panel}`}
            ariaLabel={
              launcher ? "Launcher" : capturePaused() ? "Clipboard (capture paused)" : "Clipboard"
            }
            data-bar-segment={docked() ? "docked" : "floating"}
            data-active={activePanel() === panel ? "true" : null}
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx("zs-bar-segment", styles.segment, styles.launcherButton)}
            onClick={(event) => {
              event.stopPropagation();
              togglePanel(panel, { monitorId: props.monitor.id });
            }}
          >
            <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
              <ShellIcon
                name={launcher ? "apps" : capturePaused() ? "visibilityOff" : "copy"}
                size={18}
                color={capturePaused() ? "var(--color-tertiary)" : "var(--color-primary)"}
              />
            </box>
          </Button>
        );
      }
      case "workspaces": {
        const workspacesRef = useBlurRef(blurRef);
        const summary = createMemo(() => {
          const style = config().workspace_style ?? "list";
          if (vertical() || style === "list" || density() === "minimal") return;
          const items = workspaces();
          const index = items.findIndex((ws) => ws.active);
          const active = items[index];
          if (!active) return;
          const label = resolveWorkspaceLabel(active, props.workspaceNumbers, index);
          const name = label && !props.workspaceNumbers ? `, ${label}` : "";
          return {
            items,
            index,
            label,
            stacked: style === "stack",
            ariaLabel: `Overview, workspace ${index + 1} of ${items.length}${name}`,
          };
        });
        return (
          <box
            ref={workspacesRef}
            layout
            testId="bar-workspaces"
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx(
              "zs-bar-workspaces",
              "zs-bar-segment",
              styles.segment,
              styles.segmentSurface,
              styles.workspacesIsland,
            )}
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
            <Show when={!summary() && density() !== "minimal"}>
              <WorkspaceTrack
                workspaces={workspaces}
                vertical={vertical()}
                docked={docked()}
                workspaceNumbers={props.workspaceNumbers}
                activate={activateWorkspace}
              />
              <Show when={workspaces().length > 0}>
                <Divider vertical={vertical()} short layout="position" />
              </Show>
            </Show>
            <Button
              layout="position"
              testId="bar-overview"
              ariaLabel={summary()?.ariaLabel ?? "Overview"}
              data-summary={summary() ? "true" : null}
              selected={activePanel() === "overview"}
              data-vertical={vertical() ? "true" : "false"}
              data-docked={docked() ? "true" : "false"}
              class={styles.overviewButton}
              onClick={(event) => {
                event.stopPropagation();
                togglePanel("overview", { monitorId: props.monitor.id });
              }}
            >
              <Show
                when={summary()}
                fallback={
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
                }
              >
                {(current) => (
                  <CompactWorkspace
                    items={current().items}
                    index={current().index}
                    label={current().label}
                    numbered={props.workspaceNumbers}
                    stacked={current().stacked}
                    horizontal={config().workspace_direction === "horizontal"}
                    docked={docked()}
                  />
                )}
              </Show>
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
                density={density()}
                trackBlur={trackBlur}
              />
            )}
          </Show>
        );
      case "clock":
        return (
          <ClockPill
            {...moduleProps}
            active={activePanel() === "calendar"}
            clock={props.clock}
            seconds={props.seconds}
            trackBlur={trackBlur}
          />
        );
      case "media":
        return (
          <Show when={player()}>
            {(active) => {
              const mediaRef = useBlurRef(blurRef);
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
                  layout
                  testId="bar-media"
                  data-density={density()}
                  ariaLabel={mediaLabel()}
                  data-bar-segment={docked() ? "docked" : "floating"}
                  data-active={activePanel() === "media" ? "true" : null}
                  data-vertical={vertical() ? "true" : "false"}
                  data-docked={docked() ? "true" : "false"}
                  class={cx("zs-bar-media", "zs-bar-segment", styles.segment, styles.mediaButton)}
                  onClick={(event) => {
                    event.stopPropagation();
                    togglePanel("media", {
                      monitorId: props.monitor.id,
                      parentSurface: surfaceName(),
                      anchorRect: resolveBarPopupAnchor(props.layout, {
                        align: "target",
                        targetRect: getWindowRect(anchor ?? event.currentTarget),
                      }),
                    });
                  }}
                  {...secondaryAction(() => {
                    void invokePublic("media.play-pause", { player_id: active().id });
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
                    <Show when={!vertical() && density() !== "minimal"}>
                      <text testId="bar-media-text" class={styles.mediaText}>
                        {density() === "compact"
                          ? active().metadata.title || active().identity
                          : mediaLabel()}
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
            {...moduleProps}
            active={activePanel() === "system-monitor"}
            trackBlur={trackBlur}
          />
        );
      case "tray": {
        const trayRef = useBlurRef(blurRef);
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
            layout
            testId="bar-tray"
            data-vertical={vertical() ? "true" : "false"}
            data-docked={docked() ? "true" : "false"}
            class={cx(
              "zs-bar-tray",
              "zs-bar-segment",
              styles.segment,
              styles.segmentSurface,
              styles.trayIsland,
            )}
            {...secondaryAction(() => store.openSettingsWindow("bar", "tray-rules"))}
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
                    visibleLimit,
                    monitorId: props.monitor.id,
                    parentSurface: surfaceName(),
                    anchorRect: resolveBarPopupAnchor(props.layout, {
                      align: "target",
                      targetRect: getWindowRect(anchor ?? event.currentTarget),
                    }),
                  });
                }}
                {...secondaryAction(() => store.openSettingsWindow("bar", "tray-rules"))}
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

  function moreMenu(anchor: NativeNode) {
    return (
      <For each={moreItems()} keyed={({ item }) => itemIdentity(item)}>
        {(entry) => (
          <row class={styles.moreRow}>
            <text class={styles.moreLabel}>{itemLabel(entry().item, draft())}</text>
            {renderItem(
              entry().item,
              () => false,
              () => {
                const item = entry().item;
                if (item.kind === "plugin") return "compact";
                if (item.kind === "builtin" && (item.id === "tray" || item.id === "workspaces"))
                  return "minimal";
                return "full";
              },
              anchor,
            )}
          </row>
        )}
      </For>
    );
  }

  return (
    <box
      ref={setRoot}
      testId={`bar-root-${props.monitor.id}`}
      data-theme-rev={String(store.theme.revision())}
      data-position={props.layout.position}
      data-bar-style={props.layout.style}
      data-vertical={vertical() ? "true" : "false"}
      data-active-panel={activePanel() ?? "none"}
      onPointerDownCapture={() => {
        store.recordBarPointerDown();
      }}
      onClick={() => {
        dismissOverlay();
      }}
      {...shellThemeRootAttrs(store.theme.data(), store.backdropBlurEnabled())}
      class={cx("zs-bar", styles.barRoot)}
      style={rootStyle()}
    >
      <MotionConfig reducedMotion={placed() && !fit()?.measuring ? undefined : true}>
        <For each={BAR_ZONES} keyed={(zone) => zone}>
          {(zone) => {
            const groups = createMemo(() => {
              const items = tracks()[zone()];
              const hidden = fit()?.hidden;
              return hidden?.size ? items.filter((group) => !hidden.has(group.key)) : items;
            });
            return (
              <BarZoneTrack
                zone={zone()}
                vertical={vertical()}
                groups={groups()}
                fit={fit()}
                reportWidth={reportWidth}
                centerFills={groups().some(({ items }) =>
                  items.some(({ item }) => item.kind === "flex_spacer"),
                )}
                isLive={isLive}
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
              >
                <Show when={zone() === "right" && moreItems().length > 0}>
                  {() => {
                    const moreRef = useBlurRef((node) => props.trackBlur(node));
                    return (
                      <Button
                        ref={moreRef}
                        testId="bar-more"
                        ariaLabel="More bar items"
                        ariaHasPopup="menu"
                        expanded={moreActive()}
                        data-bar-segment={docked() ? "docked" : "floating"}
                        data-docked={String(docked())}
                        data-active={moreActive() ? "true" : null}
                        class={cx(
                          "zs-bar-segment",
                          styles.segment,
                          styles.launcherButton,
                          styles.moreButton,
                        )}
                        onClick={(event) => {
                          event.stopPropagation();
                          const anchor = event.currentTarget;
                          store.toggleBarMore({
                            parentSurface: surfaceName(),
                            monitorId: props.monitor.id,
                            width: Math.min(312, props.layout.width - 24),
                            anchorRect: resolveBarPopupAnchor(props.layout, {
                              align: "target",
                              targetRect: getWindowRect(anchor),
                            }),
                            render: () => moreMenu(anchor),
                          });
                        }}
                      >
                        <box data-press-visual="compact" ariaHidden class={styles.pressInner}>
                          <ShellIcon name="menu" size={16} />
                        </box>
                      </Button>
                    );
                  }}
                </Show>
              </BarZoneTrack>
            );
          }}
        </For>
      </MotionConfig>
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
      layout
      testId="bar-system-capsule"
      data-vertical={String(props.vertical)}
      data-docked={String(props.docked)}
      data-has-ime={String(props.hasIme)}
      class={cx(
        "zs-bar-system",
        "zs-bar-segment",
        styles.segment,
        styles.segmentSurface,
        styles.systemPill,
      )}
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
