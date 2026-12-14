import {
  cx,
  PopupSurface,
  Show,
  Transition,
  createMemo,
  createSignal,
  focus,
  untrack,
  type NativeChild,
  type NativeNode,
  type PopupSurfacePlacement,
} from "@hewel/zgui";
import {
  M3_DURATIONS,
  createRetainedPresence,
  panelMotionStyle,
  popoverContentMotionStyle,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import { useShellStore } from "../store.ts";
import { shellThemeRootAttrs, useShellTheme } from "../theme.ts";
import {
  PANEL_MAX_HEIGHTS,
  POPOVER_SHADOW_INSETS,
  isSessionLockActive,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  type BarPosition,
  type BarStyle,
  type LogicalSize,
  type ResolvedBarLayout,
} from "../topics.ts";
import { BatteryPanel } from "./BatteryPanel.tsx";
import { CalendarPanel } from "./CalendarPanel.tsx";
import { MediaPanel } from "./MediaPanel.tsx";
import { NotificationsPanel } from "./NotificationsPanel.tsx";
import { QuickSettingsPanel } from "./QuickSettingsPanel.tsx";
import styles from "./ShellPanels.module.css";
import { SystemMonitorPanel } from "./SystemMonitorPanel.tsx";

const panels = {
  "quick-settings": {
    width: 396,
    maxHeight: PANEL_MAX_HEIGHTS["quick-settings"],
    Component: QuickSettingsPanel,
  },
  calendar: { width: 396, maxHeight: PANEL_MAX_HEIGHTS.calendar, Component: CalendarPanel },
  media: { width: 396, maxHeight: PANEL_MAX_HEIGHTS.media, Component: MediaPanel },
  battery: { width: 396, maxHeight: PANEL_MAX_HEIGHTS.battery, Component: BatteryPanel },
  "system-monitor": {
    width: 396,
    maxHeight: PANEL_MAX_HEIGHTS["system-monitor"],
    Component: SystemMonitorPanel,
  },
};

type PopupPanelId = keyof typeof panels;
// Keep the surface ceiling stable while a taller outgoing card is still being painted.
const popupMaxHeight = Math.max(...Object.values(panels).map((panel) => panel.maxHeight));

export { POPOVER_SHADOW_INSETS, styles as shellPanelsStyles };

export function resolvePopoverGeometry(
  position: BarPosition,
  style: BarStyle,
  centered = false,
): {
  readonly placement: PopupSurfacePlacement;
  readonly offset: { readonly x: number; readonly y: number };
} {
  const offsetPx = style === "docked" ? 10 : 12;
  switch (position) {
    case "left":
      // Bottom-align popovers triggered from the bottom-left Status Island (DESIGN.md D3/D10/D16).
      return {
        placement: centered
          ? { anchor: "right", gravity: "right", flip: true, slide: true }
          : { anchor: "bottom-right", gravity: "top-right", flip: true, slide: true },
        offset: { x: offsetPx, y: 0 },
      };
    case "right":
      return {
        placement: centered
          ? { anchor: "left", gravity: "left", flip: true, slide: true }
          : { anchor: "bottom-left", gravity: "top-left", flip: true, slide: true },
        offset: { x: -offsetPx, y: 0 },
      };
    default:
      return {
        placement: {
          anchor: centered ? "bottom" : "bottom-right",
          gravity: centered ? "bottom" : "bottom-left",
          flip: true,
          slide: true,
        },
        offset: { x: 0, y: offsetPx },
      };
  }
}

const CLOCK_PANEL_GAP = 12;
const CLOCK_PANEL_HEIGHT = 400;

interface ClockPanelLayout {
  readonly width: number;
  readonly cardWidth: number;
  readonly calendarHeight: number;
  readonly notificationsHeight: number;
  readonly direction: "column" | "row" | "row-reverse";
}

function clockPanelLayout(
  size: LogicalSize,
  bar: ResolvedBarLayout,
  offset: { x: number; y: number },
): ClockPanelLayout {
  const inset = bar.exclusiveZone + Math.abs(bar.isVertical ? offset.x : offset.y);
  const availableWidth = size.width - (bar.isVertical ? inset : 0);
  const availableHeight = size.height - (bar.isVertical ? 0 : inset);
  const cardWidth = Math.min(panels.calendar.width, availableWidth);
  const pairWidth = cardWidth * 2 + CLOCK_PANEL_GAP;
  const stacked = pairWidth > availableWidth;
  const height = Math.min(
    availableHeight,
    stacked ? panels.calendar.maxHeight : CLOCK_PANEL_HEIGHT,
  );
  // Reserve space for the controls and at least one notification on short portrait outputs.
  const calendarHeight = stacked
    ? Math.min(CLOCK_PANEL_HEIGHT, Math.max(Math.floor(height / 2), height - CLOCK_PANEL_GAP - 200))
    : height;
  return {
    width: stacked ? cardWidth : pairWidth,
    cardWidth,
    calendarHeight,
    notificationsHeight: stacked ? height - calendarHeight - CLOCK_PANEL_GAP : height,
    direction: stacked ? "column" : bar.position === "right" ? "row-reverse" : "row",
  };
}

function PanelContent(props: {
  id: PopupPanelId;
  position: BarPosition;
  centered: boolean;
  inert: boolean;
  spatial: M3Spring;
  opacity: M3Spring;
  layout: ClockPanelLayout | null;
  cardRef: (node: NativeNode) => void;
  notificationsRef: (node: NativeNode) => void;
}) {
  const { invokePublic, theme, backdropBlurEnabled, closePanels } = useShellStore();
  useShellTheme(theme.data, backdropBlurEnabled, invokePublic);
  const scheme = useMotionScheme();
  const motion = createMemo(() =>
    panelMotionStyle(props.spatial(), props.position, props.centered, {
      opacity: props.opacity(),
      reduced: scheme() === "reduced",
    }),
  );
  const contentMotion = createMemo(() =>
    popoverContentMotionStyle(props.spatial(), props.opacity(), scheme() === "reduced"),
  );

  function Card(card: { id: PopupPanelId | "notifications"; cardRef: (node: NativeNode) => void }) {
    const dimensions = createMemo(() => {
      const layout = props.layout;
      if (!layout) return { maxHeight: `${panels[props.id].maxHeight}px` };
      const height =
        card.id === "notifications" ? layout.notificationsHeight : layout.calendarHeight;
      return { width: `${layout.cardWidth}px`, height: `${height}px` };
    });
    return (
      <box
        layout={props.layout ? "both" : "size"}
        ref={card.cardRef}
        testId={`panel-root-${card.id}`}
        data-theme-rev={String(theme.revision())}
        class={cx("zs-popover", styles.popoverFrame)}
        style={{ ...dimensions(), ...motion() }}
      >
        <Transition
          value={card.id}
          mode="fade-through"
          duration={M3_DURATIONS.short4}
          layout="size"
          class={cx("zs-popover-content", styles.popoverContent)}
          data-paired={props.layout ? "true" : null}
          style={contentMotion()}
        >
          {(id) => {
            if (id === "notifications") return <NotificationsPanel />;
            const Page = panels[id].Component;
            return <Page />;
          }}
        </Transition>
      </box>
    );
  }

  return (
    <box
      inert={props.inert}
      {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
      class={styles.popoverBleed}
      style={
        props.layout ? { flexDirection: props.layout.direction, gap: `${CLOCK_PANEL_GAP}px` } : {}
      }
      tabIndex={-1}
      ref={(node) => {
        if (props.id === "calendar") focus(node);
      }}
      onKeyDown={(event) => {
        if (props.id === "calendar" && event.key === "Escape") {
          event.preventDefault();
          closePanels();
        }
      }}
    >
      <Card id={props.id} cardRef={props.cardRef} />
      <Show when={props.layout}>
        <Card id="notifications" cardRef={props.notificationsRef} />
      </Show>
    </box>
  );
}

export function ShellPanels(): NativeChild {
  const {
    activePanelTarget,
    monitors,
    outputs,
    overlayKind,
    barPopupGrab,
    dismissBarPopupFromCompositor,
    backdropBlurEnabled,
    settings,
    sessionLock,
  } = useShellStore();
  const scheme = useMotionScheme();
  const lockActive = () => isSessionLockActive(sessionLock.data());
  const popup = createMemo(() => {
    if (lockActive()) return null;
    const target = activePanelTarget();
    if (
      !target?.parentSurface ||
      !target.popup ||
      target.id === "launcher" ||
      target.id === "overview" ||
      target.id === "clipboard"
    )
      return null;
    return { target, id: target.id, surface: target.popup };
  });
  const presence = createRetainedPresence(popup, {
    scheme,
    enterRole: "defaultSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
    instantExit: () => lockActive() || (overlayKind() !== null && popup() === null),
  });
  return (
    <Show when={presence.value()?.surface} keyed>
      {(surface) => {
        const entry = untrack(() => presence.value()!);
        const initialGrab = untrack(barPopupGrab);
        const { target } = entry;
        const panelId = () => presence.value()?.id ?? entry.id;
        const centered = target.id === "calendar";
        const position = (): BarPosition => settings.data()?.bar.position ?? "top";
        const barStyle = (): BarStyle => settings.data()?.bar.style ?? "docked";
        const geometry = createMemo(() => resolvePopoverGeometry(position(), barStyle(), centered));
        const handleDismiss = () => {
          presence.dismissInstant();
          dismissBarPopupFromCompositor("panel");
        };
        const [cardNode, setCardNode] = createSignal<NativeNode | null>(null);
        const [notificationsNode, setNotificationsNode] = createSignal<NativeNode | null>(null);
        const cards = createMemo(() => {
          const card = cardNode();
          const notifications = notificationsNode();
          return card ? (notifications ? [card, notifications] : [card]) : [];
        });
        const layout = createMemo(() => {
          if (target.id !== "calendar") return null;
          const monitor = monitors().find((m) => m.id === target.monitorId);
          if (!monitor) return null;
          const snapshot = outputs.data();
          return clockPanelLayout(
            resolveMonitorLogicalSize(monitor, snapshot),
            resolveBarLayout(settings.data()?.bar, monitor, snapshot),
            geometry().offset,
          );
        });
        return (
          <PopupSurface
            name={surface.name}
            parent={target.parentSurface}
            anchorRect={target.anchorRect}
            width={layout()?.width ?? panels[panelId()].width}
            height="auto"
            minHeight={80}
            maxHeight={popupMaxHeight}
            geometryInsets={POPOVER_SHADOW_INSETS}
            inputRegion={cards()}
            placement={geometry().placement}
            offset={geometry().offset}
            grab={initialGrab}
            blurRegion={backdropBlurEnabled() && cards().length ? cards() : "none"}
            onDismiss={handleDismiss}
          >
            <PanelContent
              id={panelId()}
              position={position()}
              centered={centered}
              inert={!presence.present()}
              spatial={presence.progress}
              opacity={presence.opacity}
              layout={layout()}
              cardRef={setCardNode}
              notificationsRef={setNotificationsNode}
            />
          </PopupSurface>
        );
      }}
    </Show>
  );
}
