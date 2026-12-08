import { Show, createDelay, createEffect, createMemo, createSignal, onCleanup } from "@hewel/zgui";
import { BusRpcError } from "@z-shell/sdk";
import { useTopic, type TopicState } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../../icons.tsx";
import type { ShellStore } from "../../store.ts";
import { useWidgetClock } from "./clock.ts";
import styles from "./Widgets.module.css";

// Only the public projection consumed by this widget; no dependency on plugin composition.
interface QuotaSnapshot {
  readonly quotas: readonly {
    readonly remainingPercent: number | null;
    readonly resetsAt: string | null;
  }[];
  readonly updatedAt: number | null;
  readonly stale: boolean;
  readonly offlineBlocked: boolean;
  readonly lastError: unknown;
}

export type DesktopQuota = TopicState<QuotaSnapshot>;

function missingPublisher(status: DesktopQuota) {
  const error = status.error();
  return (
    status.status() === "removed" || (error instanceof BusRpcError && error.code === "not_found")
  );
}

export function useDesktopQuota(store: ShellStore, visible: () => boolean): DesktopQuota {
  const [retry, setRetry] = createSignal(0);
  const delay = createDelay();
  onCleanup(delay.cancel);
  const client = createMemo(() => (visible() ? store.publicClient() : undefined));
  const quota = useTopic<QuotaSnapshot>(() => {
    retry();
    return client();
  }, "plugin.z-shell.ai-usage.quotas");
  // A composed publisher can start after the shell subscribes. There is no topic-added event.
  createEffect(
    () =>
      visible() && !!store.settings.data()?.configured_plugins.length && missingPublisher(quota),
    (waiting) => {
      delay.cancel();
      if (waiting) delay.schedule(3000, () => setRetry((value) => value + 1));
    },
  );
  return quota;
}

const ring = "M12 2.8a9.2 9.2 0 0 1 0 18.4a9.2 9.2 0 0 1 0 -18.4";

function arc(percent: number): string {
  if (percent >= 100) return ring;
  const theta = (percent / 100) * 2 * Math.PI;
  return `M12 2.8 A9.2 9.2 0 ${percent > 50 ? 1 : 0} 1 ${12 + 9.2 * Math.sin(theta)} ${12 - 9.2 * Math.cos(theta)}`;
}

export function AiQuota(props: { readonly quota: DesktopQuota }) {
  const snapshot = () => props.quota.data();
  const entry = () => snapshot()?.quotas[0];
  const remaining = createMemo(() => {
    const value = entry()?.remainingPercent;
    return value != null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  });
  const reset = createMemo(() => Date.parse(entry()?.resetsAt ?? ""));
  const now = useWidgetClock(() => (Number.isFinite(reset()) ? 1000 : false));
  const status = createMemo(() => {
    if (missingPublisher(props.quota)) return "No quota publisher";
    if (props.quota.status() === "error" || snapshot()?.lastError) return "Quota update failed";
    if (snapshot()?.offlineBlocked) return "Offline";
    if (!snapshot()) return "Loading quota…";
    if (snapshot()?.updatedAt == null) return "Waiting for quota";
    if (snapshot()?.stale) return "Stale reading";
    if (remaining() === null) return "No quota reading";
    if (!Number.isFinite(reset())) return "Reset time unavailable";
    const minutes = Math.ceil((reset() - now()) / 60_000);
    if (minutes <= 0) return "Reset due";
    if (minutes < 60) return `Resets in ${minutes}m`;
    return `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  });
  const percent = () => (remaining() === null ? "—" : `${Math.round(remaining()!)}%`);
  return (
    <column class={styles.stack}>
      <row class={styles.inline}>
        <ShellIcon name="gauge" size={16} color="var(--widget-accent)" />
        <text class={styles.title}>AI quota</text>
      </row>
      <box class={styles.ring}>
        <vector ariaHidden class={styles.ringTrack} viewBox="0 0 24 24" d={ring} />
        <Show when={(remaining() ?? 0) > 0}>
          <vector ariaHidden class={styles.ringArc} viewBox="0 0 24 24" d={arc(remaining()!)} />
        </Show>
        <text class={styles.ringValue} data-tabular="true">
          {percent()}
        </text>
      </box>
      <text role="status" class={styles.centered} data-tabular="true">
        {status()}
      </text>
    </column>
  );
}
