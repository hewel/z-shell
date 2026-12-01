import { cx, type NativeChild } from "@hewel/zgui";
import { M3Button } from "@z-shell/sdk/primitives";
import { useShellStore } from "../../store.ts";
import {
  DEFAULT_HISTORY_PERSISTENCE_SETTINGS,
  formatPersistenceBadge,
  type HistoryPersistenceSettings,
} from "../../topics.ts";
import { HistoryHeader, RetentionRow } from "./HistoryControls.tsx";
import styles from "./HistorySettings.module.css";
import { SettingsSwitch } from "./shared.tsx";

export function ClipboardPane(): NativeChild {
  const { settings, clipboard, invokePublic, invokeHost } = useShellStore();
  const historySettings = () => settings.data()?.clipboard ?? DEFAULT_HISTORY_PERSISTENCE_SETTINGS;
  const badge = () =>
    formatPersistenceBadge(
      clipboard.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · $XDG_STATE_HOME/z-shell/clipboard/history.enc",
    );

  function patchClipboard(patch: Partial<HistoryPersistenceSettings>): void {
    void invokeHost("settings.patch", { clipboard: patch });
  }

  return (
    <column testId="settings-clipboard-pane" class={cx(styles.pane)}>
      <column testId="settings-privacy-clipboard-card" class={cx(styles.card)}>
        <HistoryHeader
          domain="clipboard"
          badge={badge()}
          count={clipboard.data()?.entry_count ?? 0}
          max={historySettings().max_entries}
        />

        <SettingsSwitch
          compact
          testId="settings-privacy-clipboard-persist"
          label="Encrypted disk history"
          detail="Persist across restarts via Secret Service · Turning off deletes history.enc"
          checked={historySettings().persist_history}
          onToggle={() => patchClipboard({ persist_history: !historySettings().persist_history })}
        />

        <RetentionRow
          domain="clipboard"
          inputLabel="Clipboard max entries"
          hint="1–500 entries · Pinned items survive unpinned eviction"
          currentMax={historySettings().max_entries}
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
    </column>
  );
}
