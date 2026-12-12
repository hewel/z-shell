import { Button, For, createDelay, createMemo, createSignal, cx } from "@hewel/zgui";
import { ShellIcon } from "../icons.tsx";
import {
  buildMonthCalendarGrid,
  formatBarClock,
  formatFullDate,
  formatMonthYear,
} from "../topics.ts";
import styles from "./CalendarPanel.module.css";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const rowStarts = [0, 7, 14, 21, 28, 35] as const;

export function CalendarPanel() {
  const initialNow = Date.now();
  const [nowMs, setNowMs] = createSignal(initialNow);
  const initialDate = new Date(initialNow);
  const [viewYear, setViewYear] = createSignal(initialDate.getFullYear());
  const [viewMonth, setViewMonth] = createSignal(initialDate.getMonth());
  const clock = createMemo(() => formatBarClock(nowMs(), { clock24h: true, clockSeconds: true }));
  const midnight = createMemo(() => new Date(nowMs()).setHours(0, 0, 0, 0));
  const today = createMemo(() => new Date(midnight()));
  const grid = createMemo(() =>
    buildMonthCalendarGrid(viewYear(), viewMonth(), {
      year: today().getFullYear(),
      month: today().getMonth() + 1,
      day: today().getDate(),
    }),
  );

  const clockDelay = createDelay();
  const tick = () => {
    const now = Date.now();
    setNowMs(now);
    clockDelay.schedule(1_000 - (now % 1_000), tick);
  };
  clockDelay.schedule(1_000 - (initialNow % 1_000), tick);

  function moveMonth(offset: number) {
    const date = new Date(viewYear(), viewMonth() + offset, 1);
    setViewYear(date.getFullYear());
    setViewMonth(date.getMonth());
  }

  return (
    <scroll testId="panel-calendar" role="scrollView" ariaLabel="Calendar" class={styles.panel}>
      <column class={styles.body}>
        <column class={styles.clockCol}>
          <row class={styles.clockRow}>
            <text testId="cal-clock-hm" class={styles.clockHm}>
              {`${clock().hours}:${clock().minutes}`}
            </text>
            <text data-tabular="true" class={styles.clockSeconds}>
              {clock().seconds}
            </text>
          </row>
          <text class={styles.dateText}>{formatFullDate(midnight())}</text>
        </column>
        <column class={styles.calendarCard}>
          <row class={styles.monthHeaderRow}>
            <text testId="cal-month-title" class={styles.monthTitle}>
              {formatMonthYear(viewYear(), viewMonth())}
            </text>
            <Button
              testId="cal-today"
              class={cx(styles.pill, styles.todayBtn)}
              onClick={() => {
                setViewYear(today().getFullYear());
                setViewMonth(today().getMonth());
              }}
            >
              <text>Today</text>
            </Button>
            <Button
              testId="cal-prev-month"
              ariaLabel="Previous month"
              class={cx(styles.pill, styles.iconBtn)}
              onClick={() => moveMonth(-1)}
            >
              <ShellIcon name="chevronLeft" size={14} />
            </Button>
            <Button
              testId="cal-next-month"
              ariaLabel="Next month"
              class={cx(styles.pill, styles.iconBtn)}
              onClick={() => moveMonth(1)}
            >
              <ShellIcon name="chevronRight" size={14} />
            </Button>
          </row>
          <column class={styles.calendarGrid}>
            <row>
              <For each={weekdays} keyed={false}>
                {(day) => (
                  <box class={styles.gridCell}>
                    <text class={styles.weekdayLabel}>{day()}</text>
                  </box>
                )}
              </For>
            </row>
            <For each={rowStarts} keyed={false}>
              {(start) => (
                <row>
                  <For each={weekdays} keyed={false}>
                    {(_, index) => {
                      const cell = () => grid()[start() + index]!;
                      return (
                        <box
                          testId={cell().isToday ? "cal-today-cell" : null}
                          class={styles.gridCell}
                          data-muted={!cell().inMonth ? "true" : "false"}
                        >
                          <box
                            class={styles.dayBadge}
                            data-today={cell().isToday ? "true" : "false"}
                          >
                            <text>{cell().day}</text>
                          </box>
                        </box>
                      );
                    }}
                  </For>
                </row>
              )}
            </For>
          </column>
        </column>
      </column>
    </scroll>
  );
}
