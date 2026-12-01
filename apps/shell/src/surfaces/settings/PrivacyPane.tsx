import {
  Button,
  For,
  Show,
  TextField,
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
  type M3SegmentedOption,
} from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  DEFAULT_HISTORY_PERSISTENCE_SETTINGS,
  formatPersistenceBadge,
  type NotificationFullscreenPolicy,
  type NotificationSettings,
} from "../../topics.ts";
import styles from "./PrivacyPane.module.css";
import { SettingsSwitch, muted, primary } from "./shared.tsx";

const RETENTION_PRESETS = [25, 50, 100, 250, 500] as const;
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

function NotificationPopupSettings(props: {
  readonly output: string;
  readonly fullscreenPolicy: NotificationFullscreenPolicy;
  readonly onPatch: (patch: Partial<NotificationSettings>) => Promise<unknown>;
}): NativeChild {
  const { monitors } = useShellStore();
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [pendingFullscreen, setPendingFullscreen] = createSignal<NotificationFullscreenPolicy>();
  let fullscreenRequest = 0;
  let trigger: NativeNode | undefined;

  const connectedOutputs = createMemo(() => {
    const names: string[] = [];
    for (const { name } of monitors()) {
      if (name && name !== ACTIVE_DISPLAY.id) names.push(name);
    }
    return names;
  });
  const disconnected = () =>
    props.output !== ACTIVE_DISPLAY.id && !connectedOutputs().includes(props.output);
  const selectedLabel = () => {
    if (props.output === ACTIVE_DISPLAY.id) return ACTIVE_DISPLAY.label;
    return disconnected() ? `${props.output} (disconnected)` : props.output;
  };
  const outputChoices = createMemo(() => {
    const choices = [
      ACTIVE_DISPLAY,
      ...connectedOutputs().map((name) => ({ id: name, label: name })),
    ];
    if (disconnected()) choices.push({ id: props.output, label: selectedLabel() });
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
    <row class={cx(styles.popupSettingsRow)}>
      <column class={cx(styles.titleCol)}>
        <text class={cx(styles.retentionLabel)}>Popup display</text>
        <Button
          testId="settings-notification-popup-display"
          ref={(node) => {
            trigger = node;
          }}
          ariaLabel={`Popup display: ${selectedLabel()}`}
          expanded={pickerOpen()}
          class={cx(styles.outputTrigger)}
          onClick={() => setPickerOpen((open) => !open)}
        >
          <row class={cx(styles.outputTriggerInner)}>
            <text class={cx(styles.outputTriggerLabel)}>{selectedLabel()}</text>
            <ShellIcon name={pickerOpen() ? "expandLess" : "expandMore"} size={15} color={muted} />
          </row>
        </Button>
        <Show when={disconnected()}>
          <text class={cx(styles.retentionHint)}>Using the active display until it reconnects</text>
        </Show>
        <M3Collapsible open={pickerOpen()} estimatedHeight={38}>
          <row class={cx(styles.outputChoices)}>
            <For each={outputChoices()} keyed={(choice) => choice.id}>
              {(choice) => (
                <M3Button
                  testId={`settings-notification-popup-display-${choice().id}`}
                  size="sm"
                  selected={choice().id === props.output}
                  variant={choice().id === props.output ? "accent-tonal" : "neutral-tonal"}
                  onClick={() => {
                    const output = choice().id;
                    if (output !== props.output) void props.onPatch({ output });
                    setPickerOpen(false);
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
      <column class={cx(styles.titleCol)}>
        <text class={cx(styles.retentionLabel)}>Popups over fullscreen</text>
        <M3SegmentedControl
          compact
          ariaLabel="Popups over fullscreen"
          options={NOTIFICATION_FULLSCREEN_OPTIONS}
          value={pendingFullscreen() ?? props.fullscreenPolicy}
          onChange={(policy) => void changeFullscreenPolicy(policy)}
        />
      </column>
    </row>
  );
}

function parseBoundedMaxEntries(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 500) return null;
  return parsed;
}

function RetentionRow(props: {
  readonly domain: "clipboard" | "notifications";
  readonly inputLabel: string;
  readonly hint: string;
  readonly currentMax: number;
  readonly onCommit: (maxEntries: number) => void;
}): NativeChild {
  const [draft, setDraft] = createSignal("");
  createEffect(
    () => props.currentMax,
    (max) => {
      setDraft(String(max));
    },
  );

  function commitDraft(): void {
    const parsed = parseBoundedMaxEntries(draft());
    if (parsed === null) {
      setDraft(String(props.currentMax));
      return;
    }
    if (parsed !== props.currentMax) {
      props.onCommit(parsed);
    }
  }

  return (
    <row class={cx(styles.retentionRow)}>
      <column class={cx(styles.retentionTextCol)}>
        <text class={cx(styles.retentionLabel)}>Max retained entries</text>
        <text class={cx(styles.retentionHint)}>{props.hint}</text>
      </column>
      <row class={cx(styles.presetsGroup)}>
        <For each={RETENTION_PRESETS} keyed={(v) => v}>
          {(preset) => {
            const active = () => props.currentMax === preset();
            return (
              <Button
                testId={`settings-privacy-${props.domain}-max-${preset()}`}
                selected={active()}
                data-active={active() ? "true" : null}
                onClick={() => props.onCommit(preset())}
                class={cx(styles.presetButton)}
              >
                <text data-tabular="true" class={cx(styles.tabularText)}>
                  {preset()}
                </text>
              </Button>
            );
          }}
        </For>
        <box>
          <TextField
            testId={`settings-privacy-${props.domain}-max-input`}
            ariaLabel={props.inputLabel}
            value={draft()}
            onInput={(ev) => setDraft(ev.value)}
            onBlur={commitDraft}
            onKeyDown={(ev) => {
              if (ev.key === "Enter") commitDraft();
            }}
            class={cx(styles.maxInput)}
          />
        </box>
      </row>
    </row>
  );
}

export function PrivacyPane(): NativeChild {
  const { settings, clipboard, notifications, invokePublic, invokeHost } = useShellStore();

  const clipSettings = () => settings.data()?.clipboard ?? DEFAULT_HISTORY_PERSISTENCE_SETTINGS;
  const notifSettings = () =>
    settings.data()?.notifications ?? DEFAULT_HISTORY_PERSISTENCE_SETTINGS;

  const clipBadge = () =>
    formatPersistenceBadge(
      clipboard.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · $XDG_STATE_HOME/z-shell/clipboard/history.enc",
    );
  const notifBadge = () =>
    formatPersistenceBadge(
      notifications.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · Restored as read-only archived notifications",
    );

  const dnd = () => notifications.data()?.dnd ?? false;
  const notifCount = () =>
    notifications.data()?.history_count ?? notifications.data()?.history.length ?? 0;

  function patchClipboard(patch: { persist_history?: boolean; max_entries?: number }): void {
    void invokeHost("settings.patch", { clipboard: patch });
  }

  function patchNotifications(patch: Partial<NotificationSettings>): Promise<unknown> {
    return invokeHost("settings.patch", { notifications: patch });
  }

  return (
    <column testId="settings-privacy-pane" class={cx(styles.pane)}>
      <column testId="settings-privacy-clipboard-card" class={cx(styles.card)}>
        <row class={cx(styles.headerRow)}>
          <column class={cx(styles.titleCol)}>
            <row class={cx(styles.titleRow)}>
              <ShellIcon name="copy" size={15} color={primary} />
              <text class={cx(styles.sectionTitle)}>Clipboard history</text>
              <row
                testId="settings-privacy-clipboard-status"
                class={cx(styles.statusBadge)}
                data-encrypted={clipBadge().encrypted ? "true" : null}
              >
                <box
                  ariaHidden
                  class={cx(styles.statusDot)}
                  data-encrypted={clipBadge().encrypted ? "true" : null}
                />
                <text>{clipBadge().label}</text>
              </row>
            </row>
            <text class={cx(styles.cardSubtitle)}>{clipBadge().detail}</text>
          </column>
          <text
            testId="settings-privacy-clipboard-count"
            data-tabular="true"
            class={cx(styles.countBadge)}
          >
            {`${clipboard.data()?.entry_count ?? 0} / ${clipSettings().max_entries} kept`}
          </text>
        </row>

        <SettingsSwitch
          compact
          testId="settings-privacy-clipboard-persist"
          label="Encrypted disk history"
          detail="Persist across restarts via Secret Service · Turning off deletes history.enc"
          checked={clipSettings().persist_history}
          onToggle={() => patchClipboard({ persist_history: !clipSettings().persist_history })}
        />

        <RetentionRow
          domain="clipboard"
          inputLabel="Clipboard max entries"
          hint="1–500 entries · Pinned items survive unpinned eviction"
          currentMax={clipSettings().max_entries}
          onCommit={(max_entries) => patchClipboard({ max_entries })}
        />

        <box ariaHidden class={cx(styles.divider)} />

        <row class={cx(styles.actionsRow)}>
          <text class={cx(styles.actionsNote)}>
            Hidden on public bus while session lock is active
          </text>
          <row class={cx(styles.actionButtons)}>
            <M3Button
              testId="settings-privacy-clipboard-clear-unpinned"
              variant="neutral-tonal"
              size="sm"
              onClick={() => void invokePublic("clipboard.clear", { include_pinned: false })}
            >
              <text>Clear unpinned</text>
            </M3Button>
            <M3Button
              testId="settings-privacy-clipboard-clear-all"
              variant="destructive"
              size="sm"
              onClick={() => void invokePublic("clipboard.clear", { include_pinned: true })}
            >
              <text>Clear all</text>
            </M3Button>
          </row>
        </row>
      </column>

      <column testId="settings-privacy-notifications-card" class={cx(styles.card)}>
        <row class={cx(styles.headerRow)}>
          <column class={cx(styles.titleCol)}>
            <row class={cx(styles.titleRow)}>
              <ShellIcon name="bell" size={15} color={primary} />
              <text class={cx(styles.sectionTitle)}>Notifications</text>
              <row
                testId="settings-privacy-notifications-status"
                class={cx(styles.statusBadge)}
                data-encrypted={notifBadge().encrypted ? "true" : null}
              >
                <box
                  ariaHidden
                  class={cx(styles.statusDot)}
                  data-encrypted={notifBadge().encrypted ? "true" : null}
                />
                <text>{notifBadge().label}</text>
              </row>
            </row>
            <text class={cx(styles.cardSubtitle)}>{notifBadge().detail}</text>
          </column>
          <text
            testId="settings-privacy-notifications-count"
            data-tabular="true"
            class={cx(styles.countBadge)}
          >
            {`${notifCount()} / ${notifSettings().max_entries} kept`}
          </text>
        </row>

        <row class={cx(styles.switchRow)}>
          <SettingsSwitch
            compact
            testId="settings-privacy-notifications-persist"
            label="Encrypted disk history"
            detail="Persist non-transient history"
            checked={notifSettings().persist_history}
            onToggle={() =>
              void patchNotifications({ persist_history: !notifSettings().persist_history })
            }
          />
          <SettingsSwitch
            compact
            testId="settings-privacy-dnd"
            label="Do Not Disturb"
            detail="Silence popups · state.toml"
            checked={dnd()}
            onToggle={() => void invokePublic("notifications.set-dnd", { dnd: !dnd() })}
          />
        </row>

        <NotificationPopupSettings
          output={settings.data()?.notifications?.output ?? ACTIVE_DISPLAY.id}
          fullscreenPolicy={settings.data()?.notifications?.show_over_fullscreen ?? "none"}
          onPatch={patchNotifications}
        />

        <RetentionRow
          domain="notifications"
          inputLabel="Notification max entries"
          hint="1–500 entries · Oldest closed notifications evict first"
          currentMax={notifSettings().max_entries}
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
