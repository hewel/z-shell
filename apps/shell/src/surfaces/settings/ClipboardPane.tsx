import { cx, type NativeChild } from "@hewel/zgui";
import { M3Button, M3Switch } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  DEFAULT_HISTORY_PERSISTENCE_SETTINGS,
  formatPersistenceBadge,
  type HistoryPersistenceSettings,
} from "../../topics.ts";
import styles from "./ClipboardPane.module.css";
import { HistoryHeader, RetentionRow } from "./HistoryControls.tsx";
import historyStyles from "./HistorySettings.module.css";

export function ClipboardPane(): NativeChild {
  const { settings, clipboard, invokePublic, invokeHost } = useShellStore();
  const historySettings = () => settings.data()?.clipboard ?? DEFAULT_HISTORY_PERSISTENCE_SETTINGS;
  const badge = () =>
    formatPersistenceBadge(
      clipboard.data()?.persistence,
      "ChaCha20-Poly1305 AEAD · $XDG_STATE_HOME/z-shell/clipboard/history.enc",
    );

  const locked = () => clipboard.data()?.locked === "locked";
  const entryCount = () => clipboard.data()?.entry_count ?? 0;
  const pinnedCount = () =>
    locked() ? 0 : (clipboard.data()?.entries ?? []).filter((entry) => entry.pinned).length;
  const unpinnedCount = () => Math.max(0, entryCount() - pinnedCount());
  const pinnedSuffix = () =>
    !locked() && pinnedCount() > 0 ? `${pinnedCount()} pinned` : undefined;
  const maintenanceSummary = () => {
    if (locked()) {
      return `${entryCount()} ${entryCount() === 1 ? "item" : "items"} stored · Hidden while locked`;
    }
    return `${unpinnedCount()} unpinned · ${pinnedCount()} pinned`;
  };

  function patchClipboard(patch: Partial<HistoryPersistenceSettings>): void {
    void invokeHost("settings.patch", { clipboard: patch });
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
    </column>
  );
}
