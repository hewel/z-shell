import { resolvePolarity, type ResolvedShellAppearance } from "../../appearance/appearance.ts";
import { resolveBentoSafeInset } from "../../bento/grid.ts";
import type {
  ClockFacePropsV1,
  ClockTimeV1,
  FaceAppearanceV1,
  FaceBoxV1,
  Readout,
} from "../../faces/contracts.ts";
import {
  formatBarClock,
  formatFullDate,
  formatMonthYear,
  type BentoTilePolarity,
  type BentoTileShape,
  type LogicalSize,
  type SystemPowerSnapshot,
} from "../../topics.ts";
import { isoWeek, utcOffset } from "./clock.ts";

export const defaultLock = {
  clock_face: "minimal",
  clock_align: "center",
  clock_weight: "regular",
  widgets: ["date", "battery", "media"],
} as const;

export function faceBox(
  tile: { w: number; h: number; shape: BentoTileShape },
  { width, height }: LogicalSize,
): FaceBoxV1 {
  return {
    width,
    height,
    cols: tile.w,
    rows: tile.h,
    shape: tile.shape,
    safeInset: resolveBentoSafeInset(tile.shape, width, height),
  };
}
export function faceAppearance(
  appearance: ResolvedShellAppearance,
  polarity: BentoTilePolarity,
): FaceAppearanceV1 {
  return {
    appearance,
    dark: appearance.dark,
    polarity: resolvePolarity(polarity, appearance),
    motion: appearance.motionFor("control.press"),
  };
}
export function clockTime(ms: number, format: ClockFacePropsV1["format"]): ClockTimeV1 {
  const date = new Date(ms);
  const formattedDate = formatFullDate(ms);
  const weekday = formattedDate.slice(0, formattedDate.indexOf(","));
  const month = formatMonthYear(date.getFullYear(), date.getMonth()).split(" ")[0]!;
  return {
    hours: date.getHours(),
    minutes: date.getMinutes(),
    seconds: date.getSeconds(),
    day: date.getDate(),
    year: date.getFullYear(),
    month,
    monthShort: month.slice(0, 3),
    weekday,
    weekdayShort: weekday.slice(0, 3),
    weekNumber: isoWeek(date),
    timezoneLabel: utcOffset(date),
    formattedDate,
    formattedTime: formatBarClock(ms, {
      clock24h: format.use24Hour,
      clockSeconds: format.showSeconds,
    }).time,
  };
}
export function batteryReadout(power: SystemPowerSnapshot | undefined): Readout<"battery.v1"> {
  const b = power?.battery;
  const state = b?.state ?? "unknown";
  return {
    kind: "battery.v1",
    status: b?.percentage == null ? "unavailable" : "ready",
    percent: b?.percentage ?? 0,
    charging: state === "charging",
    stateLabel: state[0]!.toUpperCase() + state.slice(1).replace("_", " "),
    ...(b?.energy_rate_watts != null ? { watts: b.energy_rate_watts } : {}),
  };
}
