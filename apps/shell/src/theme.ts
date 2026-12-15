import {
  createEffect,
  getBackgroundBlurSupported,
  getSessionGeneration,
  mountShellStylesheet,
  onCleanup,
  runWithOwner,
  type Accessor,
} from "@hewel/zgui";
import type { MediaRef } from "@z-shell/sdk";
import { resolveShapeStyle, type ResolvedShellAppearance } from "./appearance/appearance.ts";
import type {
  BentoTilePlacement,
  DesktopWidgetsLayoutMode,
  LockClockAlign,
  LockClockFace,
  LockClockWeight,
  LockWidgetSlot,
  MotionProfile,
  QuickSettingsBentoTile,
  QuickSettingsLayoutMode,
  ShapeRecipe,
} from "./topics.ts";
import { SHELL_MOTION_CSS } from "./motion.ts";
import type { ShellStore } from "./store.ts";

export const SHELL_DEFAULT_SCHEME = Object.freeze({
  surface: "#111318",
  surface_dim: "#111318",
  surface_bright: "#37393E",
  surface_container_lowest: "#0C0E13",
  surface_container_low: "#191C20",
  surface_container: "#1D2024",
  surface_container_high: "#272A2F",
  surface_container_highest: "#32353A",
  on_surface: "#E2E2E9",
  on_surface_variant: "#C3C6CF",
  inverse_surface: "#E2E2E9",
  inverse_on_surface: "#2E3036",
  outline: "#8D9199",
  outline_variant: "#43474E",
  scrim: "#000000",
  primary: "#A6C8FF",
  on_primary: "#08305F",
  primary_container: "#254777",
  on_primary_container: "#D4E3FF",
  secondary: "#BCC7DC",
  on_secondary: "#263141",
  secondary_container: "#3C4759",
  on_secondary_container: "#D6E3F8",
  tertiary: "#D8BDE4",
  on_tertiary: "#3C2947",
  tertiary_container: "#533F5F",
  on_tertiary_container: "#F5D9FF",
  error: "#FFB4AB",
  on_error: "#690005",
  error_container: "#93000A",
  on_error_container: "#FFDAD6",
});

export const THEME_SEED_SWATCHES = [
  "#7C5CFC",
  "#1A73E8",
  "#00897B",
  "#2E7D32",
  "#B78103",
  "#D84315",
  "#C2185B",
  "#6E737D",
] as const;

export type ThemeColorScheme = Readonly<Record<keyof typeof SHELL_DEFAULT_SCHEME, string>>;

export type ThemeTypography = Readonly<
  Record<"sans" | "mono" | "display" | "display_numeric" | "dot" | "serif", string | null>
>;
export interface ThemeShapes {
  readonly default: ShapeRecipe | null;
  readonly avatar: ShapeRecipe | null;
}
export interface ThemePresetManifest {
  readonly backdrop_blur: boolean | null;
  readonly desktop_layout: DesktopWidgetsLayoutMode | null;
  readonly desktop_bento_items: readonly BentoTilePlacement[] | null;
  readonly quick_settings_layout: QuickSettingsLayoutMode | null;
  readonly quick_settings_tiles: readonly QuickSettingsBentoTile[] | null;
  readonly lock_clock_face: LockClockFace | null;
  readonly lock_clock_align: LockClockAlign | null;
  readonly lock_clock_weight: LockClockWeight | null;
  readonly lock_widgets: readonly LockWidgetSlot[] | null;
}
export interface ThemePresetPayload {
  readonly id: string;
  readonly name: string;
  readonly preset: ThemePresetManifest;
}

export interface ActiveUserThemeSnapshot {
  readonly id: string;
  readonly name: string;
  readonly source: "user" | "system";
  readonly palette_mode: "adaptive" | "seed" | "static";
  readonly mode_coerced: boolean;
  readonly revision: number;
  readonly css_sha256: string;
  readonly css_bytes: number;
  readonly warnings: readonly string[];
  readonly typography: ThemeTypography | null;
  readonly icon_pack: string | null;
  readonly motion_profile: MotionProfile | null;
  readonly shapes: ThemeShapes | null;
  readonly defaults_backdrop_blur: boolean | null;
  readonly has_preset: boolean;
  readonly assets: Readonly<Record<string, MediaRef>>;
}

export interface UserThemeSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly author: string | null;
  readonly version: string | null;
  readonly source: "user" | "system";
  readonly shadows_system: boolean;
  readonly has_preset: boolean;
  readonly modes: readonly ("dark" | "light")[];
  readonly palette_mode: "adaptive" | "seed" | "static";
  readonly preview_colors: readonly string[];
  readonly valid: boolean;
  readonly error: string | null;
}

export interface ThemeCatalogSnapshot {
  readonly themes: readonly UserThemeSummary[];
  readonly search_dirs: readonly string[];
}

export interface ThemeStylesheetPayload {
  readonly id: string;
  readonly revision: number;
  readonly css_sha256: string;
  readonly css: string;
}

export interface ThemeTopicSnapshot {
  readonly user_theme?: ActiveUserThemeSnapshot | null;
  readonly scheme: ThemeColorScheme;
  readonly dark: boolean;
  readonly variant?: string;
  readonly backend?: string;
  readonly last_error?: string | null;
}

export function shellThemeRootAttrs(
  theme: ThemeTopicSnapshot | undefined,
  backdropBlurEnabled: boolean,
) {
  return {
    "data-theme-mode": (theme?.dark ?? true) ? "dark" : "light",
    "data-user-theme": theme?.user_theme?.id ?? null,
    "data-backdrop-blur": backdropBlurEnabled ? "true" : "false",
  };
}

const hexColor = /^#[0-9a-fA-F]{6}$/;
const roles = (Object.keys(SHELL_DEFAULT_SCHEME) as (keyof ThemeColorScheme)[]).map((role) => ({
  role,
  property: `--color-${role.replaceAll("_", "-")}`,
  fallback: SHELL_DEFAULT_SCHEME[role],
}));

export const SHELL_ELEVATION_SHADOWS = Object.freeze({
  dark: Object.freeze({
    level1: "0 4px 12px rgba(0, 0, 0, 0.36)",
    level2: "0 10px 24px rgba(0, 0, 0, 0.45)",
    level3: "0 20px 56px rgba(0, 0, 0, 0.60)",
  }),
  light: Object.freeze({
    level1: "0 2px 10px rgba(25, 28, 32, 0.08)",
    level2: "0 10px 24px rgba(25, 28, 32, 0.12)",
    level3: "0 18px 48px rgba(25, 28, 32, 0.16)",
  }),
});

const subtleHairline = "color-mix(in srgb, var(--color-outline-variant) 45%, transparent)";

export const SHELL_SURFACE_MATERIALS = Object.freeze({
  solid: Object.freeze({
    dock: "var(--color-surface-container)",
    dockBorder: "color-mix(in srgb, var(--color-outline-variant) 55%, transparent)",
    barFloating: "var(--color-surface-container)",
    barFloatingActive: "var(--color-surface-container-high)",
    barFloatingBorder: "color-mix(in srgb, var(--color-outline-variant) 48%, transparent)",
    popover: "var(--color-surface-container)",
    popoverBorder: "color-mix(in srgb, var(--color-outline-variant) 55%, transparent)",
    widgetGlass: "var(--color-surface-container)",
    widgetGlassBorder: subtleHairline,
  }),
  glassDark: Object.freeze({
    dock: "color-mix(in srgb, var(--color-surface-container) 42%, transparent)",
    dockBorder: "rgba(255, 255, 255, 0.22)",
    barFloating: "color-mix(in srgb, var(--color-surface-container) 56%, transparent)",
    barFloatingActive: "color-mix(in srgb, var(--color-primary-container) 62%, transparent)",
    barFloatingBorder: "rgba(255, 255, 255, 0.18)",
    popover: "color-mix(in srgb, var(--color-surface-container) 78%, transparent)",
    popoverBorder: "rgba(226, 226, 233, 0.14)",
    widgetGlass: "color-mix(in srgb, var(--color-surface-container) 78%, transparent)",
    widgetGlassBorder: "color-mix(in srgb, var(--color-on-surface) 14%, transparent)",
  }),
  glassLight: Object.freeze({
    dock: "color-mix(in srgb, var(--color-surface) 40%, transparent)",
    dockBorder: "rgba(255, 255, 255, 0.85)",
    barFloating: "color-mix(in srgb, var(--color-surface-container-low) 58%, transparent)",
    barFloatingActive: "color-mix(in srgb, var(--color-primary-container) 62%, transparent)",
    barFloatingBorder: "rgba(255, 255, 255, 0.84)",
    popover: "color-mix(in srgb, var(--color-surface-container-low) 78%, transparent)",
    popoverBorder: "rgba(255, 255, 255, 0.82)",
    widgetGlass: "color-mix(in srgb, var(--color-surface-container-low) 78%, transparent)",
    widgetGlassBorder: "color-mix(in srgb, var(--color-surface-bright) 82%, transparent)",
  }),
});

export function readHostBackgroundBlurSupported(): boolean {
  try {
    return getBackgroundBlurSupported();
  } catch {
    return false;
  }
}

export function buildThemeStylesheet(
  scheme: ThemeColorScheme,
  dark: boolean,
  blurSupported = false,
  appearance?: ResolvedShellAppearance,
): string {
  const shadows = dark ? SHELL_ELEVATION_SHADOWS.dark : SHELL_ELEVATION_SHADOWS.light;
  const material = !blurSupported
    ? SHELL_SURFACE_MATERIALS.solid
    : dark
      ? SHELL_SURFACE_MATERIALS.glassDark
      : SHELL_SURFACE_MATERIALS.glassLight;
  let css = `@layer z-shell.tokens { :root { color-scheme: ${dark ? "dark" : "light"}; --zgui-ring: var(--color-primary);`;
  css += ` --surface-overlay-scrim: color-mix(in srgb, var(--color-scrim) ${dark ? 45 : 23}%, transparent);`;
  css += ` --surface-overview-scrim: color-mix(in srgb, var(--color-scrim) ${dark ? 48 : 24}%, transparent);`;
  css += ` --surface-dialog-scrim: color-mix(in srgb, var(--color-scrim) ${dark ? 55 : 28}%, transparent);`;
  css += ` --surface-plugin-scrim: color-mix(in srgb, var(--color-scrim) ${dark ? 52 : 26}%, transparent);`;
  css += ` --shadow-level-1: ${shadows.level1}; --shadow-level-2: ${shadows.level2}; --shadow-level-3: ${shadows.level3};`;
  css += ` --surface-dock: ${material.dock}; --border-dock: ${material.dockBorder};`;
  css += ` --surface-bar-floating: ${material.barFloating}; --surface-bar-floating-active: ${material.barFloatingActive}; --border-bar-floating: ${material.barFloatingBorder};`;
  css += ` --surface-popover: ${material.popover}; --border-popover: ${material.popoverBorder};`;
  css += ` --border-hairline: ${subtleHairline}; --surface-widget-glass: ${material.widgetGlass}; --border-widget-glass: ${material.widgetGlassBorder};`;
  css +=
    " --state-hover: 8%; --state-focus: 12%; --state-pressed: 12%; --state-dragged: 16%; --disabled-ink: 38%; --disabled-container: 12%;";
  for (const { role, property, fallback } of roles) {
    const value = scheme?.[role];
    css += ` ${property}: ${typeof value === "string" && hexColor.test(value) ? value : fallback};`;
  }
  if (appearance) {
    const fonts = appearance.typography;
    css += ` --font-sans: ${fonts.sans}; --font-mono: ${fonts.mono}; --font-display: ${fonts.display}; --font-display-numeric: ${fonts.displayNumeric}; --font-dot: ${fonts.dot}; --font-serif: ${fonts.serif};`;
    for (const key of ["paper", "ink", "signal", "glass", "image"] as const) {
      const p = appearance.polarities[key];
      const prefix = `--polarity-${key}`;
      css += ` ${prefix}-surface: ${p.surface}; ${prefix}-ink: ${p.ink}; ${prefix}-muted: ${p.mutedInk}; ${prefix}-accent: ${p.accent}; ${prefix}-accent-ink: ${p.accentInk}; ${prefix}-border: ${p.border}; ${prefix}-scrim: ${p.scrim};`;
    }
    for (const key of ["default", "avatar"] as const) {
      const shape = resolveShapeStyle(appearance.shapes[key]);
      css += ` --shape-${key}-radius: ${shape.radius}; --shape-${key}-corner: ${shape.cornerShape};`;
    }
  }
  return `${css} } }`;
}

// zgui otherwise ties a sheet to the first surface's reactive owner.
function mountSessionSheet(name: string, css: string) {
  return runWithOwner(null, () => mountShellStylesheet(name, css));
}

let cachedStylesheet: ThemeStylesheetPayload | undefined;

function createUserThemeSheet(
  theme: Accessor<ThemeTopicSnapshot | undefined>,
  invokePublic: ShellStore["invokePublic"],
) {
  let currentHash: string | undefined;
  let request = 0;
  let dispose: (() => void) | undefined;

  function update(active: ActiveUserThemeSnapshot | null | undefined) {
    const hash = active?.css_sha256;
    // Revision and ID can change without changing the compiled stylesheet.
    if (hash && currentHash === hash) return;
    currentHash = hash;
    const ticket = ++request;
    if (!hash) {
      dispose?.();
      dispose = undefined;
      return;
    }

    function apply(payload: ThemeStylesheetPayload | null | undefined) {
      if (ticket !== request || theme()?.user_theme?.css_sha256 !== hash) return;
      if (!payload || payload.css_sha256 !== hash) {
        currentHash = undefined;
        return;
      }
      cachedStylesheet = payload;
      // Installing under the same name replaces the previous sheet without a gap.
      if (payload.css) {
        dispose = mountSessionSheet("z-shell-user-theme", payload.css);
      } else {
        dispose?.();
        dispose = undefined;
      }
    }

    if (cachedStylesheet?.css_sha256 === hash) {
      apply(cachedStylesheet);
    } else {
      void invokePublic<ThemeStylesheetPayload | null>("theme.stylesheet", {}).then((result) =>
        apply(result?.data),
      );
    }
  }
  return update;
}

// Surfaces may have different owners (and wrapped topic accessors) in the same host session.
const sessionAppearances = new Map<number, Accessor<ResolvedShellAppearance>>();
export function useSessionAppearance(appearance: Accessor<ResolvedShellAppearance>) {
  const generation = getSessionGeneration();
  sessionAppearances.set(generation, appearance);
  onCleanup(() => sessionAppearances.delete(generation));
}

const sessionThemes = new Map<
  number,
  {
    users: number;
    updateUserTheme: (active: ActiveUserThemeSnapshot | null | undefined) => void;
    snapshot?: ThemeTopicSnapshot | undefined;
    blurSupported?: boolean | undefined;
    appearance?: ResolvedShellAppearance | undefined;
    css?: string;
    dispose?: () => void;
    disposeMotion?: () => void;
  }
>();

export function useShellTheme(
  theme: Accessor<ThemeTopicSnapshot | undefined>,
  backdropBlurEnabled: Accessor<boolean>,
  invokePublic: ShellStore["invokePublic"],
): void {
  const generation = getSessionGeneration();
  let session = sessionThemes.get(generation);
  if (session === undefined) {
    session = {
      users: 0,
      updateUserTheme: createUserThemeSheet(theme, invokePublic),
      disposeMotion: mountSessionSheet("z-shell-motion", SHELL_MOTION_CSS),
    };
    sessionThemes.set(generation, session);
  }
  const registration = session;
  const appearance = sessionAppearances.get(generation);
  registration.users++;
  // Existing surfaces and the shell root can share this registration. A
  // surface closing must not remove the stylesheet from the others.
  onCleanup(() => {
    if (--registration.users !== 0) return;
    sessionThemes.delete(generation);
    registration.updateUserTheme(null);
    registration.dispose?.();
    registration.disposeMotion?.();
  });
  createEffect(
    () =>
      [
        theme(),
        backdropBlurEnabled() && readHostBackgroundBlurSupported(),
        appearance?.(),
      ] as const,
    ([snapshot, blurSupported, resolved]) => {
      if (
        registration.css !== undefined &&
        registration.snapshot === snapshot &&
        registration.appearance === resolved &&
        registration.blurSupported === blurSupported
      ) {
        return;
      }
      registration.updateUserTheme(snapshot?.user_theme);
      const css = buildThemeStylesheet(
        snapshot?.scheme ?? SHELL_DEFAULT_SCHEME,
        snapshot?.dark ?? true,
        blurSupported,
        resolved,
      );
      registration.appearance = resolved;
      if (css !== registration.css) {
        registration.dispose = mountSessionSheet("z-shell-theme", css);
        registration.css = css;
      }
      registration.snapshot = snapshot;
      registration.blurSupported = blurSupported;
    },
  );
}
