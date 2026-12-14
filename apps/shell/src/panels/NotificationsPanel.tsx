import { cx, For, LayoutGroup, Show, Transition, createMemo } from "@hewel/zgui";
import { M3Button, M3Motion, M3Switch } from "@z-shell/sdk/primitives";
import {
  NotificationGroup,
  createNotificationClock,
  createNotificationExpansion,
} from "../components/NotificationGroup.tsx";
import { ShellIcon } from "../icons.tsx";
import { M3_DURATIONS } from "../motion.ts";
import { useShellStore } from "../store.ts";
import { groupNotificationsByApp } from "../topics.ts";
import styles from "./NotificationsPanel.module.css";

const primary = "var(--color-primary)";
const muted = "var(--color-on-surface-variant)";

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
  const groups = createMemo(() => groupNotificationsByApp(items()).groups);
  const expansion = createNotificationExpansion(groups);
  const now = createNotificationClock(() => items().length > 0);

  return (
    <column testId="panel-notifications" class={cx("zs-notifications-panel", styles.panel)}>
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
              <M3Motion role="fastSpatial" bounded>
                <LayoutGroup>
                  <column class={styles.notifList}>
                    <For each={groups()} keyed={(group) => group.appKey}>
                      {(group) => (
                        <NotificationGroup
                          group={group}
                          now={now}
                          expanded={() =>
                            group().items.length > 1 && expansion.keys().includes(group().appKey)
                          }
                          onToggleGroup={() => expansion.toggle(group().appKey)}
                          onDismissGroup={() => {
                            for (const item of group().items)
                              void invokePublic("notifications.dismiss", { id: item.id });
                          }}
                        />
                      )}
                    </For>
                  </column>
                </LayoutGroup>
              </M3Motion>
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
