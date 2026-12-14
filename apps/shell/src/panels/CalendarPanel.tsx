import { Button, For, Transition, createDelay, createMemo, createSignal, cx } from "@hewel/zgui";
import { ShellIcon } from "../icons.tsx";
import { M3_DURATIONS } from "../motion.ts";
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
  const [month, setMonth] = createSignal(initialDate.getFullYear() * 12 + initialDate.getMonth());
  const [direction, setDirection] = createSignal<"left" | "right">("left");
  const clock = createMemo(() => formatBarClock(nowMs(), { clock24h: true, clockSeconds: true }));
  const midnight = createMemo(() => new Date(nowMs()).setHours(0, 0, 0, 0));
  const today = createMemo(() => new Date(midnight()));

  const clockDelay = createDelay();
  const tick = () => {
    const now = Date.now();
    setNowMs(now);
    clockDelay.schedule(1_000 - (now % 1_000), tick);
  };
  clockDelay.schedule(1_000 - (initialNow % 1_000), tick);

  function goToMonth(next: number) {
    setDirection(next < month() ? "right" : "left");
    setMonth(next);
  }

  return (
    <scroll
      testId="panel-calendar"
      role="scrollView"
      ariaLabel="Calendar"
      class={cx("zs-calendar-panel", styles.panel)}
    >
      <column class={styles.body}>
        <column class={styles.clockCol}>
          <row class={cx("zs-calendar-clock", styles.clockRow)}>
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
              {formatMonthYear(Math.floor(month() / 12), month() % 12)}
            </text>
            <Button
              testId="cal-today"
              class={cx(styles.pill, styles.todayBtn)}
              onClick={() => goToMonth(today().getFullYear() * 12 + today().getMonth())}
            >
              <text>Today</text>
            </Button>
            <Button
              testId="cal-prev-month"
              ariaLabel="Previous month"
              class={cx(styles.pill, styles.iconBtn)}
              onClick={() => goToMonth(month() - 1)}
            >
              <ShellIcon name="chevronLeft" size={14} />
            </Button>
            <Button
              testId="cal-next-month"
              ariaLabel="Next month"
              class={cx(styles.pill, styles.iconBtn)}
              onClick={() => goToMonth(month() + 1)}
            >
              <ShellIcon name="chevronRight" size={14} />
            </Button>
          </row>
          <column class={cx("zs-calendar-grid", styles.calendarGrid)}>
            <row>
              <For each={weekdays} keyed={false}>
                {(day) => (
                  <box class={styles.gridCell}>
                    <text class={styles.weekdayLabel}>{day()}</text>
                  </box>
                )}
              </For>
            </row>
            <Transition
              value={month()}
              mode="slide"
              direction={direction()}
              duration={M3_DURATIONS.short3}
              layout={false}
              class={styles.monthSlot}
            >
              {(value) => {
                const grid = createMemo(() =>
                  buildMonthCalendarGrid(Math.floor(value / 12), value % 12, {
                    year: today().getFullYear(),
                    month: today().getMonth() + 1,
                    day: today().getDate(),
                  }),
                );
                return (
                  <column class={cx("zs-calendar-grid", styles.calendarGrid)}>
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
                                    class={cx("zs-calendar-day", styles.dayBadge)}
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
                );
              }}
            </Transition>
          </column>
        </column>
      </column>
    </scroll>
  );
}
