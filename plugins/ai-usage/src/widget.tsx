import { Button, Show, createMemo, type NativeChild } from "@hewel/zgui";
import {
  SPRING_EPSILON,
  createM3Spring,
  useGlobalMotionScheme,
  type PluginWidgetProps,
} from "@z-shell/sdk/zgui";
import { useQuotaSnapshot } from "./quota.ts";
import styles from "./widget.module.css";

function compactReset(reset: string): string {
  const timestamp = Date.parse(reset);
  if (!Number.isFinite(timestamp)) return reset;
  const minutes = Math.ceil((timestamp - Date.now()) / 60_000);
  if (minutes <= 0) return "due";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.ceil(hours / 24)}d`;
}

const RING = "M12 2.8a9.2 9.2 0 0 1 0 18.4a9.2 9.2 0 0 1 0 -18.4";
// Tabler Icons v3.53 Outline `sparkles`.
const TABLER_SPARKLES_OUTLINE_PATH =
  "M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6";

function quotaArc(percent: number): string {
  if (percent >= 99.5) return RING;
  const theta = (percent / 100) * 2 * Math.PI;
  return `M12 2.8A9.2 9.2 0 ${percent > 50 ? 1 : 0} 1 ${12 + 9.2 * Math.sin(theta)} ${12 - 9.2 * Math.cos(theta)}`;
}

export default function Widget(props: PluginWidgetProps): NativeChild {
  const snapshot = useQuotaSnapshot(() => props.client());
  const summary = createMemo(() => {
    const quota = snapshot()?.quotas.find((entry) => entry.remainingPercent != null);
    const remaining = quota?.remainingPercent ?? null;
    const percent = remaining == null ? undefined : `${Math.round(remaining)}%`;
    return {
      remaining,
      percent,
      reset: quota?.resetsAt ? compactReset(quota.resetsAt) : undefined,
    };
  });
  const scheme = useGlobalMotionScheme();
  const animatedPercent = createM3Spring(() => summary().remaining ?? 0, "defaultSpatial", {
    scheme,
    epsilon: SPRING_EPSILON.px,
  });

  return (
    <Button
      testId="plugin-ai-usage-widget"
      ariaLabel={`AI Usage: ${summary().percent ?? "quota unavailable"}${summary().reset ? ` · ${summary().reset}` : ""}`}
      data-vertical={props.vertical ? "true" : null}
      data-density={props.density}
      data-stale={snapshot()?.stale || snapshot()?.offlineBlocked ? "true" : null}
      class={styles.widgetButton}
      onClick={(event) => {
        event.stopPropagation();
        props.onOpenPanel(undefined, event.currentTarget);
      }}
    >
      <row data-press-visual="compact" class={styles.widgetVisual}>
        <box ariaHidden class={styles.ringBox}>
          <vector
            testId="plugin-ai-usage-ring"
            viewBox="0 0 24 24"
            d={RING}
            class={styles.ringTrack}
          />
          <Show when={summary().remaining != null && animatedPercent() >= 0.5}>
            <vector viewBox="0 0 24 24" d={quotaArc(animatedPercent())} class={styles.ringArc} />
          </Show>
          <vector viewBox="0 0 24 24" d={TABLER_SPARKLES_OUTLINE_PATH} class={styles.glyph} />
        </box>
        <Show when={!props.vertical && props.density !== "minimal" && summary().percent}>
          <text data-tabular="true" data-quota-part="percent" class={styles.widgetText}>
            {summary().percent}
          </text>
          <Show when={props.density === "full" && summary().reset}>
            {(reset) => (
              <text data-tabular="true" data-quota-part="reset" class={styles.widgetText}>
                {`· ${reset()}`}
              </text>
            )}
          </Show>
        </Show>
      </row>
    </Button>
  );
}
