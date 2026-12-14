import {
  Button,
  For,
  Image,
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
import { M3CardAction, M3Collapsible, M3InteractiveCard, M3Motion } from "@z-shell/sdk/primitives";
import { ShellLayerSurface, useDaemonMedia } from "@z-shell/sdk/zgui";
import { invokeNotificationAction } from "../activation.ts";
import { ShellIcon } from "../icons.tsx";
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
  formatNotificationBody,
  isSessionLockActive,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  resolveNotificationMediaLayout,
  splitNotificationActions,
  type NotificationItem,
  type NotificationPopupGroup,
} from "../topics.ts";
import styles from "./NotificationToasts.module.css";

const NOTIFICATION_BLOB_COMMAND = "notifications.fetch-blob";

type TrackNode = (node: NativeNode) => () => void;

function useTrackedRef(track: TrackNode): (node: NativeNode) => void {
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

function ToastCard(props: {
  toast: Accessor<NotificationItem>;
  track: TrackNode;
  bottom: boolean;
  rest?: boolean;
  criticalShell: boolean;
  groupCount?: Accessor<number> | number;
  groupExpanded?: Accessor<boolean> | boolean;
  onToggleGroup?: () => void;
  onDismissGroup?: () => void;
  onActionDispatch?: (pending: Promise<void>) => void;
}): NativeChild {
  const { mediaClient, invokePublic, notificationMediaCache } = useShellStore();
  const countValue = () =>
    typeof props.groupCount === "function" ? props.groupCount() : (props.groupCount ?? 1);
  const expandedValue = () =>
    typeof props.groupExpanded === "function"
      ? props.groupExpanded()
      : (props.groupExpanded ?? false);
  const critical = () => props.toast().urgency === 2;
  const mediaLayout = createMemo(() => resolveNotificationMediaLayout(props.toast()));
  const notificationMedia = {
    fetchCommand: NOTIFICATION_BLOB_COMMAND,
    cache: notificationMediaCache,
  };
  const leading = useDaemonMedia(mediaClient, () => mediaLayout().leadingMedia, notificationMedia);
  const badge = useDaemonMedia(mediaClient, () => mediaLayout().appBadge, notificationMedia);
  const preview = useDaemonMedia(mediaClient, () => mediaLayout().previewBanner, notificationMedia);
  const actions = createMemo(() => splitNotificationActions(props.toast().actions));
  const formattedBody = createMemo(() => formatNotificationBody(props.toast().body));
  const fallbackTone = () =>
    mediaLayout().fallbackKind === "image" ? "image" : critical() ? "critical" : "default";

  const bodyContent = () => (
    <row class={styles.bodyRow}>
      <box class={styles.iconWrapper}>
        <Show
          when={leading.src()}
          fallback={
            <box
              testId={`toast-fallback-${props.toast().id}`}
              data-kind={mediaLayout().fallbackKind}
              data-tone={fallbackTone()}
              class={styles.iconFallback}
            >
              <ShellIcon
                name={
                  mediaLayout().fallbackKind === "image" ? "image" : critical() ? "warning" : "bell"
                }
                size={18}
                color={
                  fallbackTone() === "image"
                    ? "var(--color-on-primary-container)"
                    : fallbackTone() === "critical"
                      ? "var(--color-on-error-container)"
                      : "var(--color-primary)"
                }
              />
            </box>
          }
        >
          <box testId={`toast-icon-${props.toast().id}`} class={styles.iconBox}>
            <Image src={leading.src()} class={styles.leadingImage} />
          </box>
        </Show>
        <Show when={badge.src()}>
          <box testId={`toast-badge-${props.toast().id}`} class={styles.badgeBox}>
            <Image src={badge.src()} class={styles.badgeImage} />
          </box>
        </Show>
      </box>
      <column class={styles.textColumn}>
        <row class={styles.appMetaRow}>
          <text class={styles.appName} data-critical={critical() ? "true" : "false"}>
            {props.toast().app_name}
          </text>
          <Show when={critical()}>
            <text testId={`toast-critical-tag-${props.toast().id}`} class={styles.criticalTag}>
              · Critical
            </text>
          </Show>
        </row>
        <text class={styles.summary}>{props.toast().summary}</text>
        <Show when={formattedBody()}>
          {(body) => (
            <text
              testId={`toast-body-${props.toast().id}`}
              class={cx(styles.bodyText, "notification-body")}
            >
              {body()}
            </text>
          )}
        </Show>
      </column>
    </row>
  );

  const inputRef = useTrackedRef((node) => props.track(node));

  return (
    <M3InteractiveCard
      layout="column"
      layoutId={`toast-${props.toast().id}`}
      motionLayout="position"
      bounded
      ref={inputRef}
      testId={`toast-card-${props.toast().id}`}
      actionTestId={`toast-default-${props.toast().id}`}
      ariaLabel={
        actions().defaultAction
          ? actions().defaultAction!.label.trim() ||
            `Open ${props.toast().summary || props.toast().app_name}`
          : null
      }
      onClick={
        actions().defaultAction
          ? () => {
              const def = actions().defaultAction;
              if (!def) return;
              props.onActionDispatch?.(
                invokeNotificationAction(invokePublic, props.toast(), def.key),
              );
            }
          : undefined
      }
      class={cx(
        styles.toastCard,
        critical() && !props.criticalShell && styles.toastCardCritical,
        props.rest && styles.toastCardRest,
      )}
    >
      <row class={styles.topRow}>
        {bodyContent()}
        <row class={styles.topControls}>
          <Show when={countValue() > 1 && props.onToggleGroup !== undefined}>
            <M3CardAction class={styles.cardActionShrink}>
              <Button
                testId={`toast-group-toggle-${props.toast().id}`}
                ariaLabel={
                  expandedValue()
                    ? `Collapse notifications from ${props.toast().app_name || "app"}`
                    : `Expand ${countValue() - 1} more notifications from ${props.toast().app_name || "app"}`
                }
                expanded={expandedValue()}
                class={styles.groupToggle}
                onClick={() => props.onToggleGroup?.()}
              >
                <text data-tabular="true" class={styles.groupToggleText}>
                  {expandedValue() ? `${countValue()}` : `+${countValue() - 1}`}
                </text>
                <ShellIcon
                  name={expandedValue() !== props.bottom ? "expandLess" : "expandMore"}
                  size={13}
                  color="var(--color-on-primary-container)"
                />
              </Button>
            </M3CardAction>
          </Show>
          <M3CardAction class={styles.cardActionShrink}>
            <Button
              ariaLabel={
                !expandedValue() && countValue() > 1
                  ? `Dismiss all notifications from ${props.toast().app_name || "app"}`
                  : "Dismiss notification"
              }
              testId={`toast-dismiss-${props.toast().id}`}
              class={styles.dismissButton}
              onClick={() => {
                if (!expandedValue() && countValue() > 1 && props.onDismissGroup) {
                  props.onDismissGroup();
                } else {
                  void invokePublic("notifications.dismiss", { id: props.toast().id });
                }
              }}
            >
              <ShellIcon name="close" size={13} color="var(--color-on-surface-variant)" />
            </Button>
          </M3CardAction>
        </row>
      </row>
      <Show when={preview.src()}>
        <box
          testId={`toast-attachment-${props.toast().id}`}
          data-fit={mediaLayout().previewFit}
          class={styles.previewFrame}
        >
          <Image
            src={preview.src()}
            data-fit={mediaLayout().previewFit}
            class={styles.previewImage}
          />
        </box>
      </Show>
      <Show when={actions().buttonActions.length > 0}>
        <row layout="position" class={styles.actionsRow}>
          <For each={actions().buttonActions} keyed={(action) => action.key}>
            {(action, actionIndex) => (
              <M3CardAction class={styles.actionSlot}>
                <Button
                  testId={`toast-action-${props.toast().id}-${action().key}`}
                  data-tone={
                    critical()
                      ? actionIndex() === 0
                        ? "critical-primary"
                        : "critical-secondary"
                      : "default"
                  }
                  class={styles.actionButton}
                  onClick={() => {
                    props.onActionDispatch?.(
                      invokeNotificationAction(invokePublic, props.toast(), action().key),
                    );
                  }}
                >
                  <text class={styles.clipped}>{action().label}</text>
                </Button>
              </M3CardAction>
            )}
          </For>
        </row>
      </Show>
    </M3InteractiveCard>
  );
}

function ToastDeckPeekHit(props: {
  headId: number;
  track: TrackNode;
  onExpand: () => void;
}): NativeChild {
  const inputRef = useTrackedRef((node) => props.track(node));
  return (
    <box
      ref={inputRef}
      testId={`toast-deck-peek-${props.headId}`}
      onClick={() => props.onExpand()}
      class={styles.deckPeekHit}
    />
  );
}

function ToastGroupAssembly(props: {
  group: Accessor<NotificationPopupGroup>;
  expanded: Accessor<boolean>;
  bottom: Accessor<boolean>;
  stackSpatial: M3Spring;
  stackOpacity: M3Spring;
  track: TrackNode;
  trackBlur: TrackNode;
  onToggleGroup: () => void;
  onDismissGroup: () => void;
  onActionDispatch: (pending: Promise<void>) => void;
}): NativeChild {
  const scheme = useMotionScheme();
  const groupFade = createOpacityEnter("fastEffects", scheme);
  const head = () => props.group().items[0]!;
  const rest = createMemo(() => props.group().items.slice(1));
  const count = () => props.group().items.length;
  const criticalShell = createMemo(() => props.group().items.every((item) => item.urgency === 2));
  const reserveDeckSpace = () => count() > 1 && !props.expanded();
  const [closedPresentationReached, setClosedPresentationReached] = createSignal(true);
  const deckVisible = () => reserveDeckSpace() && closedPresentationReached();
  const blurRef = useTrackedRef((node) => props.trackBlur(node));
  const [stage, setStage] = createSignal<NativeNode>();
  const [shell, setShell] = createSignal<NativeNode>();
  const [slot, setSlot] = createSignal<NativeNode>();

  // The stage takes the target height immediately. Wait for both projected boxes
  // before painting the deck or exposing its hit strip over the outgoing tail.
  createEffect(
    () =>
      [props.expanded(), scheme(), closedPresentationReached(), stage(), shell(), slot()] as const,
    ([expanded, motion, closed, stageNode, shellNode, slotNode]) => {
      if (expanded || motion === "reduced") {
        setClosedPresentationReached(!expanded);
        return;
      }
      if (closed || !stageNode || !shellNode || !slotNode) return;
      let targetHeight = Number.NaN;
      let shellHeight = Number.NaN;
      let slotHeight = Number.NaN;
      const check = () => {
        if (slotHeight <= 0.5 && Math.abs(shellHeight - targetHeight) <= 0.5)
          setClosedPresentationReached(true);
      };
      const stopStage = observeGeometry(stageNode, "borderSize", ({ height }) => {
        targetHeight = height;
        check();
      });
      const stopShell = observeGeometry(shellNode, "borderSize", ({ height }) => {
        shellHeight = height;
        check();
      });
      const stopSlot = observeGeometry(slotNode, "borderSize", ({ height }) => {
        slotHeight = height;
        check();
      });
      return () => {
        stopStage();
        stopShell();
        stopSlot();
      };
    },
  );
  const combinedOpacity = () => Math.max(0, Math.min(1, groupFade() * props.stackOpacity()));

  return (
    <column
      testId={`toast-group-${head().id}`}
      layout="position"
      class={styles.toastGroup}
      style={{
        opacity: combinedOpacity(),
        transform:
          scheme() === "reduced"
            ? "none"
            : `translateX(${((1 - props.stackSpatial()) * 24).toFixed(2)}px) scale(${(0.96 + props.stackSpatial() * 0.04).toFixed(4)})`,
      }}
    >
      <column ref={setStage} class={styles.deckStage}>
        <Show when={deckVisible() && count() >= 3}>
          <box
            ariaHidden
            layout="size"
            testId={`toast-deck-layer-2-${head().id}`}
            class={styles.deckCardBack}
          />
        </Show>
        <Show when={deckVisible()}>
          <box
            ariaHidden
            layout="size"
            testId={`toast-deck-layer-1-${head().id}`}
            class={styles.deckCardMiddle}
          />
        </Show>
        <column
          ref={(node) => {
            setShell(node);
            blurRef(node);
          }}
          testId={`toast-shell-${head().id}`}
          layout="both"
          class={cx(styles.toastShell, criticalShell() && styles.toastShellCritical)}
        >
          <For each={[head()]} keyed={(item) => item.id}>
            {(item) => (
              <ToastCard
                toast={item}
                track={props.track}
                criticalShell={criticalShell()}
                bottom={props.bottom()}
                groupCount={count}
                groupExpanded={props.expanded}
                onToggleGroup={props.onToggleGroup}
                onDismissGroup={props.onDismissGroup}
                onActionDispatch={props.onActionDispatch}
              />
            )}
          </For>
          <M3Collapsible open={props.expanded()} bounded ref={setSlot}>
            <column class={styles.expandedRest}>
              <For each={rest()} keyed={(item) => item.id}>
                {(item) => (
                  <ToastCard
                    toast={item}
                    track={props.track}
                    criticalShell={criticalShell()}
                    bottom={props.bottom()}
                    rest
                    onActionDispatch={props.onActionDispatch}
                  />
                )}
              </For>
            </column>
          </M3Collapsible>
        </column>
      </column>
      <Show when={reserveDeckSpace()}>
        <box class={styles.deckReservation} data-depth={count() >= 3 ? "2" : "1"}>
          <Show when={deckVisible()}>
            <ToastDeckPeekHit
              headId={head().id}
              track={props.track}
              onExpand={props.onToggleGroup}
            />
          </Show>
        </box>
      </Show>
    </column>
  );
}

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
  const { publicClient, invokePublic, backdropBlurEnabled } = useShellStore();
  const [trackedNodes, setTrackedNodes] = createSignal<readonly NativeNode[]>([]);
  const [blurNodes, setBlurNodes] = createSignal<readonly NativeNode[]>([]);
  const [expandedKeys, setExpandedKeys] = createSignal<readonly string[]>([]);
  const [hovered, setHovered] = createSignal(false);
  const bottom = createMemo(() => props.placement.vertical === "bottom");

  createEffect(
    () => props.groups.filter((group) => group.items.length > 1).map((group) => group.appKey),
    (multiKeys) => {
      setExpandedKeys((prev) => {
        const next = prev.filter((key) => multiKeys.includes(key));
        return next.length === prev.length ? prev : next;
      });
    },
  );

  createEffect(
    () => props.visible() && (expandedKeys().length > 0 || hovered()),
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

  const toggleGroup = (appKey: string) => {
    setExpandedKeys((prev) =>
      prev.includes(appKey) ? prev.filter((key) => key !== appKey) : [...prev, appKey],
    );
  };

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
        class={cx(styles.toastSurfaceRoot, bottom() && styles.bottom)}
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
              <column class={styles.toastList}>
                <For each={props.groups} keyed={(group) => group.appKey}>
                  {(group) => {
                    const isExpanded = () =>
                      group().items.length > 1 && expandedKeys().includes(group().appKey);
                    return (
                      <ToastGroupAssembly
                        group={group}
                        expanded={isExpanded}
                        bottom={bottom}
                        stackSpatial={props.spatial}
                        stackOpacity={props.opacity}
                        track={track}
                        trackBlur={trackBlur}
                        onToggleGroup={() => toggleGroup(group().appKey)}
                        onDismissGroup={() => {
                          void dismissGroup(group().items);
                        }}
                        onActionDispatch={props.trackActionDispatch}
                      />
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
