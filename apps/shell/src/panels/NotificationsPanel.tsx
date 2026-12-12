import { For, Image, Show, Transition, createMemo, cx, type Accessor } from "@hewel/zgui";
import {
  M3Button,
  M3CardAction,
  M3IconButton,
  M3InteractiveCard,
  M3Switch,
} from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { invokeNotificationAction } from "../activation.ts";
import { ShellIcon } from "../icons.tsx";
import { M3_DURATIONS } from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  formatNotificationBody,
  resolveNotificationMediaLayout,
  splitNotificationActions,
  type NotificationItem,
} from "../topics.ts";
import styles from "./NotificationsPanel.module.css";

const primary = "var(--color-primary)";
const onPrimaryContainer = "var(--color-on-primary-container)";
const muted = "var(--color-on-surface-variant)";

function NotificationRow(props: { item: Accessor<NotificationItem> }) {
  const { mediaClient, invokePublic, notificationMediaCache } = useShellStore();
  const mediaLayout = createMemo(() => resolveNotificationMediaLayout(props.item()));
  const mediaOptions = {
    fetchCommand: "notifications.fetch-blob",
    cache: notificationMediaCache,
  };
  const leading = useDaemonMedia(mediaClient, () => mediaLayout().leadingMedia, mediaOptions);
  const badge = useDaemonMedia(mediaClient, () => mediaLayout().appBadge, mediaOptions);
  const preview = useDaemonMedia(mediaClient, () => mediaLayout().previewBanner, mediaOptions);
  const actions = createMemo(() => splitNotificationActions(props.item().actions));
  const formattedBody = createMemo(() => formatNotificationBody(props.item().body));

  const bodyContent = () => (
    <row class={styles.notifBodyMain}>
      <box testId={`cal-notif-leading-${props.item().id}`} class={styles.notifLeadingWrap}>
        <Show
          when={leading.src()}
          fallback={
            <box
              testId={`cal-notif-fallback-${props.item().id}`}
              class={cx(styles.imageTile, styles.notifFallback)}
              data-kind={mediaLayout().fallbackKind}
            >
              <Show when={!mediaLayout().leadingMedia || !leading.loading()}>
                <ShellIcon
                  name={mediaLayout().fallbackKind === "image" ? "image" : "bell"}
                  size={17}
                  color={mediaLayout().fallbackKind === "image" ? onPrimaryContainer : primary}
                />
              </Show>
            </box>
          }
        >
          <box class={cx(styles.imageTile, styles.notifAvatarWrap)}>
            <Image
              testId={`cal-notif-avatar-${props.item().id}`}
              src={leading.src()}
              class={styles.notifAvatarImg}
            />
          </box>
        </Show>
        <Show when={badge.src()}>
          <box testId={`cal-notif-badge-${props.item().id}`} class={styles.notifAppBadge}>
            <Image src={badge.src()} class={styles.notifAppBadgeImg} />
          </box>
        </Show>
      </box>
      <column class={styles.notifTextCol}>
        <text class={styles.notifAppName}>{props.item().app_name}</text>
        <text class={styles.notifSummary}>{props.item().summary}</text>
        <Show when={formattedBody()}>
          {(body) => (
            <text
              testId={`cal-notif-body-${props.item().id}`}
              class={cx(styles.notifBody, "notification-body")}
            >
              {body()}
            </text>
          )}
        </Show>
      </column>
    </row>
  );

  return (
    <M3InteractiveCard
      layout="column"
      testId={`cal-notif-${props.item().id}`}
      actionTestId={`cal-notif-default-${props.item().id}`}
      ariaLabel={
        actions().defaultAction
          ? actions().defaultAction!.label.trim() ||
            `Open ${props.item().summary || props.item().app_name}`
          : null
      }
      onClick={
        actions().defaultAction
          ? () => {
              const def = actions().defaultAction;
              if (def) void invokeNotificationAction(invokePublic, props.item(), def.key);
            }
          : undefined
      }
      class={styles.notifCard}
    >
      <row class={styles.notifRow}>
        {bodyContent()}
        <M3CardAction class={styles.notifActionWrap}>
          <M3IconButton
            testId={`cal-notif-dismiss-${props.item().id}`}
            ariaLabel="Dismiss notification"
            size="sm"
            onClick={() => {
              void invokePublic("notifications.dismiss", { id: props.item().id });
            }}
          >
            <ShellIcon name="close" size={14} color={muted} />
          </M3IconButton>
        </M3CardAction>
      </row>
      <Show when={preview.src() || (mediaLayout().previewBanner !== null && preview.loading())}>
        <box
          testId={`cal-notif-preview-${props.item().id}`}
          class={styles.notifPreviewFrame}
          data-fit={mediaLayout().previewFit}
        >
          <Show when={preview.src()}>
            <Image
              src={preview.src()}
              class={styles.notifPreviewImg}
              data-fit={mediaLayout().previewFit}
            />
          </Show>
        </box>
      </Show>
      <Show when={actions().buttonActions.length > 0}>
        <row layout="position" class={styles.notifActionsRow}>
          <For each={actions().buttonActions} keyed={(action) => action.key}>
            {(action) => (
              <M3CardAction>
                <M3Button
                  testId={`cal-notif-action-${props.item().id}-${action().key}`}
                  variant="neutral-tonal"
                  size="sm"
                  onClick={() => {
                    void invokeNotificationAction(invokePublic, props.item(), action().key);
                  }}
                >
                  <text>{action().label}</text>
                </M3Button>
              </M3CardAction>
            )}
          </For>
        </row>
      </Show>
    </M3InteractiveCard>
  );
}

export function NotificationsPanel() {
  const { notifications, notificationPopupTarget, invokePublic } = useShellStore();
  const dnd = () => notifications.data()?.dnd ?? false;
  const locked = () => notifications.data()?.locked === "locked";
  const items = createMemo(() => {
    const data = notifications.data();
    if (!data || locked()) return [];
    if (!notificationPopupTarget()?.inPanel) return data.history;
    // Transient popups never enter history. Show them only while they are live on this output.
    const historyIds = new Set(data.history.map((item) => item.id));
    const transient = data.popups.filter((item) => !historyIds.has(item.id));
    return transient.length ? transient.concat(data.history) : data.history;
  });

  return (
    <column testId="panel-notifications" class={styles.panel}>
      <row class={styles.notifHeaderRow}>
        <text class={styles.notifHeading}>Notifications</text>
        <Show when={items().length > 0}>
          <text testId="cal-notif-count" data-tabular="true" class={styles.notifCount}>
            {items().length}
          </text>
          <M3Button
            testId="cal-clear-all"
            variant="text"
            size="sm"
            class={styles.clearAllBtn}
            onClick={() => void invokePublic("notifications.clear", {})}
          >
            <text>Clear all</text>
          </M3Button>
        </Show>
      </row>
      <row class={styles.dndRow}>
        <ShellIcon name="sleep" size={18} color={dnd() ? primary : muted} />
        <text class={styles.dndLabel}>Do Not Disturb</text>
        <M3Switch
          testId="cal-dnd-toggle"
          ariaLabel="Do Not Disturb"
          checked={dnd()}
          onToggle={() => void invokePublic("notifications.set-dnd", { dnd: !dnd() })}
        />
      </row>
      <Transition
        class={styles.notifContent}
        value={locked() ? "locked" : items().length > 0 ? "history" : "empty"}
        layout={false}
        mode={locked() ? "instant" : "fade-through"}
        duration={M3_DURATIONS.short4}
      >
        {(view) =>
          view === "history" ? (
            <scroll
              testId="cal-notif-scroll"
              role="scrollView"
              ariaLabel="Notifications list"
              class={styles.notifScroll}
            >
              <column class={styles.notifList}>
                <For each={items()} keyed={(item) => item.id}>
                  {(item) => <NotificationRow item={item} />}
                </For>
              </column>
            </scroll>
          ) : (
            <column testId="cal-notif-empty" class={styles.notifEmpty}>
              <ShellIcon name={view === "locked" ? "lock" : "bell"} size={28} color={muted} />
              <text class={styles.notifEmptyTitle}>
                {view === "locked" ? "Notifications hidden" : "No notifications"}
              </text>
              {view === "locked" && (
                <text class={styles.notifEmptySubtitle}>Unlock session to view history</text>
              )}
            </column>
          )
        }
      </Transition>
    </column>
  );
}
