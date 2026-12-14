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
  focus,
  type Accessor,
  type NativeNode,
} from "@hewel/zgui";
import { M3Button, M3CardAction, M3Collapsible, M3InteractiveCard } from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { invokeNotificationAction } from "../activation.ts";
import { ShellIcon } from "../icons.tsx";
import { createM3Spring, useMotionScheme } from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  formatNotificationBody,
  formatNotificationRelativeTime,
  resolveNotificationMediaLayout,
  splitNotificationActions,
  type NotificationItem,
  type NotificationPopupGroup,
} from "../topics.ts";
import styles from "./NotificationGroup.module.css";

type TrackNode = (node: NativeNode) => () => void;
interface GroupProps {
  group: Accessor<NotificationPopupGroup>;
  now: Accessor<number>;
  expanded: Accessor<boolean>;
  onToggleGroup: () => void;
  onDismissGroup: () => void;
  toast?: {
    bottom: Accessor<boolean>;
    track: TrackNode;
    trackBlur: TrackNode;
    onActionDispatch: (pending: Promise<void>) => void;
  };
}

export function createNotificationClock(visible: Accessor<boolean>) {
  const [now, setNow] = createSignal(Date.now());
  const delay = createDelay();
  const tick = () => {
    setNow(Date.now());
    delay.schedule(30_000, tick);
  };
  createEffect(visible, (active) => {
    if (active) tick();
    return () => delay.cancel();
  });
  return now;
}

export function createNotificationExpansion(groups: Accessor<readonly NotificationPopupGroup[]>) {
  const [keys, setKeys] = createSignal<readonly string[]>([]);
  createEffect(groups, (current) => {
    setKeys((prev) => {
      if (!prev.length) return prev;
      const next = prev.filter((key) =>
        current.some((group) => group.appKey === key && group.items.length > 1),
      );
      return prev.length === next.length ? prev : next;
    });
  });
  return {
    keys,
    toggle(key: string) {
      setKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
    },
  };
}

function useTrackedRef(
  surface: Accessor<GroupProps["toast"]>,
  interactive: Accessor<boolean>,
  blur = true,
) {
  const [node, setNode] = createSignal<NativeNode>();
  // Transition retains outgoing content for paint, but it must stop intercepting clicks.
  createEffect(
    () => (interactive() ? node() : undefined),
    (target) => target && surface()?.track(target),
  );
  if (blur) createEffect(node, (target) => target && surface()?.trackBlur(target));
  return setNode;
}

const muted = "var(--color-on-surface-variant)";

function NotificationCard(props: {
  parent: GroupProps;
  item: Accessor<NotificationItem>;
  head?: boolean;
}) {
  const { mediaClient, invokePublic, notificationMediaCache } = useShellStore();
  const item = () => props.item();
  const toast = () => props.parent.toast;
  const id = (part: string) => `${toast() ? "toast" : "cal-notif"}-${part}-${item().id}`;
  const stacked = () =>
    props.head && props.parent.group().items.length > 1 && !props.parent.expanded();
  const critical = () => item().urgency === 2;
  const media = createMemo(() => resolveNotificationMediaLayout(item()));
  const options = { fetchCommand: "notifications.fetch-blob", cache: notificationMediaCache };
  const leading = useDaemonMedia(mediaClient, () => media().leadingMedia, options);
  const badge = useDaemonMedia(mediaClient, () => media().appBadge, options);
  const preview = useDaemonMedia(mediaClient, () => media().previewBanner, options);
  const actions = createMemo(() => splitNotificationActions(item().actions));
  const body = createMemo(() => formatNotificationBody(item().body));
  const expandable = () => body().length > 96 || body().includes("\n");
  const [bodyOpen, setBodyOpen] = createSignal(false);
  const full = () => !stacked() && bodyOpen() && expandable();
  const time = createMemo(() =>
    formatNotificationRelativeTime(item().created_at_ms, props.parent.now()),
  );
  const fallbackTone = () =>
    media().fallbackKind === "image" ? "image" : critical() ? "critical" : "default";
  const ref = useTrackedRef(toast, () => props.head || props.parent.expanded());
  const dispatch = (key: string) => {
    const pending = invokeNotificationAction(invokePublic, item(), key);
    toast()?.onActionDispatch(pending);
  };
  const expandLabel = () => `Expand notifications from ${props.parent.group().appName}`;
  return (
    <column
      ref={ref}
      testId={id("shell")}
      data-critical={critical() ? "true" : "false"}
      data-toast={toast() ? "true" : "false"}
      layout="size"
      class={cx(
        toast() ? styles.toastShell : styles.panelShell,
        critical() && styles.criticalShell,
      )}
    >
      <M3InteractiveCard
        layout="column"
        bounded
        motionLayout="size"
        layoutId={id("card")}
        testId={toast() ? id("card") : `cal-notif-${item().id}`}
        actionTestId={actions().defaultAction ? id("default") : id("expand")}
        ariaLabel={
          stacked()
            ? expandLabel()
            : actions().defaultAction?.label.trim() || `Open ${item().summary || item().app_name}`
        }
        onClick={
          stacked()
            ? props.parent.onToggleGroup
            : actions().defaultAction
              ? () => dispatch("default")
              : undefined
        }
        class={cx("zs-notification-card", styles.card, !toast() && styles.panelCard)}
      >
        <row class={styles.topRow}>
          <box class={styles.iconWrapper} testId={id("leading")}>
            <Show
              when={leading.src()}
              fallback={
                <box
                  testId={id("fallback")}
                  data-kind={media().fallbackKind}
                  data-tone={fallbackTone()}
                  class={styles.iconFallback}
                >
                  <ShellIcon
                    name={
                      media().fallbackKind === "image" ? "image" : critical() ? "warning" : "bell"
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
              <box testId={id("icon")} class={styles.iconBox}>
                <Image testId={id("avatar")} src={leading.src()} class={styles.leadingImage} />
              </box>
            </Show>
            <Show when={badge.src()}>
              <box testId={id("badge")} class={styles.badgeBox}>
                <Image src={badge.src()} class={styles.badgeImage} />
              </box>
            </Show>
            <Show when={stacked()}>
              <text
                testId={id("group-count")}
                data-tabular="true"
                class={cx(styles.count, styles.cornerCount)}
              >
                {props.parent.group().items.length}
              </text>
            </Show>
          </box>
          <column class={styles.textColumn}>
            <row class={styles.appMetaRow}>
              <text class={styles.appName} data-critical={critical() ? "true" : "false"}>
                {item().app_name || "Notifications"}
              </text>
              <Show when={critical()}>
                <text testId={id("critical-tag")} class={styles.criticalTag}>
                  · Critical
                </text>
              </Show>
              <Show when={time()}>
                <text testId={id("time")} data-tabular="true" class={styles.time}>
                  {time()}
                </text>
              </Show>
              <Show when={stacked() || expandable()}>
                <M3CardAction class={styles.cardActionShrink}>
                  <Button
                    testId={id(stacked() ? "group-toggle" : "body-toggle")}
                    ariaLabel={
                      stacked() ? expandLabel() : full() ? "Collapse message" : "Expand message"
                    }
                    expanded={full()}
                    class={styles.iconButton}
                    onClick={() =>
                      stacked() ? props.parent.onToggleGroup() : setBodyOpen((open) => !open)
                    }
                  >
                    <ShellIcon
                      name={(stacked() ? toast()?.bottom() : full()) ? "expandLess" : "expandMore"}
                      size={16}
                      color={muted}
                    />
                  </Button>
                </M3CardAction>
              </Show>
              <M3CardAction class={styles.cardActionShrink}>
                <Button
                  testId={id("dismiss")}
                  ariaLabel={
                    stacked()
                      ? `Dismiss all notifications from ${props.parent.group().appName}`
                      : "Dismiss notification"
                  }
                  class={styles.iconButton}
                  onClick={() => {
                    if (stacked()) props.parent.onDismissGroup();
                    else void invokePublic("notifications.dismiss", { id: item().id });
                  }}
                >
                  <ShellIcon name="close" size={14} color={muted} />
                </Button>
              </M3CardAction>
            </row>
            <text class={cx("zs-notification-title", styles.summary)}>{item().summary}</text>
            <Show when={body()}>
              <column layout="size" class={cx(styles.bodyClip, !full() && styles.clamped)}>
                <text
                  testId={id("body")}
                  class={cx("zs-notification-body", styles.bodyText, "notification-body")}
                >
                  {body()}
                </text>
              </column>
            </Show>
          </column>
        </row>
        <Show when={preview.src() || (!toast() && media().previewBanner && preview.loading())}>
          <box
            testId={id(toast() ? "attachment" : "preview")}
            class={styles.previewFrame}
            data-fit={media().previewFit}
          >
            <Show when={preview.src()}>
              <Image
                src={preview.src()}
                data-fit={media().previewFit}
                class={styles.previewImage}
              />
            </Show>
          </box>
        </Show>
        <Show when={actions().buttonActions.length > 0}>
          <row layout="position" class={styles.actionsRow}>
            <For each={actions().buttonActions} keyed={(action) => action.key}>
              {(action, index) => (
                <M3CardAction class={styles.actionSlot}>
                  <Button
                    testId={`${id("action")}-${action().key}`}
                    class={styles.actionButton}
                    data-tone={
                      critical()
                        ? index() === 0
                          ? "critical-primary"
                          : "critical-secondary"
                        : "default"
                    }
                    onClick={() => dispatch(action().key)}
                  >
                    <text class={styles.clipped}>{action().label}</text>
                  </Button>
                </M3CardAction>
              )}
            </For>
          </row>
        </Show>
      </M3InteractiveCard>
    </column>
  );
}

function GroupHeader(props: { parent: GroupProps }) {
  const ref = useTrackedRef(
    () => props.parent.toast,
    () => props.parent.expanded(),
  );
  const id = (part: string) =>
    `${props.parent.toast ? "toast" : "cal-notif"}-group-${part}-${props.parent.group().items[0]!.id}`;
  return (
    <row class={styles.header} ref={ref} testId={id("header")}>
      <text class={styles.headerName}>{props.parent.group().appName}</text>
      <text class={styles.count} data-tabular="true">
        {props.parent.group().items.length}
      </text>
      <M3Button
        testId={id("clear")}
        variant="text"
        size="sm"
        class={styles.clear}
        onClick={() => props.parent.onDismissGroup()}
      >
        <text>Clear</text>
      </M3Button>
      <Button
        ref={(node) => {
          if (!props.parent.toast) focus(node);
        }}
        testId={id("toggle")}
        ariaLabel={`Collapse notifications from ${props.parent.group().appName}`}
        expanded
        class={styles.iconButton}
        onClick={() => props.parent.onToggleGroup()}
      >
        <ShellIcon
          name={props.parent.toast?.bottom() ? "expandMore" : "expandLess"}
          size={16}
          color={muted}
        />
      </Button>
    </row>
  );
}

function PeekHit(props: { parent: GroupProps; testId: string }) {
  const ref = useTrackedRef(
    () => props.parent.toast,
    () => !props.parent.expanded(),
    false,
  );
  return (
    <box
      ref={ref}
      testId={props.testId}
      onClick={() => props.parent.onToggleGroup()}
      class={styles.deckPeekHit}
    />
  );
}

export function NotificationGroup(props: GroupProps) {
  const scheme = useMotionScheme();
  const prefix = () => (props.toast ? "toast" : "cal-notif");
  const head = () => props.group().items[0]!;
  const count = () => props.group().items.length;
  const bottom = () => props.toast?.bottom() ?? false;
  const stacked = () => count() > 1 && !props.expanded();
  const deck = createM3Spring(() => (stacked() ? 1 : 0), "fastSpatial", { scheme });
  const showDeck = createMemo(() => stacked() && deck.settled() && deck() === 1);
  return (
    <column
      class={cx("zs-notification-group", styles.group, bottom() && styles.bottom)}
      layout="position"
      testId={`${prefix()}-group-${head().id}`}
    >
      {/* The toggle must be fully hittable even when the tail reverses mid-transition. */}
      <column
        class={cx(styles.deckStage, bottom() && styles.bottom)}
        layout={bottom() ? "position" : false}
      >
        <Show when={props.expanded()}>
          <column class={styles.headerSlot}>
            <GroupHeader parent={props} />
          </column>
        </Show>
        <Show when={showDeck()}>
          <Show when={count() >= 3}>
            <box
              ariaHidden
              testId={`${prefix()}-deck-layer-2-${head().id}`}
              class={styles.deckCardBack}
            />
          </Show>
          <box
            ariaHidden
            testId={`${prefix()}-deck-layer-1-${head().id}`}
            class={styles.deckCardMiddle}
            data-toast={props.toast ? "true" : "false"}
          />
        </Show>
        <For each={[head()]} keyed={(item) => item.id}>
          {(item) => <NotificationCard parent={props} item={item} head />}
        </For>
      </column>
      <Show when={stacked()}>
        <box layout="size" class={styles.deckReservation} data-depth={count() >= 3 ? "2" : "1"}>
          <Show when={showDeck()}>
            <PeekHit parent={props} testId={`${prefix()}-deck-peek-${head().id}`} />
          </Show>
        </box>
      </Show>
      <M3Collapsible open={props.expanded()} bounded>
        <column class={styles.expandedRest}>
          <For each={props.group().items.slice(1)} keyed={(item) => item.id}>
            {(item) => <NotificationCard parent={props} item={item} />}
          </For>
        </column>
      </M3Collapsible>
    </column>
  );
}
