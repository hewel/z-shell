import {
  Button,
  For,
  Show,
  createInterval,
  createMemo,
  createSignal,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import { TABLER_ICON_PATHS, type ZShellClient } from "@z-shell/sdk";
import { M3Collapsible, M3IconButton, M3LinearProgress } from "@z-shell/sdk/primitives";
import {
  SPRING_EPSILON,
  createM3Spring,
  useGlobalMotionScheme,
  useTopic,
  type MotionScheme,
} from "@z-shell/sdk/zgui";
import styles from "./panel.module.css";
import type { AiUsageSnapshot, QuotaEntry } from "./service.ts";

// Tabler Icons v3.53, 24x24 Outline (paths not in shared SDK icon map).
const TICKET =
  "M15 5v2M15 11v2M15 17v2M5 5h14a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-3a2 2 0 0 0 0 -4v-3a2 2 0 0 1 2 -2";
const HOURGLASS =
  "M6.5 7h11M6.5 17h11M6 20v-2a6 6 0 1 1 12 0v2a1 1 0 0 1 -1 1h-10a1 1 0 0 1 -1 -1M6 4v2a6 6 0 1 0 12 0v-2a1 1 0 0 0 -1 -1h-10a1 1 0 0 0 -1 1";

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

function MetricBar(props: { readonly quota: QuotaEntry }): NativeChild {
  const remaining = () => props.quota.remainingPercent;
  const hasDetail = () => Boolean(props.quota.detail);
  const hasResetsAt = () => Boolean(props.quota.resetsAt);

  return (
    <column class={styles.metricCol}>
      <row class={styles.metricHeader}>
        <text class={styles.metricLabel}>{props.quota.label}</text>
        <text data-tabular="true" class={styles.metricValue}>
          {formatPercent(remaining())}
        </text>
      </row>
      <M3LinearProgress value={remaining() ?? 0} ariaLabel={`${props.quota.label} remaining`} />
      <row class={styles.metricFooter}>
        <Show
          when={hasDetail()}
          fallback={
            <Show when={!hasResetsAt()}>
              <text class={styles.monoMuted}>Reset time unavailable</text>
            </Show>
          }
        >
          <text class={styles.metricDetail}>{props.quota.detail!}</text>
        </Show>
        <Show when={props.quota.resetsAt}>
          {(time) => (
            <text
              ariaLabel={`Reset time: ${localTime(time())}`}
              data-tabular="true"
              class={styles.monoMuted}
            >
              {localTime(time())}
            </text>
          )}
        </Show>
      </row>
    </column>
  );
}

function ProviderIdentity(props: {
  readonly provider: string;
  readonly windowCount: number;
}): NativeChild {
  return (
    <>
      <box ariaHidden class={styles.providerIconWell}>
        <vector
          d={TABLER_ICON_PATHS.autoAwesome.d}
          viewBox={TABLER_ICON_PATHS.autoAwesome.viewBox}
          class={styles.providerIcon}
        />
      </box>
      <column class={styles.providerTitleCol}>
        <text class={styles.providerTitle}>{props.provider}</text>
        <text class={styles.providerSubtitle}>
          {`${props.windowCount} ${props.windowCount === 1 ? "window" : "windows"}`}
        </text>
      </column>
    </>
  );
}

function ProviderQuotaSection(props: {
  readonly provider: string;
  readonly entries: readonly QuotaEntry[];
  readonly resetCredits: AiUsageSnapshot["resetCredits"][number] | undefined;
  readonly now: Accessor<number>;
  readonly scheme: Accessor<MotionScheme>;
}): NativeChild {
  const [windowsExpanded, setWindowsExpanded] = createSignal(true);
  const [creditsExpanded, setCreditsExpanded] = createSignal(false);
  const creditCount = () => props.resetCredits?.credits.length ?? 0;
  const primaryEntry = () => props.entries[0];
  const extraEntries = () => props.entries.slice(1);
  const windowsChevronDeg = createM3Spring(() => (windowsExpanded() ? 180 : 0), "fastSpatial", {
    scheme: () => props.scheme(),
    epsilon: SPRING_EPSILON.deg,
  });
  const creditsChevronDeg = createM3Spring(() => (creditsExpanded() ? 180 : 0), "fastSpatial", {
    scheme: () => props.scheme(),
    epsilon: SPRING_EPSILON.deg,
  });

  return (
    <column class={styles.providerSection}>
      <Show
        when={extraEntries().length > 0}
        fallback={
          <row class={styles.providerHeaderStatic}>
            <ProviderIdentity provider={props.provider} windowCount={props.entries.length} />
          </row>
        }
      >
        <Button
          testId={`quota-windows-toggle-${props.provider}`}
          ariaLabel={`Toggle ${props.provider} quota windows`}
          expanded={windowsExpanded()}
          onClick={() => setWindowsExpanded((open) => !open)}
          class={styles.providerHeaderBtn}
        >
          <ProviderIdentity provider={props.provider} windowCount={props.entries.length} />
          <vector
            ariaHidden
            d={TABLER_ICON_PATHS.expandMore.d}
            viewBox={TABLER_ICON_PATHS.expandMore.viewBox}
            class={styles.chevronIcon}
            style={{
              transform: `rotate(${windowsChevronDeg().toFixed(1)}deg)`,
            }}
          />
        </Button>
      </Show>

      <Show when={primaryEntry()}>{(entry) => <MetricBar quota={entry()} />}</Show>

      <M3Collapsible
        open={windowsExpanded() && extraEntries().length > 0}
        estimatedHeight={Math.max(54, extraEntries().length * 64)}
      >
        <column class={styles.extraEntries}>
          <For each={extraEntries()} keyed={(item) => `${item.provider}:${item.label}`}>
            {(entry) => <MetricBar quota={entry()} />}
          </For>
        </column>
      </M3Collapsible>

      <Show when={props.resetCredits}>
        {(resets) => (
          <>
            <box ariaHidden class={styles.sectionHairline} />
            <Show
              when={creditCount() > 0}
              fallback={
                <row class={styles.creditsHeaderStatic}>
                  <row class={styles.creditsLabelRow}>
                    <vector ariaHidden d={TICKET} viewBox="0 0 24 24" class={styles.detailIcon} />
                    <text class={styles.creditsLabel}>Reset credits</text>
                  </row>
                  <box
                    class={styles.creditsBadge}
                    data-available={resets().available > 0 ? "true" : null}
                  >
                    <text data-tabular="true" class={styles.creditsBadgeText}>
                      {`${resets().available} available`}
                    </text>
                  </box>
                </row>
              }
            >
              <column class={styles.creditsSection}>
                <Button
                  testId={`reset-credits-toggle-${props.provider}`}
                  ariaLabel={`${props.provider} reset credits: ${resets().available} available`}
                  expanded={creditsExpanded()}
                  onClick={() => setCreditsExpanded((open) => !open)}
                  class={styles.creditsToggleBtn}
                >
                  <row class={styles.creditsLabelRow}>
                    <vector ariaHidden d={TICKET} viewBox="0 0 24 24" class={styles.detailIcon} />
                    <text class={styles.creditsLabel}>Reset credits</text>
                  </row>
                  <row class={styles.creditsMetaRow}>
                    <box
                      class={styles.creditsBadge}
                      data-available={resets().available > 0 ? "true" : null}
                    >
                      <text data-tabular="true" class={styles.creditsBadgeText}>
                        {`${resets().available} available`}
                      </text>
                    </box>
                    <vector
                      ariaHidden
                      d={TABLER_ICON_PATHS.expandMore.d}
                      viewBox={TABLER_ICON_PATHS.expandMore.viewBox}
                      class={styles.detailIcon}
                      style={{
                        transform: `rotate(${creditsChevronDeg().toFixed(1)}deg)`,
                      }}
                    />
                  </row>
                </Button>

                <M3Collapsible
                  open={creditsExpanded()}
                  estimatedHeight={Math.max(28, creditCount() * 26)}
                >
                  <column testId={`reset-credit-list-${props.provider}`} class={styles.creditList}>
                    <For each={resets().credits}>
                      {(credit) => (
                        <row class={styles.creditRow}>
                          <text class={styles.creditTitle}>{credit.title}</text>
                          <Show
                            when={credit.expiresAt}
                            fallback={
                              <IconValue
                                icon={HOURGLASS}
                                label="Time until expiry"
                                value="Unknown"
                              />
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
                </M3Collapsible>
              </column>
            </Show>
          </>
        )}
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
  const subtitle = () =>
    groups().length > 0
      ? `Remaining quota · ${groups().length} ${groups().length === 1 ? "provider" : "providers"}`
      : "Remaining quota";

  return (
    <column testId="plugin-ai-usage-panel" class={styles.panel}>
      <row class={styles.headerRow}>
        <column class={styles.headerTitles}>
          <text role="heading" class={styles.panelTitle}>
            AI usage
          </text>
          <text class={styles.panelSubtitle}>{subtitle()}</text>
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
            <vector
              ariaHidden
              d={TABLER_ICON_PATHS.refresh.d}
              viewBox={TABLER_ICON_PATHS.refresh.viewBox}
              class={styles.actionIcon}
            />
          </M3IconButton>
          <Show when={props.onOpenSettings}>
            {(openSettings) => (
              <M3IconButton
                testId="ai-usage-open-settings"
                ariaLabel="Open AI usage settings"
                variant="filled-tonal"
                onClick={openSettings()}
              >
                <vector
                  ariaHidden
                  d={TABLER_ICON_PATHS.settings.d}
                  viewBox={TABLER_ICON_PATHS.settings.viewBox}
                  class={styles.actionIcon}
                />
              </M3IconButton>
            )}
          </Show>
        </row>
      </row>

      <Show when={snapshot()?.offlineBlocked || snapshot()?.lastError != null || snapshot()?.stale}>
        <column role="status" testId="ai-usage-status-banner" class={styles.errorCard}>
          <Show when={snapshot()?.offlineBlocked}>
            <text class={styles.errorText}>Offline mode blocks Codex Resets updates.</text>
          </Show>
          <Show when={snapshot()?.lastError}>
            {(error) => (
              <text class={styles.errorText}>{`Data may be stale: ${error().message}`}</text>
            )}
          </Show>
          <Show when={snapshot()?.stale && !snapshot()?.lastError}>
            <text class={styles.errorText}>Quota data may be stale.</text>
          </Show>
        </column>
      </Show>

      <For
        each={groups()}
        keyed={(group) => group.provider}
        fallback={<text class={styles.emptyText}>No quota data available</text>}
      >
        {(group) => (
          <ProviderQuotaSection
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
            <column testId="ai-usage-codex-resets" class={styles.resetsSection}>
              <row class={styles.resetsHeader}>
                <text role="heading" class={styles.resetsTitle}>
                  Codex resets
                </text>
                <box class={styles.forecastBadge}>
                  <text data-tabular="true" class={styles.forecastBadgeText}>
                    {`Forecast ${formatPercent(resets().forecastChancePercent)}`}
                  </text>
                </box>
              </row>
              <Show when={resets().latest || resets().scheduled}>
                <row class={styles.resetsStrip}>
                  <Show when={resets().latest}>
                    {(event) => (
                      <IconValue
                        icon={TABLER_ICON_PATHS.restore.d}
                        label="Latest reset"
                        value={`Latest ${resetDetail(event().kind, event().announcedAt ?? event().scheduledFor)}`}
                      />
                    )}
                  </Show>
                  <Show when={resets().scheduled}>
                    {(event) => (
                      <IconValue
                        icon={TABLER_ICON_PATHS.calendar.d}
                        label="Scheduled reset"
                        value={`Scheduled ${resetDetail(event().kind, event().scheduledFor ?? event().announcedAt)}`}
                      />
                    )}
                  </Show>
                </row>
              </Show>
            </column>
          </>
        )}
      </Show>
    </column>
  );
}
