import type { NativeChild } from "@hewel/zgui";
import type { ResolvedMotionV1 } from "@z-shell/sdk/zgui";
import type { ResolvedPolarity, ResolvedShellAppearance } from "../appearance/appearance.ts";
import type { ShellIconName } from "../appearance/icon-packs.ts";
import type { BentoSpan } from "../bento/grid.ts";
import type {
  BentoTileShape,
  LockClockAlign,
  LockClockWeight,
  QuickSettingsTileId,
} from "../topics.ts";

export interface FaceBoxV1 {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly shape: BentoTileShape;
  readonly safeInset: number;
}
export interface FaceAppearanceV1 {
  readonly dark: boolean;
  readonly polarity: ResolvedPolarity;
  readonly appearance: ResolvedShellAppearance;
  readonly motion: ResolvedMotionV1;
}
interface FaceFrame {
  readonly box: FaceBoxV1;
  readonly appearance: FaceAppearanceV1;
}
export interface ClockTimeV1 {
  readonly hours: number;
  readonly minutes: number;
  readonly seconds: number;
  readonly weekday: string;
  readonly weekdayShort: string;
  readonly day: number;
  readonly month: string;
  readonly monthShort: string;
  readonly year: number;
  readonly weekNumber: number;
  readonly timezoneLabel: string;
  readonly formattedTime: string;
  readonly formattedDate: string;
}
export interface ClockFacePropsV1 extends FaceFrame {
  readonly time: ClockTimeV1;
  readonly format: { readonly use24Hour: boolean; readonly showSeconds: boolean };
  readonly align?: LockClockAlign;
  readonly weight?: LockClockWeight;
}
export interface ControlTilePropsV1 extends FaceFrame {
  readonly id: QuickSettingsTileId;
  readonly label: string;
  readonly detail?: string;
  readonly icon: ShellIconName;
  readonly state: "on" | "off" | "mixed" | "unavailable";
  readonly pending: boolean;
  readonly expandable: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onExpand?: () => void;
}
export type ReadoutDataV1 =
  | Readonly<{
      kind: "weather.v1";
      status: "ready" | "unavailable" | "stale";
      temperatureC?: number;
      condition?: string;
      location?: string;
      icon?: ShellIconName;
      highC?: number;
      lowC?: number;
    }>
  | Readonly<{
      kind: "battery.v1";
      status: "ready" | "unavailable";
      percent: number;
      charging: boolean;
      stateLabel: string;
      timeRemaining?: string;
      watts?: number;
    }>
  | Readonly<{
      kind: "telemetry.v1";
      status: "ready" | "loading" | "unavailable";
      cpuPercent: number;
      memPercent: number;
      gpuPercent?: number;
      tempC?: number;
      netDownLabel?: string;
      netUpLabel?: string;
      diskLabel?: string;
      history: readonly { readonly cpu: number; readonly mem: number }[];
    }>
  | Readonly<{
      kind: "calendar.v1";
      year: number;
      monthLabel: string;
      day: number;
      weekdayShort: string;
      weekdayLong: string;
      days: readonly {
        readonly day: number;
        readonly isToday: boolean;
        readonly outside: boolean;
      }[];
      nextEvent?: string;
    }>
  | Readonly<{
      kind: "sticker.v1";
      status: "ready" | "empty" | "loading" | "error";
      imageSrc?: string;
      caption?: string;
      isCutout: boolean;
    }>
  | Readonly<{
      kind: "simple.v1";
      status: "ready" | "unavailable" | "empty";
      title: string;
      value: string;
      subtitle?: string;
      icon?: ShellIconName;
      active?: boolean;
    }>;
export type Readout<K extends ReadoutDataV1["kind"]> = Extract<ReadoutDataV1, { kind: K }>;

/** A clock source can supply the date card without a separate calendar provider. */
export function calendarFromClock(time: ClockTimeV1): Readout<"calendar.v1"> {
  return {
    kind: "calendar.v1",
    year: time.year,
    monthLabel: time.month,
    day: time.day,
    weekdayShort: time.weekdayShort,
    weekdayLong: time.weekday,
    days: [],
  };
}
export interface ReadoutFacePropsV1 extends FaceFrame {
  readonly data: ReadoutDataV1;
  readonly onAction?: () => void;
}
export interface MediaFacePropsV1 extends FaceFrame {
  readonly status: "playing" | "paused" | "empty";
  readonly title: string;
  readonly artist: string;
  readonly album?: string;
  readonly coverSrc?: string;
  readonly positionSec: number;
  readonly durationSec: number;
  readonly canPrevious: boolean;
  readonly canPlayPause: boolean;
  readonly canNext: boolean;
  readonly onPrevious: () => void;
  readonly onPlayPause: () => void;
  readonly onNext: () => void;
  readonly onSeek?: (ratio: number) => void;
}
export interface FacePropsMap {
  clock: ClockFacePropsV1;
  "control.tile": ControlTilePropsV1;
  readout: ReadoutFacePropsV1;
  media: MediaFacePropsV1;
}
export type FaceSlot = keyof FacePropsMap;
export interface FaceDefinition<S extends FaceSlot> {
  readonly id: string;
  readonly slot: S;
  readonly label: string;
  readonly designSystem: "material" | "nothing" | "builtin";
  readonly supportedSpans: readonly BentoSpan[];
  readonly render: (props: FacePropsMap[S]) => NativeChild;
}
