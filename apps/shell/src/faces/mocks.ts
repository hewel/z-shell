import { resolveShellAppearance, resolvePolarity } from "../appearance/appearance.ts";
import { measureBentoBox, resolveBentoSafeInset } from "../bento/grid.ts";
import type { BentoTilePolarity, BentoTileShape } from "../topics.ts";
import type {
  ClockFacePropsV1,
  ClockTimeV1,
  ControlTilePropsV1,
  FaceAppearanceV1,
  FaceBoxV1,
  MediaFacePropsV1,
  Readout,
} from "./contracts.ts";

export function createMockFaceBox(
  cols = 2,
  rows = 2,
  shape: BentoTileShape = "rounded",
  unit = 96,
): FaceBoxV1 {
  const { width, height } = measureBentoBox(0, 0, cols, rows, {
    unit,
    gap: 8,
    columns: 4,
    rows: 2,
  });
  return {
    cols,
    rows,
    width,
    height,
    shape,
    safeInset: resolveBentoSafeInset(shape, width, height),
  };
}
export function createMockFaceAppearance(polarity: BentoTilePolarity = "ink"): FaceAppearanceV1 {
  const dark = polarity !== "paper";
  const appearance = resolveShellAppearance({ dark, backdropBlur: false, reducedMotion: false });
  return {
    dark,
    appearance,
    polarity: resolvePolarity(polarity, appearance),
    motion: appearance.motionFor("control.press"),
  };
}
export function createMockClockTime(): ClockTimeV1 {
  return {
    hours: 10,
    minutes: 10,
    seconds: 23,
    weekday: "Tuesday",
    weekdayShort: "Tue",
    day: 14,
    month: "November",
    monthShort: "Nov",
    year: 2023,
    weekNumber: 46,
    timezoneLabel: "UTC",
    formattedTime: "10:10",
    formattedDate: "Tuesday, November 14",
  };
}
export function createMockClockProps(overrides: Partial<ClockFacePropsV1> = {}): ClockFacePropsV1 {
  return {
    time: createMockClockTime(),
    format: { use24Hour: true, showSeconds: true },
    box: createMockFaceBox(),
    appearance: createMockFaceAppearance(),
    ...overrides,
  };
}
const previewAction = () => undefined;
export function createMockControlTileProps(
  overrides: Partial<ControlTilePropsV1> = {},
): ControlTilePropsV1 {
  return {
    id: "wifi",
    label: "Wi-Fi",
    detail: "Studio",
    icon: "wifi",
    state: "on",
    pending: false,
    expanded: false,
    expandable: true,
    onToggle: previewAction,
    onExpand: previewAction,
    box: createMockFaceBox(2, 1, "pill"),
    appearance: createMockFaceAppearance(),
    ...overrides,
  };
}
export function createMockWeatherReadout(): Readout<"weather.v1"> {
  return {
    kind: "weather.v1",
    status: "ready",
    temperatureC: 18,
    condition: "Overcast",
    location: "London",
    highC: 20,
    lowC: 12,
  };
}
export function createMockBatteryReadout(): Readout<"battery.v1"> {
  return {
    kind: "battery.v1",
    status: "ready",
    percent: 72,
    charging: true,
    stateLabel: "Charging",
    timeRemaining: "32 min",
    watts: 18,
  };
}
export function createMockTelemetryReadout(): Readout<"telemetry.v1"> {
  return {
    kind: "telemetry.v1",
    status: "ready",
    cpuPercent: 34,
    memPercent: 62,
    tempC: 48,
    history: [20, 35, 44, 19, 25, 65, 88, 61, 42, 30, 53, 34].map((cpu, i) => ({
      cpu,
      mem: 51 + i,
    })),
  };
}
export function createMockCalendarReadout(): Readout<"calendar.v1"> {
  return {
    kind: "calendar.v1",
    year: 2023,
    monthLabel: "November",
    day: 14,
    weekdayShort: "Tue",
    weekdayLong: "Tuesday",
    nextEvent: "Design review",
    days: Array.from({ length: 35 }, (_, i) => {
      const day = i - 1;
      return {
        day: day < 1 ? day + 31 : day > 30 ? day - 30 : day,
        outside: day < 1 || day > 30,
        isToday: day === 14,
      };
    }),
  };
}
export function createMockStickerReadout(imageSrc?: string): Readout<"sticker.v1"> {
  return {
    kind: "sticker.v1",
    isCutout: true,
    ...(imageSrc ? { status: "ready", imageSrc, caption: "Studio" } : { status: "empty" }),
  };
}
export function createMockMediaProps(overrides: Partial<MediaFacePropsV1> = {}): MediaFacePropsV1 {
  return {
    status: "playing",
    title: "Daylight",
    artist: "North Loop",
    album: "Signals",
    positionSec: 84,
    durationSec: 210,
    canPrevious: true,
    canPlayPause: true,
    canNext: true,
    onPrevious: previewAction,
    onNext: previewAction,
    onPlayPause: previewAction,
    box: createMockFaceBox(),
    appearance: createMockFaceAppearance(),
    ...overrides,
  };
}
