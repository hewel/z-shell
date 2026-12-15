import type { CanvasRgba } from "@hewel/zgui";
import {
  resolveMotionIntent,
  resolveMotionScheme,
  type MotionIntent,
  type ResolvedMotionV1,
} from "@z-shell/sdk/zgui";
import { SHELL_ROSETTE_PATH } from "../shapes.ts";
import { SHELL_DEFAULT_SCHEME, type ThemeTopicSnapshot } from "../theme.ts";
import type {
  BentoTilePolarity,
  BentoTileShape,
  MotionProfile,
  MotionScheme,
  PublicSettingsSummary,
  ShapeRecipe,
} from "../topics.ts";

const colors = ["surface", "ink", "mutedInk", "accent", "accentInk", "border", "scrim"] as const;
type ColorRole = (typeof colors)[number];
type Palette = Readonly<Record<ColorRole, string>>;
export interface ResolvedPolarity extends Palette {
  readonly canvas: Readonly<Record<ColorRole, CanvasRgba>>;
}

export interface ResolvedShellAppearance {
  readonly dark: boolean;
  readonly backdropBlur: boolean;
  readonly typography: Readonly<
    Record<"sans" | "mono" | "display" | "displayNumeric" | "dot" | "serif", string>
  >;
  readonly shapes: { readonly default: ShapeRecipe; readonly avatar: ShapeRecipe };
  readonly polarities: Readonly<Record<Exclude<BentoTilePolarity, "auto">, ResolvedPolarity>>;
  readonly auto: ResolvedPolarity;
  readonly iconPack: string;
  readonly motionProfile: MotionProfile;
  readonly motionScheme: MotionScheme;
  readonly motionFor: (intent: MotionIntent) => ResolvedMotionV1;
}

// Recipes use #RRGGBB[AA] throughout, so Canvas and CSS round alpha identically.
function palette(values: Palette): ResolvedPolarity {
  const canvas = {} as Record<ColorRole, CanvasRgba>;
  for (const role of colors) {
    const hex = values[role];
    const rgb = Number.parseInt(hex.slice(1, 7), 16);
    canvas[role] = [
      rgb >> 16,
      (rgb >> 8) & 255,
      rgb & 255,
      hex.length === 9 ? Number.parseInt(hex.slice(7), 16) : 255,
    ];
  }
  return { ...values, canvas };
}
const red = "#d71921";
const common = { accent: red, accentInk: "#ffffff", scrim: "#00000080" };
const paper = palette({
  ...common,
  surface: "#f3f3f5",
  ink: "#0e0e10",
  mutedInk: "#5a5a63",
  border: "#0e0e101f",
});
const ink = palette({
  ...common,
  surface: "#0c0c0d",
  ink: "#f5f5f7",
  mutedInk: "#9a9aa2",
  border: "#ffffff24",
});
const signal = palette({
  ...common,
  surface: red,
  ink: "#ffffff",
  mutedInk: "#fff5f5",
  accent: "#ffffff",
  accentInk: red,
  border: "#ffffff40",
});
const image = palette({
  ...common,
  surface: "#141416",
  ink: "#ffffff",
  mutedInk: "#eeeeef",
  border: "#ffffff30",
  scrim: "#000000c0",
});

export function resolvePolarity(
  polarity: BentoTilePolarity,
  appearance: ResolvedShellAppearance,
): ResolvedPolarity {
  return polarity === "auto" ? appearance.auto : appearance.polarities[polarity];
}

function shapeStyle(radius: string, cornerShape = "none", rosette = false) {
  return { radius, cornerShape, rosette, path: rosette ? SHELL_ROSETTE_PATH : null } as const;
}
const styles = {
  expressive: shapeStyle("var(--radius-card)", "superellipse(2.83)", true),
  circle: shapeStyle("50%"),
  pill: shapeStyle("var(--radius-pill)"),
  squircle: shapeStyle("30%", "superellipse(4)"),
  rounded: shapeStyle("var(--radius-tile)"),
  sharp: shapeStyle("0px"),
  cutout: shapeStyle("0px"),
};
export function resolveShapeStyle(shape: ShapeRecipe | BentoTileShape) {
  return styles[shape];
}

// Only family lists belong here, never arbitrary CSS declarations or functions.
const familyList =
  /^(?:[\p{L}\p{N} _-]+|"[\p{L}\p{N} _-]+"|'[\p{L}\p{N} _-]+')(?:\s*,\s*(?:[\p{L}\p{N} _-]+|"[\p{L}\p{N} _-]+"|'[\p{L}\p{N} _-]+'))*$/u;
function family(value: string | null | undefined, fallback: string) {
  const name = value?.trim();
  return name && familyList.test(name) ? name : fallback;
}

function chromatic(hex: string) {
  const rgb = Number.parseInt(hex.slice(1), 16);
  const r = rgb >> 16,
    g = (rgb >> 8) & 255,
    b = rgb & 255;
  return Math.max(r, g, b) - Math.min(r, g, b) > 16;
}

export function resolveShellAppearance(input: {
  readonly theme?: ThemeTopicSnapshot | undefined;
  readonly settings?: { readonly theme: Partial<PublicSettingsSummary["theme"]> } | undefined;
  readonly dark: boolean;
  readonly backdropBlur: boolean;
  readonly reducedMotion: boolean;
}): ResolvedShellAppearance {
  const { theme, dark, backdropBlur } = input;
  const active = theme?.user_theme;
  const user = input.settings?.theme;
  const fonts = active?.typography;
  const motionProfile = user?.motion_profile ?? active?.motion_profile ?? "expressive";
  const motionScheme = resolveMotionScheme(user?.motion_scheme, input.reducedMotion);
  const shape = user?.shape_recipe ?? active?.shapes?.default ?? "expressive";
  const role = (key: keyof typeof SHELL_DEFAULT_SCHEME) => {
    const color = theme?.scheme?.[key];
    return color && /^#[\da-f]{6}$/i.test(color) ? color : SHELL_DEFAULT_SCHEME[key];
  };
  const primary = role("primary");
  const signalAccent = !chromatic(primary) && chromatic(role("tertiary"));
  const automatic = {
    surface: role("surface"),
    ink: role("on_surface"),
    mutedInk: role("on_surface_variant"),
    accent: signalAccent ? role("tertiary") : primary,
    accentInk: role(signalAccent ? "on_tertiary" : "on_primary"),
    border: role("outline_variant"),
    scrim: `${role("scrim")}99`,
  };
  const glass = palette({
    ...automatic,
    surface: automatic.surface + (backdropBlur ? "e0" : ""),
    border: automatic.ink + (dark ? "30" : "24"),
  });
  return {
    dark,
    backdropBlur,
    typography: {
      sans: family(fonts?.sans, '"Roboto Flex", sans-serif'),
      mono: family(fonts?.mono, '"JetBrains Mono", monospace'),
      display: family(fonts?.display, "var(--font-sans)"),
      displayNumeric: family(fonts?.display_numeric, "var(--font-mono)"),
      dot: family(fonts?.dot, '"Doto", "JetBrains Mono", monospace'),
      serif: family(fonts?.serif, '"Instrument Serif", serif'),
    },
    shapes: { default: shape, avatar: user?.shape_recipe ?? active?.shapes?.avatar ?? shape },
    auto: palette(automatic),
    polarities: { paper, ink, signal, glass, image },
    iconPack: user?.icon_pack ?? active?.icon_pack ?? "tabler",
    motionProfile,
    motionScheme,
    motionFor: (intent) => resolveMotionIntent(intent, motionProfile, motionScheme),
  };
}
