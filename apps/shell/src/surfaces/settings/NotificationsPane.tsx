import {
  Button,
  For,
  Show,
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
import styles from "./HistorySettings.module.css";
import { SettingsSwitch, muted } from "./shared.tsx";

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
const POSITION_CHOICES = [
  { id: "clock", label: "Follow the clock" },
  { id: "top-left", label: "Top left" },
  { id: "top-center", label: "Top center" },
  { id: "top-right", label: "Top right" },
  { id: "bottom-left", label: "Bottom left" },
  { id: "bottom-center", label: "Bottom center" },
  { id: "bottom-right", label: "Bottom right" },
] as const satisfies readonly { id: NotificationPosition; label: string }[];

function PopupPicker<Value extends string>(props: {
  readonly testId: string;
  readonly label: string;
  readonly hint: string | undefined;
  readonly value: Value;
  readonly choices: readonly { readonly id: Value; readonly label: string }[];
  readonly estimatedHeight: number;
  readonly onSelect: (value: Value) => void;
}): NativeChild {
  const [open, setOpen] = createSignal(false);
  const scheme = useMotionScheme();
  const chevronProgress = createM3Spring(() => (open() ? 1 : 0), "fastSpatial", { scheme });
  let trigger: NativeNode | undefined;
  const selectedLabel = createMemo(
    () => props.choices.find((choice) => choice.id === props.value)?.label,
  );

  return (
    <column class={cx(styles.titleCol)}>
      <text class={cx(styles.fieldLabel)}>{props.label}</text>
      <Button
        testId={props.testId}
        ref={(node) => {
          trigger = node;
        }}
        ariaLabel={`${props.label}: ${selectedLabel()}`}
        expanded={open()}
        class={cx(styles.pickerTrigger)}
        onClick={() => setOpen((isOpen) => !isOpen)}
      >
        <row class={cx(styles.pickerTriggerInner)}>
          <text class={cx(styles.pickerTriggerLabel)}>{selectedLabel()}</text>
          <box
            style={{
              transform: `rotate(${Math.max(0, Math.min(180, chevronProgress() * 180)).toFixed(2)}deg)`,
            }}
          >
            <ShellIcon name="expandMore" size={15} color={muted} />
          </box>
        </row>
      </Button>
      <Show when={props.hint}>{(hint) => <text class={cx(styles.fieldHint)}>{hint()}</text>}</Show>
      <M3Collapsible open={open()} estimatedHeight={props.estimatedHeight}>
        <row class={cx(styles.pickerChoices)}>
          <For each={props.choices} keyed={(choice) => choice.id}>
            {(choice) => (
              <M3Button
                testId={`${props.testId}-${choice().id}`}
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
  readonly onPatch: (patch: Partial<NotificationSettings>) => Promise<unknown>;
}): NativeChild {
  const { monitors } = useShellStore();
  const [pendingFullscreen, setPendingFullscreen] = createSignal<NotificationFullscreenPolicy>();
  let fullscreenRequest = 0;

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

  return (
    <>
      <row class={cx(styles.popupSettingsRow)}>
        <PopupPicker
          testId="settings-notification-popup-display"
          label="Popup display"
          hint={disconnected() ? "Using the active display until it reconnects" : undefined}
          value={props.output}
          choices={outputChoices()}
          estimatedHeight={38}
          onSelect={(output) => void props.onPatch({ output })}
        />
        <column class={cx(styles.titleCol)}>
          <text class={cx(styles.fieldLabel)}>Popups over fullscreen</text>
          <M3SegmentedControl
            compact
            ariaLabel="Popups over fullscreen"
            options={NOTIFICATION_FULLSCREEN_OPTIONS}
            value={pendingFullscreen() ?? props.fullscreenPolicy}
            onChange={(policy) => void changeFullscreenPolicy(policy)}
          />
        </column>
      </row>
      <row class={cx(styles.popupSettingsRow)}>
        <PopupPicker
          testId="settings-notification-popup-position"
          label="Popup position"
          hint="Applies to all displays"
          value={props.position}
          choices={POSITION_CHOICES}
          estimatedHeight={66}
          onSelect={(position) => void props.onPatch({ position })}
        />
      </row>
    </>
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
    <column testId="settings-notifications-pane" class={cx(styles.pane)}>
      <column class={cx(styles.card)}>
        <text role="heading" class={cx(styles.sectionTitle)}>
          Popups
        </text>
        <NotificationPopupSettings
          output={notificationSettings()?.output ?? ACTIVE_DISPLAY.id}
          position={notificationSettings()?.position ?? "clock"}
          fullscreenPolicy={notificationSettings()?.show_over_fullscreen ?? "none"}
          onPatch={patchNotifications}
        />
        <SettingsSwitch
          compact
          testId="settings-privacy-dnd"
          label="Do Not Disturb"
          detail="Silence popups · state.toml"
          checked={dnd()}
          onToggle={() => void invokePublic("notifications.set-dnd", { dnd: !dnd() })}
        />
      </column>

      <column testId="settings-privacy-notifications-card" class={cx(styles.card)}>
        <HistoryHeader
          domain="notifications"
          badge={badge()}
          count={notifCount()}
          max={historySettings().max_entries}
        />
        <SettingsSwitch
          compact
          testId="settings-privacy-notifications-persist"
          label="Encrypted disk history"
          detail="Persist non-transient history"
          checked={historySettings().persist_history}
          onToggle={() =>
            void patchNotifications({ persist_history: !historySettings().persist_history })
          }
        />

        <RetentionRow
          domain="notifications"
          inputLabel="Notification max entries"
          hint="1–500 entries · Oldest closed notifications evict first"
          currentMax={historySettings().max_entries}
          onCommit={(max_entries) => void patchNotifications({ max_entries })}
        />

        <box ariaHidden class={cx(styles.divider)} />

        <row class={cx(styles.actionsRow)}>
          <text class={cx(styles.actionsNote)}>
            Redacted on public bus while session lock is active
          </text>
          <row class={cx(styles.actionButtons)}>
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
