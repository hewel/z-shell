import { expect, test } from "bun:test";
import { TABLER_ICON_PATHS } from "@z-shell/sdk";
import { mediaDomainFromCommand, resolveMotionIntent, type MotionIntent } from "@z-shell/sdk/zgui";
import {
  iconStrokeWidthPx,
  resolveShellAppearance,
  resolvePolarity,
  resolveShapeStyle,
  resolveIcon,
  setActiveIconPack,
} from "../src/appearance/index.ts";
import {
  buildThemeStylesheet,
  SHELL_DEFAULT_SCHEME,
  type ThemeTopicSnapshot,
} from "../src/theme.ts";
import { SHELL_ROSETTE_PATH } from "../src/shapes.ts";

const base = { dark: true, backdropBlur: false, reducedMotion: false };
const theme: ThemeTopicSnapshot = {
  dark: true,
  scheme: { ...SHELL_DEFAULT_SCHEME, surface: "#112233", on_surface: "#eeeeee" },
  user_theme: {
    id: "ink",
    name: "Ink",
    source: "user",
    palette_mode: "adaptive",
    mode_coerced: false,
    revision: 1,
    css_bytes: 0,
    css_sha256: "",
    warnings: [],
    icon_pack: "nothing",
    motion_profile: "mechanical",
    shapes: { default: "squircle", avatar: "circle" },
    typography: {
      sans: "Example Sans",
      mono: null,
      display: "Instrument Serif",
      display_numeric: "Doto",
      dot: null,
      serif: null,
    },
    defaults_backdrop_blur: true,
    has_preset: true,
    assets: {},
  },
};

test("metadata overrides defaults without applying presets; explicit settings and accessibility win", () => {
  const defaults = resolveShellAppearance(base);
  expect(defaults.iconPack).toBe("tabler");
  expect(resolveShapeStyle(defaults.shapes.avatar).path).toBe(SHELL_ROSETTE_PATH);
  const active = resolveShellAppearance({ ...base, theme });
  expect(active.iconPack).toBe("nothing");
  expect(active.motionProfile).toBe("mechanical");
  expect(active.shapes).toEqual({ default: "squircle", avatar: "circle" });
  expect(active.backdropBlur).toBe(false);
  expect(resolveShapeStyle(active.shapes.avatar).rosette).toBe(false);
  const css = buildThemeStylesheet(theme.scheme, true, false, active);
  expect(css).toContain("--font-display-numeric: Doto;");
  expect(css).toContain("--font-display: Instrument Serif;");
  expect(css).toContain('--font-serif: "Instrument Serif", serif;');
  expect(css).toContain("--shape-avatar-radius: 50%;");
  expect(css).toContain(`--polarity-paper-muted: ${active.polarities.paper.mutedInk};`);
  const override = resolveShellAppearance({
    ...base,
    theme,
    settings: {
      theme: {
        motion_scheme: "expressive",
        motion_profile: "glass",
        shape_recipe: "sharp",
        icon_pack: "tabler",
      },
    },
    reducedMotion: true,
  });
  expect(override.iconPack).toBe("tabler");
  expect(override.shapes).toEqual({ default: "sharp", avatar: "sharp" });
  expect(override.motionProfile).toBe("glass");
  expect(override.motionFor("panel.enter").spatial).toBe(false);
  expect(mediaDomainFromCommand("theme.fetch-blob")).toBe("theme_assets");
});

test("automatic polarity follows the scheme; opposite cards and image protection retain independent 8-bit channels", () => {
  const active = resolveShellAppearance({ ...base, theme, backdropBlur: true });
  expect(resolvePolarity("auto", active).canvas.surface).toEqual([17, 34, 51, 255]);
  expect(resolvePolarity("auto", active).ink).toBe(theme.scheme.on_surface);
  const { paper, ink, glass, image, signal } = active.polarities;
  expect(paper.canvas.surface[0]).toBeGreaterThan(ink.canvas.surface[0]);
  expect(signal.canvas.surface).toEqual([215, 25, 33, 255]);
  expect(glass.canvas.surface[3]).toBeLessThan(255);
  expect(resolveShellAppearance(base).polarities.glass.canvas.surface[3]).toBe(255);
  expect(image.canvas.scrim[3]).toBeGreaterThan(170);
});

test("outline strokes scale with icon size and pack, including small bar glyphs", () => {
  for (const size of [10, 14, 15, 20, 24, 32]) {
    const tabler = Number.parseFloat(iconStrokeWidthPx(size, 2, "tabler"));
    const nothing = Number.parseFloat(iconStrokeWidthPx(size, 2, "nothing"));
    expect(tabler).toBeCloseTo(size / 12, 3);
    expect(nothing).toBeCloseTo((size * 1.76) / 24, 3);
    if (size === 15) expect(nothing).toBeLessThanOrEqual(1.15);
  }
});

test("automatic signals use a chromatic tertiary only for neutral primaries", () => {
  const auto = (primary: string, tertiary = "#d71921") =>
    resolveShellAppearance({
      ...base,
      theme: { ...theme, scheme: { ...theme.scheme, primary, tertiary, on_tertiary: "#ffffff" } },
    }).auto;
  for (const primary of ["#ffffff", "#000000", "#101020"]) {
    expect(auto(primary).canvas.accent).toEqual([215, 25, 33, 255]);
    expect(auto(primary).accentInk).toBe("#ffffff");
  }
  expect(auto("#101021").accent).toBe("#101021");
  expect(auto("#ffffff", "#101020").accent).toBe("#ffffff");
  expect(resolveShellAppearance(base).auto.accent).toBe(SHELL_DEFAULT_SCHEME.primary);
});

test("pack changes affect overridden icons only and revert cleanly", () => {
  try {
    setActiveIconPack("nothing");
    expect(resolveIcon("wifi").d).not.toBe(TABLER_ICON_PATHS.wifi.d);
    expect(resolveIcon("terminal")).toBe(TABLER_ICON_PATHS.terminal);
    expect(resolveIcon("wifi", "unknown")).toBe(TABLER_ICON_PATHS.wifi);
  } finally {
    setActiveIconPack("tabler");
  }
  expect(resolveIcon("wifi")).toBe(TABLER_ICON_PATHS.wifi);
});

test("every motion profile reduces to opacity only across all intents", () => {
  const intents: MotionIntent[] = [
    "control.press",
    "control.toggle",
    "panel.enter",
    "panel.exit",
    "surface.morph",
    "selection.move",
    "layout.reflow",
  ];
  for (const intent of intents) {
    const click = resolveMotionIntent(intent, "mechanical", "expressive");
    const fluid = resolveMotionIntent(intent, "glass", "expressive");
    expect(click.spring!.stiffness).toBeGreaterThan(fluid.spring!.stiffness);
    expect(click.spring!.dampingRatio).toBeGreaterThanOrEqual(1);
    expect(resolveMotionIntent(intent, "retro", "standard").durationMs).toBeLessThan(
      click.durationMs,
    );
    for (const profile of ["expressive", "mechanical", "glass", "retro"] as const) {
      const motion = resolveMotionIntent(intent, profile, "reduced");
      expect(motion.spatial).toBe(false);
      expect(motion.spring).toBeNull();
      expect(motion.durationMs).toBeLessThanOrEqual(120);
    }
  }
});
