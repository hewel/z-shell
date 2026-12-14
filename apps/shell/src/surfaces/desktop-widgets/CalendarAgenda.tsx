import { For, createMemo, cx } from "@hewel/zgui";
import { buildMonthCalendarGrid, formatMonthYear } from "../../topics.ts";
import { useWidgetClock } from "./clock.ts";
import styles from "./Widgets.module.css";

const weekdays = ["M", "T", "W", "T", "F", "S", "S"];

export function CalendarAgenda() {
  const now = useWidgetClock(() => 60_000);
  const today = createMemo(() => new Date(now()).toDateString());
  const grid = createMemo(() => {
    const date = new Date(today());
    return buildMonthCalendarGrid(date.getFullYear(), date.getMonth(), {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
    });
  });
  const month = createMemo(() => {
    const date = new Date(today());
    return formatMonthYear(date.getFullYear(), date.getMonth());
  });
  return (
    <row class={styles.split}>
      <column class={cx("zs-widget-calendar", styles.calendar)}>
        <text class={cx("zs-widget-header", "zs-widget-title", styles.title)}>{month()}</text>
        <box class={styles.monthGrid} ariaLabel={month()}>
          <For each={weekdays} keyed={false}>
            {(day) => (
              <text ariaHidden class={styles.day} data-outside="true">
                {day()}
              </text>
            )}
          </For>
          <For each={grid()} keyed={false}>
            {(cell) => (
              <text
                class={styles.day}
                data-tabular="true"
                data-outside={cell().inMonth ? null : "true"}
                data-today={cell().isToday ? "true" : null}
                ariaCurrent={cell().isToday ? "date" : null}
              >
                {cell().day}
              </text>
            )}
          </For>
        </box>
      </column>
      <column class={styles.agenda}>
        <text class={cx("zs-widget-header", "zs-widget-title", styles.title)}>Today</text>
        <text class={styles.secondary}>{today()}</text>
        <text class={styles.secondary}>No agenda provider</text>
      </column>
    </row>
  );
}
