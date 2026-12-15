import { createSignal } from "@hewel/zgui";
import { TABLER_ICON_PATHS } from "@z-shell/sdk";
import { resolveIconStrokeWidthPx, SHELL_ROSETTE_PATH } from "../shapes.ts";

export interface ShellIconDefinition {
  readonly viewBox: string;
  readonly d: string;
  readonly expressiveFilledOnly?: boolean;
}
export const SHELL_ICON_PATHS = {
  shellEmblem: { viewBox: "0 0 64 64", d: SHELL_ROSETTE_PATH, expressiveFilledOnly: true },
  ...TABLER_ICON_PATHS,
} as const satisfies Readonly<Record<string, ShellIconDefinition>>;
export type ShellIconName = keyof typeof SHELL_ICON_PATHS;

export const [activeIconPack, setActiveIconPack] = createSignal("tabler");

export function iconStrokeWidthPx(size: number, strokeWidth = 2, pack = activeIconPack()) {
  return resolveIconStrokeWidthPx(size, strokeWidth * (pack === "nothing" ? 0.88 : 1));
}

// Round caps turn the short segments into indicator dots on the 24-unit grid.
const glyph = (d: string): ShellIconDefinition => ({ viewBox: "0 0 24 24", d });
const speaker = "M4 9H8L12 5V19L8 15H4Z";
const battery = "M3 6H18V18H3ZM21 10V14";
const bell = "M4 17H20L18 14V9A6 6 0 0 0 6 9V14ZM11 21H13";
const sparkle = "M10 5Q10 13 3 13Q10 13 10 21Q10 13 17 13Q10 13 10 5Z";
const nothing: Partial<Record<ShellIconName, ShellIconDefinition>> = {
  wifi: glyph("M3 8C8 3 16 3 21 8M6 12Q12 6 18 12M9 16Q12 13 15 16M12 20h.1"),
  wifiOff: glyph("M3 3L21 21M3 8L5 6M10 5Q16 4 21 8M6 12L8 10M14 10L18 12M9 16L11 15M12 20h.1"),
  bluetooth: glyph("M5 6L17 18L12 21V3L17 6L5 18M20 12h.1"),
  bluetoothOff: glyph("M3 3L21 21M12 7V3L17 6L15 8M12 13V21L17 18M5 18L10 13"),
  volumeHigh: glyph(`${speaker}M16 9V15M20 6V18`),
  volumeLow: glyph(`${speaker}M17 10V14`),
  volumeMute: glyph(`${speaker}M16 10L21 15M16 15L21 10`),
  brightness: glyph(
    "M7 12A5 5 0 1 0 17 12A5 5 0 1 0 7 12M12 3h.1M12 21h.1M3 12h.1M21 12h.1M6 6h.1M6 18h.1M18 6h.1M18 18h.1",
  ),
  battery: glyph(`${battery}M6 10V14M10 10V14`),
  batteryCharging: glyph(`${battery}M12 9L9 12H13L10 15`),
  coffee: glyph(
    "M3 8H17V15A5 5 0 0 1 12 20H8A5 5 0 0 1 3 15ZM17 9H18A3 3 0 0 1 18 15H17M6 4h.1M10 4h.1M14 4h.1",
  ),
  bolt: glyph("M14 3L4 14H11L10 21L20 10H13Z"),
  image: glyph("M3 3H21V21H3ZM3 17L10 10L17 17M15 15L18 12L21 15M16 7h.1"),
  wallpaper: glyph("M3 5H21V19H3ZM3 17L10 10L19 19M16 9h.1"),
  copy: glyph("M8 7H20V21H8ZM4 16V3H16M12 11h.1M12 15H16"),
  bell: glyph(bell),
  bellOff: glyph(`${bell}M3 3L21 21`),
  sleep: glyph("M10 4A8.5 8.5 0 1 0 20 14A8.5 8.5 0 0 1 10 4ZM17 5h.1M20 9h.1"),
  settings: glyph(
    "M4 7H8M14 7H20M4 17H10M16 17H20M8 7A3 3 0 1 0 14 7A3 3 0 1 0 8 7M10 17A3 3 0 1 0 16 17A3 3 0 1 0 10 17",
  ),
  power: glyph("M12 3V11M6 7A8 8 0 1 0 18 7M12 16h.1"),
  lock: glyph("M5 10H19V21H5ZM8 10V7A4 4 0 0 1 16 7V10M12 15h.1"),
  play: glyph("M6 3L21 12L6 21Z"),
  pause: glyph("M6 4H9V20H6ZM15 4H18V20H15Z"),
  skipNext: glyph("M4 4L16 12L4 20ZM20 4V20"),
  skipPrev: glyph("M20 4L8 12L20 20ZM4 4V20"),
  cpu: glyph(
    "M6 6H18V18H6ZM9 3V6M15 3V6M9 18V21M15 18V21M3 9H6M3 15H6M18 9H21M18 15H21M10 10H14V14H10Z",
  ),
  pulse: glyph("M3 12H6L9 4L14 20L17 12H21"),
  thermometer: glyph("M9 12V6A3 3 0 0 1 15 6V12A5 5 0 1 1 9 12M12 17h.1M19 5h1M19 9h1"),
  calendar: glyph("M3 5H21V21H3ZM3 10H21M8 3V7M16 3V7M8 15h.1M12 15h.1"),
  clock: glyph("M3 12A9 9 0 1 0 21 12A9 9 0 1 0 3 12M12 6V12H17M12 19h.1"),
  autoAwesome: glyph(`${sparkle}M18 3V9M15 6H21M20 18h.1`),
  search: glyph("M3 10A7 7 0 1 0 17 10A7 7 0 1 0 3 10M15 15L21 21M7 10h.1"),
};

export function resolveIcon(name: ShellIconName, pack = activeIconPack()): ShellIconDefinition {
  return (pack === "nothing" ? nothing[name] : undefined) ?? SHELL_ICON_PATHS[name];
}
