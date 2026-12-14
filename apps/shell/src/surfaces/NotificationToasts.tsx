import { shellThemeRootAttrs } from "../theme.ts";
import {
  For,
  LayoutGroup,
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  observeGeometry,
  onCleanup,
  scrollTo,
  type Accessor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { M3Motion } from "@z-shell/sdk/primitives";
import { ShellLayerSurface } from "@z-shell/sdk/zgui";
import {
  NotificationGroup,
  createNotificationClock,
  createNotificationExpansion,
} from "../components/NotificationGroup.tsx";
import {
  createOpacityEnter,
  createRetainedPresence,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import {
  notificationDecks,
  notificationPlacement,
  type ToastPlacement,
} from "../notification-placement.ts";
import { useShellStore } from "../store.ts";
import {
  isSessionLockActive,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  type NotificationItem,
  type NotificationPopupGroup,
} from "../topics.ts";
import styles from "./NotificationToasts.module.css";

type TrackNode = (node: NativeNode) => () => void;

function ToastSurface(props: {
  output: string;
  name: string;
  layer: "top" | "overlay";
  groups: readonly NotificationPopupGroup[];
  placement: ToastPlacement;
  offset?: number;
  availableHeight: number;
  onHeight?: (height: number) => void;
  setPaused: (paused: boolean) => void;
  trackActionDispatch: (pending: Promise<void>) => void;
  visible: Accessor<boolean>;
  spatial: M3Spring;
  opacity: M3Spring;
}): NativeChild {
  const { theme, publicClient, invokePublic, backdropBlurEnabled } = useShellStore();
  const [trackedNodes, setTrackedNodes] = createSignal<readonly NativeNode[]>([]);
  const [blurNodes, setBlurNodes] = createSignal<readonly NativeNode[]>([]);
  const expansion = createNotificationExpansion(() => props.groups);
  const now = createNotificationClock(() => props.visible());
  const [hovered, setHovered] = createSignal(false);
  const bottom = createMemo(() => props.placement.vertical === "bottom");
  // Leave at least 24px of the side bleed even at the start of the slide.
  const slide = createMemo(() => {
    const { origin } = props.placement;
    return origin === "left" ? -4 : origin === "right" ? 4 : 0;
  });
  const scheme = useMotionScheme();

  createEffect(
    () => props.visible() && (expansion.keys().length > 0 || hovered()),
    (paused) => {
      props.setPaused(paused);
    },
  );
  onCleanup(() => props.setPaused(false));

  const [scrollNode, setScrollNode] = createSignal<NativeNode>();
  createEffect(scrollNode, (node) => {
    if (node && props.onHeight) {
      const report = props.onHeight;
      return observeGeometry(node, "borderSize", (size) => report(Math.ceil(size.height)));
    }
  });
  let resetScrollTop = false;
  createEffect(
    () => [scrollNode(), bottom()] as const,
    ([node, alignBottom]) => {
      if (!node) return;
      if (!alignBottom) {
        if (resetScrollTop) scrollTo(node, { top: 0, behavior: "instant" });
        resetScrollTop = false;
        return;
      }
      resetScrollTop = true;
      // Keep the scrollport in normal coordinates so older cards stay reachable.
      // Follow the anchored end as content grows, unless the user has scrolled away.
      let lastMax: number | undefined;
      let atEnd = true;
      return observeGeometry(node, "scrollPosition", ({ offset, contentSize, scrollport }) => {
        const max = Math.max(0, contentSize.height - scrollport.height);
        const reachedEnd = offset.y >= max - 1;
        const extentChanged = max !== lastMax;
        lastMax = max;
        if (extentChanged && atEnd && !reachedEnd) {
          scrollTo(node, { top: max, behavior: "instant" });
        } else {
          atEnd = reachedEnd;
        }
      });
    },
  );

  const dismissGroup = async (items: readonly NotificationItem[]) => {
    const client = publicClient();
    if (client) {
      try {
        for (let offset = 0; offset < items.length; offset += 64) {
          const slice = items
            .slice(offset, offset + 64)
            .map((item) => ({ id: item.id, revision: item.revision }));
          await client.invokeCommand("notifications.dismiss-popups", [], { items: slice });
        }
        return;
      } catch (error) {
        const message =
          error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
        const isUnknownCommand =
          (typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: unknown }).code === -32601) ||
          message.includes("unknown command") ||
          message.includes("method not found");
        if (!isUnknownCommand) return;
      }
    }
    for (const item of items) {
      void invokePublic("notifications.dismiss", { id: item.id });
    }
  };

  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const track: TrackNode = (node) => {
    if (disposed) return () => {};
    setTrackedNodes((nodes) => (nodes.includes(node) ? nodes : [...nodes, node]));
    return () => {
      if (disposed) return;
      setTrackedNodes((nodes) => nodes.filter((candidate) => candidate !== node));
    };
  };
  const trackBlur: TrackNode = (node) => {
    if (disposed) return () => {};
    setBlurNodes((nodes) => (nodes.includes(node) ? nodes : [...nodes, node]));
    return () => {
      if (disposed) return;
      setBlurNodes((nodes) => nodes.filter((candidate) => candidate !== node));
    };
  };
  const surfaceHeight = createMemo(() => {
    const budget =
      props.groups.length > 1 || props.groups.some((group) => group.items.length > 1)
        ? props.availableHeight
        : Math.min(props.availableHeight, 456);
    return Math.max(1, budget);
  });

  return (
    <ShellLayerSurface
      namespace="z-shell-notifications"
      name={props.name}
      output={props.output}
      layer={props.layer}
      anchor={[props.placement.vertical, props.placement.horizontal]}
      margin={{
        [props.placement.vertical]: props.placement.verticalMargin + (props.offset ?? 0),
        [props.placement.horizontal]: props.placement.horizontalMargin,
      }}
      width={props.placement.width}
      height={surfaceHeight()}
      exclusiveZone={-1}
      keyboard="none"
      inputRegion={props.visible() ? trackedNodes() : "empty"}
      blurRegion={
        props.visible() && backdropBlurEnabled() && blurNodes().length > 0 ? blurNodes() : "none"
      }
    >
      <column
        inert={!props.visible()}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
        class={cx("zs-notification-toasts", styles.toastSurfaceRoot, bottom() && styles.bottom)}
      >
        <M3Motion role="fastSpatial" bounded>
          <scroll
            layout="both"
            ref={setScrollNode}
            testId="toast-expanded-scroll"
            role="scrollView"
            ariaLabel="Active notifications"
            class={styles.scrollArea}
            style={{ maxHeight: `${surfaceHeight()}px` }}
          >
            <LayoutGroup>
              {/* A bottom header occupies the existing 38px shadow inset, keeping the head pinned. */}
              <column
                class={cx(
                  styles.toastList,
                  bottom() &&
                    props.groups[0] !== undefined &&
                    expansion.keys().includes(props.groups[0].appKey) &&
                    styles.headerInset,
                )}
              >
                <For each={props.groups} keyed={(group) => group.appKey}>
                  {(group) => {
                    const fade = createOpacityEnter("fastEffects", scheme);
                    return (
                      <column
                        layout="position"
                        class={styles.toastGroup}
                        style={{
                          opacity: Math.max(0, Math.min(1, fade() * props.opacity())),
                          transformOrigin: `${props.placement.vertical} ${props.placement.origin}`,
                          transform:
                            scheme() === "reduced"
                              ? "none"
                              : `translateX(${((1 - props.spatial()) * slide()).toFixed(2)}px) scale(${(0.96 + props.spatial() * 0.04).toFixed(4)})`,
                        }}
                      >
                        <NotificationGroup
                          group={group}
                          now={now}
                          expanded={() =>
                            group().items.length > 1 && expansion.keys().includes(group().appKey)
                          }
                          toast={{
                            bottom,
                            track,
                            trackBlur,
                            onActionDispatch: props.trackActionDispatch,
                          }}
                          onToggleGroup={() => expansion.toggle(group().appKey)}
                          onDismissGroup={() => void dismissGroup(group().items)}
                        />
                      </column>
                    );
                  }}
                </For>
              </column>
            </LayoutGroup>
          </scroll>
        </M3Motion>
      </column>
    </ShellLayerSurface>
  );
}

export function NotificationToasts(): NativeChild {
  const {
    monitors,
    notifications,
    outputs,
    sessionLock,
    settings,
    notificationAnchor,
    notificationPopupTarget,
    invokePublic,
  } = useShellStore();
  const preferences = () => settings.data()?.notifications;
  const [regularPaused, setRegularPaused] = createSignal(false);
  const [criticalPaused, setCriticalPaused] = createSignal(false);
  let pendingAction: Promise<void> | undefined;
  let lastPaused = false;
  let disposed = false;
  const trackActionDispatch = (pending: Promise<void>) => {
    pendingAction = pending;
  };
  createEffect(
    () => regularPaused() || criticalPaused(),
    (paused) => {
      if (paused === lastPaused) return;
      lastPaused = paused;
      const dispatch = pendingAction;
      pendingAction = undefined;
      const publish = () => {
        if (!disposed && paused === lastPaused)
          void invokePublic("notifications.set-paused", { paused });
      };
      if (dispatch) void dispatch.finally(publish);
      else publish();
    },
  );
  onCleanup(() => {
    disposed = true;
    if (lastPaused)
      queueMicrotask(() => {
        void invokePublic("notifications.set-paused", { paused: false });
      });
  });
  const scheme = useMotionScheme();
  const target = createMemo(() => {
    const route = notificationPopupTarget();
    return route?.inPanel ? null : route;
  });
  const presence = createRetainedPresence(target, {
    scheme,
    enterRole: "defaultSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
    instantExit: () =>
      notificationPopupTarget()?.inPanel === true ||
      notifications.data()?.dnd === true ||
      isSessionLockActive(sessionLock.data()),
  });
  return (
    <Show when={presence.value()?.output} keyed>
      {(output) => {
        const geometry = createMemo<ToastPlacement>(() => {
          const position = preferences()?.position ?? "clock";
          const monitor = monitors().find((candidate) => candidate.id === output);
          if (!monitor) {
            return {
              horizontal: "left",
              origin: "center",
              vertical: "top",
              horizontalMargin: 0,
              verticalMargin: 0,
              width: 1,
              availableHeight: 1,
            };
          }
          const desktopOutputs = outputs.data();
          return notificationPlacement(
            resolveMonitorLogicalSize(monitor, desktopOutputs),
            resolveBarLayout(settings.data()?.bar, monitor, desktopOutputs),
            position === "clock" ? notificationAnchor(output) : undefined,
            position,
          );
        });
        const decks = createMemo(() =>
          notificationDecks(
            presence.value()?.popups ?? [],
            preferences()?.show_over_fullscreen ?? "none",
          ),
        );
        const [criticalHeight, setCriticalHeight] = createSignal(0);
        const available = () => geometry().availableHeight;
        const split = () => decks().critical.length > 0 && decks().regular.length > 0;
        const criticalLimit = () => (split() ? Math.floor(available() / 2) : available());
        const offset = () =>
          split() ? Math.min(criticalHeight() || criticalLimit(), criticalLimit()) : 0;
        return (
          <>
            <Show when={decks().critical.length > 0}>
              <ToastSurface
                name="notification-toasts-critical"
                layer="overlay"
                output={output}
                groups={decks().critical}
                placement={geometry()}
                availableHeight={criticalLimit()}
                onHeight={setCriticalHeight}
                setPaused={setCriticalPaused}
                trackActionDispatch={trackActionDispatch}
                visible={presence.visible}
                spatial={presence.progress}
                opacity={presence.opacity}
              />
            </Show>
            <Show when={decks().regular.length > 0}>
              <ToastSurface
                name="notification-toasts"
                layer={decks().layer}
                output={output}
                groups={decks().regular}
                placement={geometry()}
                offset={offset()}
                availableHeight={available() - offset()}
                setPaused={setRegularPaused}
                trackActionDispatch={trackActionDispatch}
                visible={presence.visible}
                spatial={presence.progress}
                opacity={presence.opacity}
              />
            </Show>
          </>
        );
      }}
    </Show>
  );
}
