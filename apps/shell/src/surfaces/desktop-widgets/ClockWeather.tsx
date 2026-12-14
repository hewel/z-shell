import { createMemo, cx } from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import { formatBarClock } from "../../topics.ts";
import { isoWeek, useWidgetClock, utcOffset } from "./clock.ts";
import styles from "./Widgets.module.css";

export function ClockWeather() {
  const { settings } = useShellStore();
  const seconds = () => settings.data()?.bar.clock_seconds === true;
  const now = useWidgetClock(() => (seconds() ? 1000 : 60_000));
  const date = createMemo(() => new Date(now()));
  const formatted = createMemo(() =>
    formatBarClock(now(), {
      clock24h: settings.data()?.bar.clock_24h !== false,
      clockSeconds: seconds(),
    }),
  );
  const time = () => formatted().horizontal.slice(formatted().dateShort.length + 3);
  return (
    <row class={styles.split}>
      <column class={styles.clockFace}>
        <row class={cx("zs-widget-header", styles.inline)}>
          <text class={styles.secondary}>{formatted().dateShort}</text>
          <text class={styles.accent} data-tabular="true">
            W{isoWeek(date())}
          </text>
        </row>
        <text
          class={cx("zs-widget-clock", styles.clockTime)}
          data-seconds={seconds() ? "true" : null}
          data-tabular="true"
        >
          {time()}
        </text>
        <text class={styles.secondary} data-tabular="true">
          {utcOffset(date())}
        </text>
      </column>
      <column class={styles.weather}>
        <ShellIcon name="brightness" size={20} color="var(--widget-accent)" />
        <text class={cx("zs-widget-title", styles.title)}>Weather</text>
        <text class={styles.provider}>No weather provider</text>
      </column>
    </row>
  );
}
