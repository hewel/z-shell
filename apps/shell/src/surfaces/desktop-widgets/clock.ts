import { createDelay, createEffect, createSignal, onCleanup } from "@hewel/zgui";

/** Sample wall time rather than accumulating ticks across sleep or clock changes. */
export function useWidgetClock(period: () => number | false) {
  const [now, setNow] = createSignal(Date.now());
  const delay = createDelay();
  onCleanup(delay.cancel);
  createEffect(period, (ms) => {
    delay.cancel();
    if (!ms) return;
    function tick() {
      const time = Date.now();
      setNow(time);
      if (ms) delay.schedule(ms - (time % ms), tick);
    }
    tick();
  });
  return now;
}

export function isoWeek(date: Date): number {
  // Work from the local calendar date in UTC so DST cannot alter week arithmetic.
  const thursday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7));
  const dayOfYear = (thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000;
  return Math.floor(dayOfYear / 7) + 1;
}

export function utcOffset(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return `UTC${offset < 0 ? "−" : "+"}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}
