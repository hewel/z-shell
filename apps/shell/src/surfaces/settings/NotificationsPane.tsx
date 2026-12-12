import {
  Button,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  flush,
  focus,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import {
  M3Button,
  M3Collapsible,
  M3SegmentedControl,
  M3Switch,
  type M3SegmentedOption,
} from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { createM3Spring, useMotionScheme } from "../../motion.ts";
import { useShellStore } from "../../store.ts";
import {
  DEFAULT_HISTORY_PERSISTENCE_SETTINGS,
  formatPersistenceBadge,
  type NotificationFullscreenPolicy,
  type NotificationPosition,
  type NotificationSettings,
} from "../../topics.ts";
import { HistoryHeader, RetentionRow } from "./HistoryControls.tsx";
import historyStyles from "./HistorySettings.module.css";
import styles from "./NotificationsPane.module.css";
import { muted } from "./shared.tsx";

const NOTIFICATION_FULLSCREEN_OPTIONS: readonly M3SegmentedOption<NotificationFullscreenPolicy>[] =
  [
    { id: "none", label: "Never", testId: "settings-notification-popup-fullscreen-none" },
    {
      id: "critical",
      label: "Critical only",
      testId: "settings-notification-popup-fullscreen-critical",
    },
    { id: "all", label: "All", testId: "settings-notification-popup-fullscreen-all" },
  ];

const ACTIVE_DISPLAY = { id: "active", label: "Active display" };

type ScreenAnchorPosition = Exclude<NotificationPosition, "clock">;

const ANCHOR_ROWS: readonly (readonly {
  readonly id: ScreenAnchorPosition;
  readonly label: string;
}[])[] = [
  [
    { id: "top-left", label: "Top-left" },
    { id: "top-center", label: "Top-center" },
    { id: "top-right", label: "Top-right" },
  ],
  [
    { id: "bottom-left", label: "Bottom-left" },
    { id: "bottom-center", label: "Bottom-center" },
    { id: "bottom-right", label: "Bottom-right" },
  ],
];

function PopupDisplayPicker(props: {
  readonly value: string;
  readonly disconnected: boolean;
  readonly choices: readonly { readonly id: string; readonly label: string }[];
  readonly onSelect: (output: string) => void;
}): NativeChild {
  const [open, setOpen] = createSignal(false);
  const scheme = useMotionScheme();
  const chevronProgress = createM3Spring(() => (open() ? 1 : 0), "fastSpatial", { scheme });
  let trigger: NativeNode | undefined;

  const selectedLabel = createMemo(
    () => props.choices.find((choice) => choice.id === props.value)?.label ?? props.value,
  );

  return (
    <column class={cx(styles.fieldCol)}>
      <text class={cx(historyStyles.fieldLabel)}>Popup display</text>
      <Button
        testId="settings-notification-popup-display"
        ref={(node) => {
          trigger = node;
        }}
        ariaLabel={`Popup display: ${selectedLabel()}`}
        expanded={open()}
        class={cx(styles.displayTrigger)}
        onClick={() => setOpen((isOpen) => !isOpen)}
      >
        <row class={cx(styles.displayTriggerInner)}>
          <row class={cx(styles.displayTriggerLead)}>
            <ShellIcon name="desktop" size={14} color={muted} />
            <text class={cx(styles.displayTriggerLabel)}>{selectedLabel()}</text>
          </row>
          <box
            ariaHidden
            class={cx(styles.displayTriggerChevron)}
            style={{
              transform: `rotate(${Math.max(0, Math.min(180, chevronProgress() * 180)).toFixed(2)}deg)`,
            }}
          >
            <ShellIcon name="expandMore" size={16} color={muted} />
          </box>
        </row>
      </Button>
      <Show when={props.disconnected}>
        <text testId="settings-notification-popup-display-warning" class={cx(styles.warningHint)}>
          Using the active display until it reconnects
        </text>
      </Show>
      <M3Collapsible open={open()} gap={6}>
        <row class={cx(styles.displayChoices)}>
          <For each={props.choices} keyed={(choice) => choice.id}>
            {(choice) => (
              <M3Button
                testId={`settings-notification-popup-display-${choice().id}`}
                size="sm"
                selected={choice().id === props.value}
                variant={choice().id === props.value ? "accent-tonal" : "neutral-tonal"}
                onClick={() => {
                  if (choice().id !== props.value) props.onSelect(choice().id);
                  setOpen(false);
                  if (trigger) focus(trigger);
                }}
              >
                <text>{choice().label}</text>
              </M3Button>
            )}
          </For>
        </row>
      </M3Collapsible>
    </column>
  );
}

function NotificationPopupSettings(props: {
  readonly output: string;
  readonly position: NotificationPosition;
  readonly fullscreenPolicy: NotificationFullscreenPolicy;
  readonly dnd: boolean;
  readonly onPatch: (patch: Partial<NotificationSettings>) => Promise<unknown>;
  readonly onToggleDnd: () => void;
}): NativeChild {
  const { monitors } = useShellStore();
  const [pendingFullscreen, setPendingFullscreen] = createSignal<NotificationFullscreenPolicy>();
  const [lastCorner, setLastCorner] = createSignal<ScreenAnchorPosition>("top-right");
  let fullscreenRequest = 0;

  createEffect(
    () => props.position,
    (pos) => {
      if (pos !== "clock") setLastCorner(pos);
    },
  );

  const connectedOutputs = createMemo(() => {
    const names: string[] = [];
    for (const { name } of monitors()) {
      if (name && name !== ACTIVE_DISPLAY.id) names.push(name);
    }
    return names;
  });
  const disconnected = () =>
    props.output !== ACTIVE_DISPLAY.id && !connectedOutputs().includes(props.output);
  const outputChoices = createMemo(() => {
    const choices = [
      ACTIVE_DISPLAY,
      ...connectedOutputs().map((name) => ({ id: name, label: name })),
    ];
    if (disconnected()) choices.push({ id: props.output, label: `${props.output} (disconnected)` });
    return choices;
  });

  async function changeFullscreenPolicy(policy: NotificationFullscreenPolicy): Promise<void> {
    // The radio primitive can select on both focus and click before a settings update arrives.
    if (policy === (pendingFullscreen() ?? props.fullscreenPolicy)) return;
    const request = ++fullscreenRequest;
    flush(() => setPendingFullscreen(policy));
    await props.onPatch({ show_over_fullscreen: policy });
    if (request === fullscreenRequest) setPendingFullscreen(undefined);
  }

  const followingClock = () => props.position === "clock";

  function toggleFollowClock(): void {
    const next: NotificationPosition = followingClock() ? lastCorner() : "clock";
    void props.onPatch({ position: next });
  }

  function selectAnchor(anchor: ScreenAnchorPosition): void {
    setLastCorner(anchor);
    if (props.position !== anchor) {
      void props.onPatch({ position: anchor });
    }
  }

  return (
    <column class={cx(styles.popupCardBody)}>
      <row class={cx(styles.topRow)}>
        <PopupDisplayPicker
          value={props.output}
          disconnected={disconnected()}
          choices={outputChoices()}
          onSelect={(output) => void props.onPatch({ output })}
        />
        <column class={cx(styles.fullscreenCol)}>
          <text class={cx(historyStyles.fieldLabel)}>Popups over fullscreen</text>
          <M3SegmentedControl
            compact
            ariaLabel="Popups over fullscreen"
            options={NOTIFICATION_FULLSCREEN_OPTIONS}
            value={pendingFullscreen() ?? props.fullscreenPolicy}
            onChange={(policy) => void changeFullscreenPolicy(policy)}
          />
        </column>
      </row>

      <box ariaHidden layout="position" class={cx(historyStyles.divider)} />

      <row layout="position" class={cx(styles.placementRow)}>
        <column class={cx(styles.positionSection)}>
          <row class={cx(styles.positionHeader)}>
            <text class={cx(historyStyles.fieldLabel)}>Popup position</text>
            <Button
              testId="settings-notification-popup-position-clock"
              ariaLabel="Follow clock"
              checked={followingClock()}
              selected={followingClock()}
              data-active={followingClock() ? "true" : null}
              class={cx(styles.followClockButton)}
              onClick={toggleFollowClock}
            >
              <row class={cx(styles.anchorButtonInner)}>
                <text class={cx(styles.followClockLabel)}>Follow clock</text>
              </row>
            </Button>
          </row>

          <column
            testId="settings-notification-position-grid"
            role="group"
            ariaLabel="Popup screen position"
            class={cx(styles.anchorGrid)}
          >
            <For each={ANCHOR_ROWS} keyed={(row) => row[0]!.id}>
              {(row) => (
                <row class={cx(styles.anchorGridRow)}>
                  <For each={row()} keyed={(cell) => cell.id}>
                    {(cell) => {
                      const active = () => props.position === cell().id;
                      return (
                        <Button
                          testId={`settings-notification-popup-position-${cell().id}`}
                          ariaLabel={`Position popups ${cell().label.toLowerCase()}`}
                          checked={active()}
                          selected={active()}
                          data-active={active() ? "true" : null}
                          class={cx(styles.anchorCell)}
                          onClick={() => selectAnchor(cell().id)}
                        >
                          <row class={cx(styles.anchorButtonInner)}>
                            <text class={cx(styles.anchorCellLabel)}>{cell().label}</text>
                          </row>
                        </Button>
                      );
                    }}
                  </For>
                </row>
              )}
            </For>
          </column>
        </column>

        <box ariaHidden class={cx(styles.verticalDivider)} />

        <column class={cx(styles.dndSection)}>
          <row class={cx(styles.dndHeaderRow)}>
            <text class={cx(historyStyles.fieldLabel)}>Do Not Disturb</text>
            <M3Switch
              testId="settings-privacy-dnd"
              ariaLabel="Do Not Disturb"
              checked={props.dnd}
              onToggle={props.onToggleDnd}
            />
          </row>
          <text class={cx(styles.dndDescription)}>
            Silences toast popups while keeping unread alerts in Calendar Center.
          </text>
        </column>
      </row>
    </column>
  );
}

export function NotificationsPane(): NativeChild {
  const { settings, notifications, invokePublic, invokeHost } = useShellStore();

  const notificationSettings = () => settings.data()?.notifications;
  const historySettings = () => notificationSettings() ?? DEFAULT_HISTORY_PERSISTENCE_SETTINGS;
  const badge = () =>
    formatPersistenceBadge(
      notifications.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · Restored as read-only archived notifications",
    );

  const dnd = () => notifications.data()?.dnd ?? false;
  const notifCount = () =>
    notifications.data()?.history_count ?? notifications.data()?.history.length ?? 0;

  function patchNotifications(patch: Partial<NotificationSettings>): Promise<unknown> {
    return invokeHost("settings.patch", { notifications: patch });
  }

  return (
    <column testId="settings-notifications-pane" class={cx(historyStyles.pane)}>
      <column layout="size" class={cx(historyStyles.card)}>
        <NotificationPopupSettings
          output={notificationSettings()?.output ?? ACTIVE_DISPLAY.id}
          position={notificationSettings()?.position ?? "clock"}
          fullscreenPolicy={notificationSettings()?.show_over_fullscreen ?? "none"}
          dnd={dnd()}
          onPatch={patchNotifications}
          onToggleDnd={() => void invokePublic("notifications.set-dnd", { dnd: !dnd() })}
        />
      </column>

      <column
        testId="settings-privacy-notifications-card"
        layout="position"
        class={cx(historyStyles.card)}
      >
        <HistoryHeader
          domain="notifications"
          title="Notification history"
          badge={badge()}
          count={notifCount()}
          max={historySettings().max_entries}
        />

        <row class={cx(historyStyles.switchRow)}>
          <column class={cx(historyStyles.switchTextCol)}>
            <text class={cx(historyStyles.fieldLabel)}>Encrypted disk history</text>
            <text class={cx(historyStyles.switchDetail)}>
              Persist across restarts via Secret Service · Turning off deletes history.enc
            </text>
          </column>
          <M3Switch
            testId="settings-privacy-notifications-persist"
            ariaLabel="Encrypted disk history"
            checked={historySettings().persist_history}
            onToggle={() =>
              void patchNotifications({ persist_history: !historySettings().persist_history })
            }
          />
        </row>

        <box ariaHidden class={cx(historyStyles.divider)} />

        <RetentionRow
          domain="notifications"
          inputLabel="Notification max entries"
          hint="Range 1–500"
          currentMax={historySettings().max_entries}
          onCommit={(max_entries) => void patchNotifications({ max_entries })}
        />

        <box ariaHidden class={cx(historyStyles.divider)} />

        <row class={cx(historyStyles.actionsRow)}>
          <text class={cx(historyStyles.actionsNote)}>
            Alert contents are redacted automatically while the session is locked.
          </text>
          <row class={cx(historyStyles.actionButtons)}>
            <M3Button
              testId="settings-privacy-notifications-clear"
              variant="destructive"
              size="sm"
              onClick={() => void invokePublic("notifications.clear", {})}
            >
              <text>Clear history</text>
            </M3Button>
          </row>
        </row>
      </column>
    </column>
  );
}
