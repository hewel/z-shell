import {
  Button,
  For,
  Show,
  createInterval,
  createMemo,
  createSignal,
  cx,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import type { ZShellClient } from "@z-shell/sdk";
import {
  M3CardAction,
  M3Collapsible,
  M3IconButton,
  M3InteractiveCard,
  M3LinearProgress,
} from "@z-shell/sdk/primitives";
import {
  SPRING_EPSILON,
  createM3Spring,
  useGlobalMotionScheme,
  useTopic,
  type MotionScheme,
} from "@z-shell/sdk/zgui";
import styles from "./panel.module.css";
import type { AiUsageSnapshot, QuotaEntry } from "./service.ts";

// Tabler Icons v3.53, 24x24 Outline.
const AUTO_AWESOME =
  "M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6";
const REFRESH_ICON =
  "M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4\nM4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4";
const SETTINGS_ICON =
  "M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065\nM9 12a3 3 0 1 0 6 0a3 3 0 0 0 -6 0";
const EXPAND_MORE = "M6 9l6 6l6 -6";
const TICKET =
  "M15 5v2M15 11v2M15 17v2M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-3a2 2 0 0 0 0 -4v-3a2 2 0 0 1 2 -2";
const HOURGLASS =
  "M6.5 7h11M6.5 17h11M6 20v-2a6 6 0 1 1 12 0v2a1 1 0 0 1 -1 1h-10a1 1 0 0 1 -1 -1M6 4v2a6 6 0 1 0 12 0v-2a1 1 0 0 0 -1 -1h-10a1 1 0 0 0 -1 1";
const CLOCK = "M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0M12 7v5l3 3";
const HISTORY = "M12 8v4l2 2M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5";
const CALENDAR =
  "M4 7a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12M16 3v4M8 3v4M4 11h16M8 15h2v2h-2z";

function IconValue(props: { icon: string; label: string; value: string }): NativeChild {
  return (
    <row class={styles.iconValue}>
      <vector ariaHidden d={props.icon} viewBox="0 0 24 24" class={styles.detailIcon} />
      <text
        ariaLabel={`${props.label}: ${props.value}`}
        data-tabular="true"
        class={styles.monoMuted}
      >
        {props.value}
      </text>
    </row>
  );
}

function expiryRemaining(expiresAt: string, now: number): string {
  const delta = Date.parse(expiresAt) - now;
  if (!Number.isFinite(delta)) return "Unknown";
  if (delta <= 0) return "Expired";
  const minutes = Math.ceil(delta / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function formatPercent(value: number | null): string {
  return value == null ? "—" : `${Math.round(value)}%`;
}

function resetDetail(kind: string | null, time: string | null): string {
  return kind && time ? `${kind} · ${time}` : (kind ?? time ?? "Time unavailable");
}

function localTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ProviderQuotaCard(props: {
  readonly provider: string;
  readonly entries: readonly QuotaEntry[];
  readonly resetCredits: AiUsageSnapshot["resetCredits"][number] | undefined;
  readonly now: Accessor<number>;
  readonly scheme: Accessor<MotionScheme>;
}): NativeChild {
  const [expanded, setExpanded] = createSignal(true);
  const [creditsExpanded, setCreditsExpanded] = createSignal(false);
  const creditCount = () => props.resetCredits?.credits.length ?? 0;
  const chevronDeg = createM3Spring(() => (expanded() ? 180 : 0), "fastSpatial", {
    scheme: () => props.scheme(),
    epsilon: SPRING_EPSILON.deg,
  });
  const primaryEntry = () => props.entries[0];
  const extraEntries = () => props.entries.slice(1);

  return (
    <M3InteractiveCard
      layout="column"
      ariaLabel={extraEntries().length > 0 ? `Toggle ${props.provider} details` : null}
      expanded={expanded()}
      onClick={extraEntries().length > 0 ? () => setExpanded((open) => !open) : undefined}
      class={cx(styles.subcard, styles.subcardInteractive)}
    >
      <row class={styles.providerHeader}>
        <box ariaHidden class={styles.providerIconWell}>
          <vector d={AUTO_AWESOME} viewBox="0 0 24 24" class={styles.providerIcon} />
        </box>
        <column class={styles.providerTitleCol}>
          <text class={styles.providerTitle}>{props.provider}</text>
          <text class={styles.providerSubtitle}>
            {`${props.entries.length} ${props.entries.length === 1 ? "window" : "windows"}`}
          </text>
        </column>
        <Show when={props.resetCredits}>
          {(resets) => (
            <Show
              when={creditCount() > 1}
              fallback={
                <IconValue
                  icon={TICKET}
                  label="Available reset credits"
                  value={String(resets().available)}
                />
              }
            >
              <M3CardAction>
                <Button
                  testId={`reset-credits-toggle-${props.provider}`}
                  ariaLabel={`${props.provider} reset credits: ${resets().available} available`}
                  expanded={creditsExpanded()}
                  onClick={() => setCreditsExpanded((open) => !open)}
                  class={styles.creditToggle}
                >
                  <vector ariaHidden d={TICKET} viewBox="0 0 24 24" class={styles.detailIcon} />
                  <text data-tabular="true" class={styles.monoMuted}>
                    {resets().available}
                  </text>
                  <vector
                    ariaHidden
                    d={EXPAND_MORE}
                    viewBox="0 0 24 24"
                    class={styles.detailIcon}
                    data-expanded={creditsExpanded() ? "true" : null}
                  />
                </Button>
              </M3CardAction>
            </Show>
          )}
        </Show>
        <Show when={extraEntries().length > 0}>
          <vector
            ariaHidden
            d={EXPAND_MORE}
            viewBox="0 0 24 24"
            class={styles.chevronIcon}
            style={{
              transform: `rotate(${chevronDeg().toFixed(1)}deg)`,
            }}
          />
        </Show>
      </row>

      <Show when={primaryEntry()}>{(entry) => <MetricBar quota={entry()} />}</Show>

      <M3Collapsible
        open={expanded() && extraEntries().length > 0}
        estimatedHeight={Math.max(54, extraEntries().length * 76)}
      >
        <column class={styles.extraEntries}>
          <For each={extraEntries()} keyed={(item) => `${item.provider}:${item.label}`}>
            {(entry) => <MetricBar quota={entry()} />}
          </For>
        </column>
      </M3Collapsible>
      <Show when={creditCount() === 1 || (creditCount() > 1 && creditsExpanded())}>
        <column testId={`reset-credit-list-${props.provider}`} class={styles.metricCol}>
          <For each={props.resetCredits?.credits}>
            {(credit) => (
              <row class={styles.metricHeader}>
                <text class={styles.metricLabel}>{credit.title}</text>
                <Show
                  when={credit.expiresAt}
                  fallback={
                    <IconValue icon={HOURGLASS} label="Time until expiry" value="Unknown" />
                  }
                >
                  {(expiry) => (
                    <IconValue
                      icon={HOURGLASS}
                      label="Time until expiry"
                      value={expiryRemaining(expiry(), props.now())}
                    />
                  )}
                </Show>
              </row>
            )}
          </For>
        </column>
      </Show>
    </M3InteractiveCard>
  );
}

function MetricBar(props: { readonly quota: QuotaEntry }): NativeChild {
  const remaining = () => props.quota.remainingPercent;
  return (
    <column class={styles.metricCol}>
      <row class={styles.metricHeader}>
        <text class={styles.metricLabel}>{props.quota.label}</text>
        <text data-tabular="true" class={styles.metricValue}>
          {formatPercent(remaining())}
        </text>
      </row>
      <M3LinearProgress value={remaining() ?? 0} ariaLabel={`${props.quota.label} remaining`} />
      <Show when={props.quota.detail}>
        {(detail) => (
          <Show
            when={detail().startsWith("Resets in ")}
            fallback={<text class={styles.metricLabel}>{detail()}</text>}
          >
            <IconValue
              icon={REFRESH_ICON}
              label="Resets in"
              value={detail().slice("Resets in ".length)}
            />
          </Show>
        )}
      </Show>
      <Show
        when={props.quota.resetsAt}
        fallback={
          !props.quota.detail && <text class={styles.monoMuted}>Reset time unavailable</text>
        }
      >
        {(time) => <IconValue icon={CLOCK} label="Reset time" value={localTime(time())} />}
      </Show>
    </column>
  );
}

export default function Panel(props: {
  readonly client: Accessor<ZShellClient | undefined>;
  readonly onClose?: () => void;
  readonly onOpenSettings?: () => void;
}): NativeChild {
  const { data: snapshot } = useTopic<AiUsageSnapshot>(
    () => props.client(),
    "plugin.z-shell.ai-usage.quotas",
  );
  const scheme = useGlobalMotionScheme();
  const [now, setNow] = createSignal(Date.now());
  createInterval(
    () => setNow(Date.now()),
    () =>
      snapshot()?.resetCredits?.some((account) =>
        account.credits.some((credit) => credit.expiresAt),
      ) && 60_000,
  );
  const groups = createMemo(() => {
    const byProvider = new Map<string, QuotaEntry[]>();
    for (const quota of snapshot()?.quotas ?? []) {
      const list = byProvider.get(quota.provider) ?? [];
      list.push(quota);
      byProvider.set(quota.provider, list);
    }
    return [...byProvider.entries()].map(([provider, entries]) => ({ provider, entries }));
  });

  return (
    <column testId="plugin-ai-usage-panel" class={styles.panel}>
      <row class={styles.headerRow}>
        <column class={styles.headerTitles}>
          <text role="heading" class={styles.panelTitle}>
            AI usage
          </text>
          <text class={styles.panelSubtitle}>Remaining quota</text>
        </column>
        <row class={styles.headerActions}>
          <M3IconButton
            testId="ai-usage-refresh"
            ariaLabel="Refresh AI usage"
            variant="filled-tonal"
            onClick={() =>
              void props
                .client()
                ?.invokeCommand("plugin.z-shell.ai-usage.refresh")
                .catch(() => undefined)
            }
          >
            <vector d={REFRESH_ICON} viewBox="0 0 24 24" class={styles.actionIcon} />
          </M3IconButton>
          <Show when={props.onOpenSettings}>
            {(openSettings) => (
              <M3IconButton
                testId="ai-usage-open-settings"
                ariaLabel="Open AI usage settings"
                variant="filled-tonal"
                onClick={openSettings()}
              >
                <vector d={SETTINGS_ICON} viewBox="0 0 24 24" class={styles.actionIcon} />
              </M3IconButton>
            )}
          </Show>
        </row>
      </row>

      <Show when={snapshot()?.offlineBlocked || snapshot()?.lastError != null}>
        <column role="status" class={cx(styles.subcard, styles.errorCard)}>
          <Show when={snapshot()?.offlineBlocked}>
            <text>Offline mode blocks Codex Resets updates.</text>
          </Show>
          <Show when={snapshot()?.lastError}>
            {(error) => <text>{`Data may be stale: ${error().message}`}</text>}
          </Show>
        </column>
      </Show>

      <For
        each={groups()}
        keyed={(group) => group.provider}
        fallback={<text class={styles.emptyText}>No quota data available</text>}
      >
        {(group) => (
          <ProviderQuotaCard
            provider={group().provider}
            entries={group().entries}
            resetCredits={snapshot()?.resetCredits?.find(
              (item) => item.provider === group().provider,
            )}
            now={now}
            scheme={scheme}
          />
        )}
      </For>

      <Show when={snapshot()?.codexResets}>
        {(resets) => (
          <>
            <box ariaHidden class={styles.divider} />
            <column class={styles.subcard}>
              <row class={styles.resetsHeader}>
                <text role="heading" class={styles.resetsTitle}>
                  Codex resets
                </text>
                <text data-tabular="true" class={styles.forecastBadge}>
                  {`Forecast ${formatPercent(resets().forecastChancePercent)}`}
                </text>
              </row>
              <Show when={resets().latest}>
                {(event) => (
                  <IconValue
                    icon={HISTORY}
                    label="Latest reset"
                    value={resetDetail(event().kind, event().announcedAt ?? event().scheduledFor)}
                  />
                )}
              </Show>
              <Show when={resets().scheduled}>
                {(event) => (
                  <IconValue
                    icon={CALENDAR}
                    label="Scheduled reset"
                    value={resetDetail(event().kind, event().scheduledFor ?? event().announcedAt)}
                  />
                )}
              </Show>
            </column>
          </>
        )}
      </Show>
    </column>
  );
}
