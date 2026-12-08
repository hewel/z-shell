import {
  For,
  Show,
  TextField,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  onCleanup,
  type NativeChild,
} from "@hewel/zgui";
import { TABLER_ICON_PATHS } from "@z-shell/sdk";
import { M3Button, M3SegmentedControl, type M3SegmentedOption } from "@z-shell/sdk/primitives";
import { useTopic, type PluginSettingsProps } from "@z-shell/sdk/zgui";
import type { AiUsageSnapshot, QuotaEntry } from "./service.ts";
import styles from "./settings-page.module.css";

const REFRESH_PRESETS = [60, 180, 300, 600, 900] as const;
const TIMEOUT_PRESETS = [2000, 5000, 10000, 15000] as const;
const SAVED_BADGE_MS = 2500;

function formatRefreshDuration(seconds: number): string {
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;
  if (seconds > 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function formatTimeoutDuration(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

function formatPercent(value: number | null): string {
  return value == null ? "—" : `${Math.round(value)}%`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

export default function AiUsageSettingsPage(props: PluginSettingsProps): NativeChild {
  const { data: snapshot } = useTopic<AiUsageSnapshot>(
    () => props.client(),
    "plugin.z-shell.ai-usage.quotas",
  );
  const [refreshSeconds, setRefreshSeconds] = createSignal(300);
  const [timeoutMs, setTimeoutMs] = createSignal(5000);
  const [codexUrl, setCodexUrl] = createSignal("");
  const [urlFocused, setUrlFocused] = createSignal(false);
  const [urlSaving, setUrlSaving] = createSignal(false);
  const [urlSaved, setUrlSaved] = createSignal(false);
  const [urlError, setUrlError] = createSignal<string | null>(null);
  const [cadenceError, setCadenceError] = createSignal<string | null>(null);

  const savedBadgeDelay = createDelay();
  let disposed = false;
  let committedRefresh = 300;
  let committedTimeout = 5000;
  let refreshEditVersion = 0;
  let refreshSaveToken = 0;
  let timeoutEditVersion = 0;
  let timeoutSaveToken = 0;
  let urlEditVersion = 0;
  let urlSaveToken = 0;

  onCleanup(() => {
    disposed = true;
    savedBadgeDelay.cancel();
  });

  createEffect(
    () => props.readSettings,
    (reader) => {
      if (!reader) return;
      let cancelled = false;
      const startRefreshEdit = refreshEditVersion;
      const startTimeoutEdit = timeoutEditVersion;
      const startUrlEdit = urlEditVersion;
      void reader().then(
        (values) => {
          if (disposed || cancelled) return;
          if (typeof values.refresh_seconds === "number") {
            committedRefresh = values.refresh_seconds;
            if (refreshEditVersion === startRefreshEdit) setRefreshSeconds(values.refresh_seconds);
          }
          if (typeof values.timeout_ms === "number") {
            committedTimeout = values.timeout_ms;
            if (timeoutEditVersion === startTimeoutEdit) setTimeoutMs(values.timeout_ms);
          }
          if (typeof values.codex_resets_url === "string" && urlEditVersion === startUrlEdit) {
            setCodexUrl(values.codex_resets_url);
          }
        },
        () => undefined,
      );
      return () => {
        cancelled = true;
      };
    },
  );

  const providerGroups = createMemo(() => {
    const byProvider = new Map<string, QuotaEntry[]>();
    for (const quota of snapshot()?.quotas ?? []) {
      const list = byProvider.get(quota.provider) ?? [];
      list.push(quota);
      byProvider.set(quota.provider, list);
    }
    return [...byProvider.entries()].map(([provider, entries]) => ({ provider, entries }));
  });

  const isCustomRefresh = () => !(REFRESH_PRESETS as readonly number[]).includes(refreshSeconds());
  const isCustomTimeout = () => !(TIMEOUT_PRESETS as readonly number[]).includes(timeoutMs());

  const refreshOptions = createMemo<readonly M3SegmentedOption[]>(() => {
    const base: M3SegmentedOption[] = REFRESH_PRESETS.map((sec) => ({
      id: String(sec),
      label: formatRefreshDuration(sec),
      testId: `ai-refresh-${sec}`,
    }));
    const current = refreshSeconds();
    if (!(REFRESH_PRESETS as readonly number[]).includes(current)) {
      base.push({
        id: String(current),
        label: formatRefreshDuration(current),
        testId: "ai-refresh-custom",
      });
    }
    return base;
  });

  const timeoutOptions = createMemo<readonly M3SegmentedOption[]>(() => {
    const base: M3SegmentedOption[] = TIMEOUT_PRESETS.map((ms) => ({
      id: String(ms),
      label: formatTimeoutDuration(ms),
      testId: `ai-timeout-${ms}`,
    }));
    const current = timeoutMs();
    if (!(TIMEOUT_PRESETS as readonly number[]).includes(current)) {
      base.push({
        id: String(current),
        label: formatTimeoutDuration(current),
        testId: "ai-timeout-custom",
      });
    }
    return base;
  });

  async function saveRefresh(nextValue: string): Promise<void> {
    const next = Number(nextValue);
    if (!Number.isFinite(next) || next === refreshSeconds()) return;
    const editAtStart = ++refreshEditVersion;
    const token = ++refreshSaveToken;
    setRefreshSeconds(next);
    setCadenceError(null);
    if (!props.patchSettings) {
      setRefreshSeconds(committedRefresh);
      setCadenceError("Settings service is unavailable.");
      return;
    }
    try {
      const committed = await props.patchSettings({ refresh_seconds: next });
      if (disposed || token !== refreshSaveToken) return;
      if (!committed) {
        if (refreshEditVersion === editAtStart) setRefreshSeconds(committedRefresh);
        setCadenceError("Could not save usage refresh interval.");
        return;
      }
      const persisted =
        typeof committed.refresh_seconds === "number" ? committed.refresh_seconds : next;
      committedRefresh = persisted;
      if (refreshEditVersion === editAtStart) setRefreshSeconds(persisted);
    } catch (error) {
      if (disposed || token !== refreshSaveToken) return;
      if (refreshEditVersion === editAtStart) setRefreshSeconds(committedRefresh);
      setCadenceError(errorMessage(error, "Could not save usage refresh interval."));
    }
  }

  async function saveTimeout(nextValue: string): Promise<void> {
    const next = Number(nextValue);
    if (!Number.isFinite(next) || next === timeoutMs()) return;
    const editAtStart = ++timeoutEditVersion;
    const token = ++timeoutSaveToken;
    setTimeoutMs(next);
    setCadenceError(null);
    if (!props.patchSettings) {
      setTimeoutMs(committedTimeout);
      setCadenceError("Settings service is unavailable.");
      return;
    }
    try {
      const committed = await props.patchSettings({ timeout_ms: next });
      if (disposed || token !== timeoutSaveToken) return;
      if (!committed) {
        if (timeoutEditVersion === editAtStart) setTimeoutMs(committedTimeout);
        setCadenceError("Could not save command timeout.");
        return;
      }
      const persisted = typeof committed.timeout_ms === "number" ? committed.timeout_ms : next;
      committedTimeout = persisted;
      if (timeoutEditVersion === editAtStart) setTimeoutMs(persisted);
    } catch (error) {
      if (disposed || token !== timeoutSaveToken) return;
      if (timeoutEditVersion === editAtStart) setTimeoutMs(committedTimeout);
      setCadenceError(errorMessage(error, "Could not save command timeout."));
    }
  }

  async function saveFeedUrl(): Promise<void> {
    const draft = codexUrl().trim();
    const editAtStart = urlEditVersion;
    const token = ++urlSaveToken;
    savedBadgeDelay.cancel();
    setUrlSaved(false);
    setUrlError(null);

    if (!props.patchSettings) {
      setUrlError("Settings service is unavailable.");
      return;
    }

    setUrlSaving(true);
    try {
      const committed = await props.patchSettings({ codex_resets_url: draft });
      if (disposed || token !== urlSaveToken) return;
      setUrlSaving(false);
      if (!committed) {
        setUrlError("Could not save feed URL.");
        return;
      }
      if (urlEditVersion !== editAtStart) return;
      const persisted =
        typeof committed.codex_resets_url === "string" ? committed.codex_resets_url : draft;
      setCodexUrl(persisted);
      setUrlSaved(true);
      savedBadgeDelay.schedule(SAVED_BADGE_MS, () => {
        if (!disposed) setUrlSaved(false);
      });
    } catch (error) {
      if (disposed || token !== urlSaveToken) return;
      setUrlSaving(false);
      setUrlError(errorMessage(error, "Could not save feed URL."));
    }
  }

  return (
    <column testId="plugin-ai-usage-settings" class={styles.page}>
      <column class={styles.card}>
        <row class={styles.sectionHeader}>
          <row class={styles.titleRow}>
            <text role="heading" class={styles.sectionTitle}>
              Active quota providers
            </text>
            <box
              class={styles.countBadge}
              data-active={providerGroups().length > 0 ? "true" : null}
            >
              <text data-tabular="true" class={styles.countBadgeText}>
                {`${providerGroups().length} live`}
              </text>
            </box>
          </row>
          <M3Button
            testId="ai-settings-refresh"
            variant="neutral-tonal"
            size="sm"
            onClick={() =>
              void props
                .client()
                ?.invokeCommand("plugin.z-shell.ai-usage.refresh")
                .catch(() => undefined)
            }
          >
            <text>Refresh now</text>
          </M3Button>
        </row>

        <row class={styles.quotaGrid}>
          <For
            each={providerGroups()}
            keyed={(group) => group.provider}
            fallback={<text class={styles.sectionDesc}>Waiting for quota telemetry</text>}
          >
            {(group) => {
              const primary = () => group().entries[0];
              const summary = () =>
                group()
                  .entries.map(
                    (entry) => `${entry.label}: ${formatPercent(entry.remainingPercent)}`,
                  )
                  .join(" · ");
              return (
                <column class={styles.quotaTile}>
                  <row class={styles.quotaTileHeader}>
                    <text class={styles.quotaProvider}>{group().provider}</text>
                    <text data-tabular="true" class={styles.quotaValue}>
                      {formatPercent(primary()?.remainingPercent ?? null)}
                    </text>
                  </row>
                  <text data-tabular="true" class={styles.quotaMeta}>
                    {summary()}
                  </text>
                </column>
              );
            }}
          </For>
        </row>

        <box ariaHidden class={styles.divider} />

        <row class={styles.settingRow}>
          <column class={styles.growCol}>
            <text class={styles.settingLabel}>Usage refresh interval</text>
            <text data-tabular="true" class={styles.settingMeta}>
              {isCustomRefresh()
                ? `refresh_seconds · custom (${formatRefreshDuration(refreshSeconds())})`
                : "refresh_seconds · 30s – 1h"}
            </text>
          </column>
          <M3SegmentedControl
            compact
            ariaLabel="Usage refresh interval"
            options={refreshOptions()}
            value={String(refreshSeconds())}
            onChange={(next) => void saveRefresh(next)}
          />
        </row>

        <row class={styles.settingRow}>
          <column class={styles.growCol}>
            <text class={styles.settingLabel}>Command timeout</text>
            <text data-tabular="true" class={styles.settingMeta}>
              {isCustomTimeout()
                ? `timeout_ms · custom (${formatTimeoutDuration(timeoutMs())})`
                : "timeout_ms · ai-usagebar CLI"}
            </text>
          </column>
          <M3SegmentedControl
            compact
            ariaLabel="Command timeout"
            options={timeoutOptions()}
            value={String(timeoutMs())}
            onChange={(next) => void saveTimeout(next)}
          />
        </row>

        <Show when={cadenceError()}>
          {(message) => (
            <text role="alert" testId="ai-settings-cadence-error" class={styles.errorText}>
              {message()}
            </text>
          )}
        </Show>
      </column>

      <column class={styles.card}>
        <row class={styles.sectionHeader}>
          <column class={styles.growCol}>
            <text role="heading" class={styles.sectionTitle}>
              Codex Resets feed URL
            </text>
            <text class={styles.sectionDesc}>
              Optional read-only status JSON endpoint (leave blank to disable)
            </text>
          </column>
          <Show when={urlSaved()}>
            <box testId="ai-settings-url-saved" role="status" class={styles.savedBadge}>
              <text class={styles.savedBadgeText}>Saved</text>
            </box>
          </Show>
        </row>

        <row
          data-composite-input="true"
          data-focused={urlFocused() ? "true" : null}
          class={styles.compositeInput}
        >
          <TextField
            testId="ai-settings-url-input"
            class={cx("shell-composite-field", styles.urlInput)}
            ariaLabel="Codex Resets URL"
            placeholder="https://..."
            value={codexUrl()}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onInput={(ev) => {
              urlEditVersion++;
              savedBadgeDelay.cancel();
              setUrlSaved(false);
              setUrlError(null);
              setCodexUrl(ev.value);
            }}
          />
          <M3Button
            testId="ai-settings-save-url"
            variant="filled"
            size="sm"
            disabled={urlSaving()}
            onClick={() => void saveFeedUrl()}
            class={styles.saveBtn}
          >
            <vector
              ariaHidden
              d={TABLER_ICON_PATHS.check.d}
              viewBox={TABLER_ICON_PATHS.check.viewBox}
              class={styles.saveBtnIcon}
            />
            <text>Save</text>
          </M3Button>
        </row>

        <Show when={urlError()}>
          {(message) => (
            <text role="alert" testId="ai-settings-url-error" class={styles.errorText}>
              {message()}
            </text>
          )}
        </Show>

        <row class={styles.feedHintRow}>
          <vector
            ariaHidden
            d={TABLER_ICON_PATHS.lock.d}
            viewBox={TABLER_ICON_PATHS.lock.viewBox}
            class={styles.hintIcon}
          />
          <text class={styles.sectionDesc}>
            Read-only fetch via host network allowlist · no credentials leave the device
          </text>
        </row>
      </column>
    </column>
  );
}
