import {
  Button,
  For,
  Show,
  TextField,
  createMemo,
  createSignal,
  cx,
  type NativeChild,
} from "@hewel/zgui";
import {
  M3Button,
  M3IconButton,
  M3SegmentedControl,
  M3Switch,
  type M3SegmentedOption,
} from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  DEFAULT_CLIPBOARD_EXCLUDED_APPS,
  DEFAULT_CLIPBOARD_SETTINGS,
  formatPersistenceBadge,
  type ClipboardSettings,
  type ClipboardShutdownPolicy,
} from "../../topics.ts";
import styles from "./ClipboardPane.module.css";
import { HistoryHeader, RetentionRow } from "./HistoryControls.tsx";
import historyStyles from "./HistorySettings.module.css";

const MAX_AGE_PRESETS = [
  { minutes: 0, label: "Never" },
  { minutes: 60, label: "1h" },
  { minutes: 1440, label: "24h" },
  { minutes: 10080, label: "7d" },
] as const;

const SHUTDOWN_OPTIONS: readonly M3SegmentedOption<ClipboardShutdownPolicy>[] = [
  { id: "keep_all", label: "Keep all", testId: "settings-privacy-clipboard-shutdown-keep-all" },
  {
    id: "keep_pinned_and_tagged",
    label: "Pinned & tagged",
    testId: "settings-privacy-clipboard-shutdown-pinned-and-tagged",
  },
  { id: "clear", label: "Clear all", testId: "settings-privacy-clipboard-shutdown-clear" },
];

export function ClipboardPane(): NativeChild {
  const { settings, clipboard, invokePublic, invokeHost } = useShellStore();
  const historySettings = () => settings.data()?.clipboard ?? DEFAULT_CLIPBOARD_SETTINGS;
  const maxAge = () =>
    historySettings().max_age_minutes ?? DEFAULT_CLIPBOARD_SETTINGS.max_age_minutes;
  const excludedApps = () => historySettings().excluded_apps ?? DEFAULT_CLIPBOARD_EXCLUDED_APPS;
  const hasCustomExclusions = () => {
    const apps = excludedApps();
    return (
      apps.length !== DEFAULT_CLIPBOARD_EXCLUDED_APPS.length ||
      apps.some((app, index) => app !== DEFAULT_CLIPBOARD_EXCLUDED_APPS[index])
    );
  };
  const shutdownPolicy = () =>
    historySettings().on_shutdown ?? DEFAULT_CLIPBOARD_SETTINGS.on_shutdown;
  let pendingShutdown: { policy: ClipboardShutdownPolicy } | undefined;
  const [appDraft, setAppDraft] = createSignal("");
  const [savingExclusions, setSavingExclusions] = createSignal(false);
  const [exclusionsError, setExclusionsError] = createSignal(false);
  const draftAppId = () => appDraft().trim();
  const canAddApp = () =>
    !savingExclusions() && draftAppId() !== "" && !excludedApps().includes(draftAppId());
  const incognito = () => clipboard.data()?.incognito === true;
  const badge = () =>
    formatPersistenceBadge(
      clipboard.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · $XDG_STATE_HOME/z-shell/clipboard/history.enc",
    );

  const locked = () => clipboard.data()?.locked === "locked";
  const entryCount = () => clipboard.data()?.entry_count ?? 0;
  const pinnedCount = createMemo(() => {
    if (locked()) return 0;
    const snapshot = clipboard.data();
    return (
      snapshot?.pinned_count ??
      snapshot?.entries.reduce((count, entry) => count + Number(entry.pinned), 0) ??
      0
    );
  });
  const unpinnedCount = () => Math.max(0, entryCount() - pinnedCount());
  const pinnedSuffix = () =>
    !locked() && pinnedCount() > 0 ? `${pinnedCount()} pinned` : undefined;
  const maintenanceSummary = () => {
    if (locked()) {
      return `${entryCount()} ${entryCount() === 1 ? "item" : "items"} stored · Hidden while locked`;
    }
    return `${unpinnedCount()} unpinned · ${pinnedCount()} pinned`;
  };

  function patchClipboard(patch: Partial<ClipboardSettings>): void {
    void invokeHost("settings.patch", { clipboard: patch });
  }

  async function changeShutdownPolicy(policy: ClipboardShutdownPolicy): Promise<void> {
    // A pointer click can select the segment on both focus and activation.
    if (policy === (pendingShutdown?.policy ?? shutdownPolicy())) return;
    const pending = { policy };
    pendingShutdown = pending;
    await invokeHost("settings.patch", { clipboard: { on_shutdown: policy } });
    if (pendingShutdown === pending) pendingShutdown = undefined;
  }

  async function saveExclusions(apps: readonly string[]): Promise<boolean> {
    if (savingExclusions()) return false;
    setSavingExclusions(true);
    setExclusionsError(false);
    const result = await invokeHost("settings.patch", { clipboard: { excluded_apps: apps } });
    setSavingExclusions(false);
    setExclusionsError(result === undefined);
    return result !== undefined;
  }

  async function addExcludedApp(): Promise<void> {
    if (!canAddApp()) return;
    const draft = appDraft();
    if ((await saveExclusions([...excludedApps(), draftAppId()])) && appDraft() === draft) {
      setAppDraft("");
    }
  }

  return (
    <column testId="settings-clipboard-pane" class={cx(historyStyles.pane)}>
      <column testId="settings-privacy-clipboard-card" class={cx(historyStyles.card)}>
        <HistoryHeader
          domain="clipboard"
          title="Encrypted storage"
          badge={badge()}
          count={entryCount()}
          max={historySettings().max_entries}
          countSuffix={pinnedSuffix()}
        />

        <row class={cx(historyStyles.switchRow)}>
          <column class={cx(historyStyles.switchTextCol)}>
            <text class={cx(historyStyles.fieldLabel)}>Encrypted disk history</text>
            <text class={cx(historyStyles.switchDetail)}>
              Persist clipboard text and image blobs across restarts using your login keyring.
              Turning this off immediately deletes history.enc from disk.
            </text>
          </column>
          <M3Switch
            testId="settings-privacy-clipboard-persist"
            ariaLabel="Encrypted disk history"
            checked={historySettings().persist_history}
            onToggle={() => patchClipboard({ persist_history: !historySettings().persist_history })}
          />
        </row>

        <box ariaHidden class={cx(historyStyles.divider)} />

        <RetentionRow
          domain="clipboard"
          inputLabel="Clipboard max entries"
          hint="Pinned items are never evicted · 1–500"
          currentMax={historySettings().max_entries}
          onCommit={(max_entries) => patchClipboard({ max_entries })}
        />
      </column>

      <column testId="settings-privacy-clipboard-protection-card" class={cx(historyStyles.card)}>
        <row class={cx(styles.protectionRow)}>
          <box ariaHidden class={cx(styles.shieldWell)}>
            <ShellIcon name="shieldLock" size={18} color="var(--color-on-primary-container)" />
          </box>
          <column class={cx(styles.protectionTextCol)}>
            <text role="heading" class={cx(historyStyles.sectionTitle)}>
              Lock-screen protection
            </text>
            <text class={cx(styles.protectionBody)}>
              Clipboard history is sealed and hidden on the public bus while the session is locked.
              Passwords copied from secret-tagged MIME types are skipped.
            </text>
          </column>
        </row>

        <box ariaHidden class={cx(historyStyles.divider)} />

        <row class={cx(historyStyles.actionsRow)}>
          <column class={cx(styles.maintenanceMeta)}>
            <text class={cx(historyStyles.fieldLabel)}>Maintenance</text>
            <text
              testId="settings-privacy-clipboard-maintenance-summary"
              data-tabular="true"
              class={cx(styles.maintenanceCounts)}
            >
              {maintenanceSummary()}
            </text>
          </column>
          <row class={cx(historyStyles.actionButtons)}>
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

      <column testId="settings-privacy-clipboard-capture-card" class={cx(historyStyles.card)}>
        <text role="heading" class={cx(historyStyles.sectionTitle)}>
          Privacy &amp; Capture
        </text>
        <row class={cx(historyStyles.switchRow)}>
          <column class={cx(historyStyles.switchTextCol)}>
            <text class={cx(historyStyles.fieldLabel)}>Pause capture</text>
            <text class={cx(historyStyles.switchDetail)}>
              Incognito mode pauses new captures without clearing existing history.
            </text>
          </column>
          <M3Switch
            testId="settings-privacy-clipboard-incognito"
            ariaLabel="Pause capture"
            checked={incognito()}
            disabled={locked()}
            onToggle={() => void invokePublic("clipboard.set-incognito", { enabled: !incognito() })}
          />
        </row>

        <box ariaHidden class={cx(historyStyles.divider)} />

        <column
          testId="settings-privacy-clipboard-max-age"
          class={cx(historyStyles.retentionBlock)}
        >
          <row class={cx(historyStyles.retentionHeaderRow)}>
            <text class={cx(historyStyles.fieldLabel)}>Auto-expire unpinned entries</text>
            <Show when={!MAX_AGE_PRESETS.some((preset) => preset.minutes === maxAge())}>
              <text data-tabular="true" class={cx(historyStyles.retentionRange)}>
                {`After ${maxAge()} min`}
              </text>
            </Show>
          </row>
          <row class={cx(historyStyles.presetsGroup)}>
            <For each={MAX_AGE_PRESETS} keyed={(preset) => preset.minutes}>
              {(preset) => {
                const selected = () => maxAge() === preset().minutes;
                return (
                  <Button
                    testId={`settings-privacy-clipboard-max-age-${preset().minutes}`}
                    selected={selected()}
                    data-active={selected() ? "true" : null}
                    class={cx(historyStyles.presetButton)}
                    onClick={() => patchClipboard({ max_age_minutes: preset().minutes })}
                  >
                    <box class={cx(historyStyles.presetButtonInner)}>
                      <text data-tabular="true" class={cx(historyStyles.tabularText)}>
                        {preset().label}
                      </text>
                    </box>
                  </Button>
                );
              }}
            </For>
          </row>
          <text class={cx(historyStyles.fieldHint)}>Pinned and tagged entries never expire.</text>
        </column>

        <column
          testId="settings-privacy-clipboard-shutdown"
          class={cx(historyStyles.retentionBlock)}
        >
          <text class={cx(historyStyles.fieldLabel)}>On daemon shutdown</text>
          <M3SegmentedControl
            ariaLabel="On daemon shutdown"
            options={SHUTDOWN_OPTIONS}
            value={shutdownPolicy()}
            onChange={(policy) => void changeShutdownPolicy(policy)}
          />
        </column>

        <box ariaHidden class={cx(historyStyles.divider)} />

        <column
          testId="settings-privacy-clipboard-excluded-apps"
          class={cx(historyStyles.retentionBlock)}
        >
          <row class={cx(historyStyles.retentionHeaderRow)}>
            <text class={cx(historyStyles.fieldLabel)}>Excluded applications (app_id)</text>
            <Show when={hasCustomExclusions()}>
              <M3Button
                testId="settings-privacy-clipboard-excluded-reset"
                variant="text"
                size="sm"
                disabled={savingExclusions()}
                onClick={() => void saveExclusions(DEFAULT_CLIPBOARD_EXCLUDED_APPS)}
              >
                <text>Reset defaults</text>
              </M3Button>
            </Show>
          </row>
          <text class={cx(historyStyles.fieldHint)}>
            Capture pauses while an excluded application is focused.
          </text>
          <Show
            when={excludedApps().length > 0}
            fallback={<text class={cx(historyStyles.fieldHint)}>No applications excluded.</text>}
          >
            <row class={cx(styles.excludedAppChips)}>
              <For each={excludedApps()} keyed={(app) => app}>
                {(app) => (
                  <row class={cx(styles.excludedAppChip)}>
                    <text class={cx(styles.excludedAppId)}>{app()}</text>
                    <M3IconButton
                      testId={`settings-privacy-clipboard-excluded-remove-${app()}`}
                      ariaLabel={`Remove ${app()}`}
                      variant="standard"
                      size="sm"
                      disabled={savingExclusions()}
                      onClick={() =>
                        void saveExclusions(
                          excludedApps().filter((candidate) => candidate !== app()),
                        )
                      }
                    >
                      <ShellIcon name="close" size={14} color="currentColor" />
                    </M3IconButton>
                  </row>
                )}
              </For>
            </row>
          </Show>
          <row class={cx(styles.excludedAppInputRow)}>
            <box>
              <TextField
                testId="settings-privacy-clipboard-excluded-input"
                ariaLabel="Application ID to exclude"
                placeholder="Application ID"
                value={appDraft()}
                onInput={(event) => setAppDraft(event.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void addExcludedApp();
                  }
                }}
                class={cx(styles.excludedAppInput)}
              />
            </box>
            <M3Button
              testId="settings-privacy-clipboard-excluded-add"
              variant="neutral-tonal"
              size="sm"
              disabled={!canAddApp()}
              onClick={() => void addExcludedApp()}
            >
              <text>Add</text>
            </M3Button>
          </row>
          <Show when={exclusionsError()}>
            <text class={cx(styles.exclusionsError)}>Could not save excluded applications.</text>
          </Show>
        </column>
      </column>
    </column>
  );
}
