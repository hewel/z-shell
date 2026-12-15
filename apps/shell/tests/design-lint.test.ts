import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import designPlugin from "../../../tools/oxlint-design-plugin.mjs";
import { buildTablerIconsModule } from "../../../tools/sync-tabler-icons.ts";
import {
  LOCK_MORPH_SHAPES,
  MEDIA_EQ_REST_PATH,
  SHELL_ROSETTE_PATH,
  buildMediaEqWavePath,
  buildMediaWavePath,
} from "../src/shapes.ts";
import { TABLER_ICON_PATHS } from "@z-shell/sdk";
import { SHELL_DEFAULT_SCHEME, buildThemeStylesheet } from "../src/theme.ts";

const shellDir = resolve(import.meta.dir, "..");
const repoRoot = resolve(shellDir, "../..");
const oxlintBin = join(repoRoot, "node_modules/.bin/oxlint");
const pluginPath = join(repoRoot, "tools/oxlint-design-plugin.mjs");
const ALL_ZSHELL_RULES = Object.keys(designPlugin.rules).sort();

interface OxlintDiagnostic {
  readonly code: string;
  readonly filename: string;
  readonly message: string;
}

function runOxlintBatch(files: Readonly<Record<string, string>>): readonly OxlintDiagnostic[] {
  const dir = mkdtempSync(join(tmpdir(), "z-shell-design-lint-"));
  try {
    const configPath = join(dir, ".oxlintrc.json");
    const rules = Object.fromEntries(ALL_ZSHELL_RULES.map((name) => [`zshell/${name}`, "error"]));
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: "off" },
        plugins: ["eslint", "typescript", "oxc"],
        jsPlugins: [pluginPath],
        rules,
      }),
    );
    const targets: string[] = [];
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
      if (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) targets.push(fullPath);
    }
    const result = spawnSync(oxlintBin, ["--config", configPath, "--format", "json", ...targets], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.stdout) as { readonly diagnostics: OxlintDiagnostic[] };
    return parsed.diagnostics.map((diag) => ({
      ...diag,
      filename: relative(dir, diag.filename).replaceAll("\\", "/"),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("zshell oxlint design plugin", () => {
  test("design rules inspect declarations inside the shell component layer", () => {
    const diagnostics = runOxlintBatch({
      "Layered.tsx": `import styles from "./Layered.module.css"; export const card = <box class={styles.card} />;`,
      "Layered.module.css": `@layer z-shell.components { .card { background-color: #254777; } }`,
    });
    expect(diagnostics.some(({ code }) => code.includes("no-raw-colors"))).toBe(true);
  });

  test("every zshell/* rule fires on its targeted bad TSX and CSS Module fixtures in one batch run", () => {
    const badFiles: Record<string, string> = {
      "apps/shell/src/surfaces/LayerBad.tsx": `
        export const a = <LayerSurface name="wallpaper" />;
        export const b = <ShellLayerSurface name="wallpaper" />;
      `,
      "apps/shell/src/plugins/PluginHost.tsx": `
        import styles from "./PluginHost.module.css";
        declare function registerPluginBarWidget(s: unknown): void;
        export const w = (id: string) => (id.includes("ai-usage") ? 360 : 396);
        export const mount = () => registerPluginBarWidget({ render: () => <box class={styles.wrap}><Widget /></box> });
      `,
      "apps/shell/src/plugins/PluginHost.module.css": `.wrap { padding: 4px; border-radius: 8px; }`,
      "CoreStyles.tsx": `
        // oxlint-disable-next-line zshell/no-raw-colors
        import styles from "./CoreStyles.module.css";
        export const inlineBad = {
          backgroundColor: "#254777",
          fontFamily: "system-ui",
          borderRadius: "24px",
          outline: "none",
          boxShadow: "0 20px 56px rgba(0, 0, 0, 0.60)",
          transitionProperty: "outline-width",
        };
        export const pairBad = { backgroundColor: "var(--color-error-container)", color: "var(--color-error)" };
        export const calmBad = { flexGrow: 1, height: "52px", backgroundColor: "var(--color-primary)" };
        export const copyBad = <text>Tap to connect</text>;
        export const cssBad = <box class={styles.bad} />;
      `,
      "CoreStyles.module.css": `.bad { background-color: #254777; border-radius: 18px; outline: none; font-family: system-ui; transition-timing-function: ease-out; }`,
      "QuickSettingsPanel.tsx": `
        import styles from "./QuickSettingsPanel.module.css";
        export const a = <WavyProgress />;
        export const waveGrid = <vector d={wavePath} viewBox="0 0 328 28" />;
        export const b = { cmd: "notifications.set-dnd" };
        export const c = <row data-qs-tile="true"><Button testId="qs-open-wifi" /></row>;
        export const d = <box data-qs-tile-icon="true" class={styles.well} />;
      `,
      "QuickSettingsPanel.module.css": `.well { border-radius: 10px; }`,
      "QuickSettingsSubpages.tsx": `export function BluetoothPage() { return <Action label="Remove" />; }`,
      "OsdOverlay.tsx": `
        export const a = <text data-tabular="true" style={{ fontFamily: "var(--font-mono)" }}>68%</text>;
        export const b = { stiffness: 260, damping: 33 };
      `,
      "LauncherOverlay.tsx": `
        export const a = <row><ShellIcon name="search" /><TextField value="" /></row>;
      `,
      "DockSurface.tsx": `
        import styles from "./DockSurface.module.css";
        export const a = <Button class={styles.tile}><box data-dock-visual="true" class={styles.vis} /></Button>;
      `,
      "DockSurface.module.css": `
        .tile { background-color: color-mix(in srgb, var(--color-surface-container) 42%, transparent); &:hover { transform: translateY(-4px); } }
        .vis { width: 38px; }
      `,
      "SystemMonitorWindow.tsx": `export const s = { boxShadow: "var(--shadow-level-2)", backdropFilter: "blur(20px)" };`,
      "MediaPanel.tsx": `export const tick = () => requestAnimationFrame(tick); export const thumb = <box data-slider-thumb="true" />;`,
      "ShellPanels.tsx": `export const View = (k: () => string | null) => <Show when={k()} keyed>{() => <box />}</Show>;`,
      "Settings.tsx": `export const Sw = () => <Button style={{ width: "38px", height: "22px", borderRadius: "10px" }} />;`,
      "PowerDialog.tsx": `export const Btn = () => <Button style={{ height: "34px", padding: "0 16px", borderRadius: "999px" }}>Cancel</Button>;`,
      "BarPopups.tsx": `export const x = (p: { dismissInstant: () => void }) => <PopupContent onDismiss={() => p.dismissInstant()} />;`,
      "CustomPanel.tsx": `export const Sw = () => <Button data-switch-root="true" style={{ borderRadius: "999px" }} />;`,
      "IdlePane.tsx": `export const x = <Button style={{ backgroundColor: "transparent", minHeight: "32px" }}>Rule</Button>;`,
      "ClipboardPanel.tsx": `
        export const a = <box ariaHidden style={{ padding: "2px 6px", borderRadius: "6px", backgroundColor: "var(--color-surface-container-highest)" }}><text style={{ fontSize: "10px" }}>Esc</text></box>;
        export const b = <Button style={{ borderRadius: "10px", margin: "-4px -6px" }}><text>Row</text></Button>;
      `,
      "StatusBar.tsx": `
        export const a = <box style={{ width: "30px", padding: "0px" }}><Button style={{ width: "32px", height: "24px", borderRadius: "6px" }}>O</Button></box>;
      `,
      "SessionLockOverlay.tsx": `export const avatarScallop = "M32 2C37-1 43 1 46 6Z";`,
      "icons.tsx": `export const ICONS = { mediaEq: { viewBox: "0 0 16 16", d: "M0 0h16v16H0z" } };`,
    };

    const diagnostics = runOxlintBatch(badFiles);
    const byRule = new Map<string, Set<string>>();
    for (const diag of diagnostics) {
      const rule = /^zshell\(([^)]+)\)$/.exec(diag.code)?.[1];
      if (!rule) continue;
      let files = byRule.get(rule);
      if (!files) {
        files = new Set();
        byRule.set(rule, files);
      }
      files.add(diag.filename);
    }

    const expectedTargets: Readonly<Record<string, string>> = {
      "shell-layer-namespace": "apps/shell/src/surfaces/LayerBad.tsx",
      "no-core-plugin-id-branching": "apps/shell/src/plugins/PluginHost.tsx",
      "consistent-active-hover-shape": "apps/shell/src/plugins/PluginHost.tsx",
      "no-lint-suppression": "CoreStyles.tsx",
      "no-raw-colors": "CoreStyles.tsx",
      "valid-color-roles": "CoreStyles.tsx",
      "calm-active-surface": "CoreStyles.tsx",
      "no-system-ui-font": "CoreStyles.tsx",
      "valid-radius-scale": "CoreStyles.tsx",
      "no-mobile-copy": "CoreStyles.tsx",
      "no-outline-none": "CoreStyles.tsx",
      "semantic-elevation-tokens": "CoreStyles.tsx",
      "m3-motion-tokens": "CoreStyles.tsx",
      "expressive-budget": "QuickSettingsPanel.tsx",
      "single-owner-ia": "QuickSettingsPanel.tsx",
      "split-action-divider": "QuickSettingsPanel.tsx",
      "concentric-geometry": "QuickSettingsPanel.tsx",
      "bluetooth-safe-action": "QuickSettingsSubpages.tsx",
      "tabular-readout": "OsdOverlay.tsx",
      "composite-input-focus": "LauncherOverlay.tsx",
      "no-hover-hit-target-shift": "DockSurface.tsx",
      "no-unblurred-translucent-surface": "DockSurface.tsx",
      "no-flush-surface-shadow": "SystemMonitorWindow.tsx",
      "no-direct-raf-loop": "MediaPanel.tsx",
      "solid-show-keyed-callback": "ShellPanels.tsx",
      "min-hit-target-size": "Settings.tsx",
      "no-pill-action-button": "PowerDialog.tsx",
      "scoped-dismiss-instant": "BarPopups.tsx",
      "no-duplicate-primitives": "CustomPanel.tsx",
      "interactive-hover-radius": "IdlePane.tsx",
      "centered-text-badge": "ClipboardPanel.tsx",
      "no-partial-card-hover": "ClipboardPanel.tsx",
      "no-child-control-overflow": "StatusBar.tsx",
      "no-hand-authored-expressive-paths": "SessionLockOverlay.tsx",
      "material-icon-grid": "icons.tsx",
    };

    expect(Object.keys(expectedTargets).sort()).toEqual(ALL_ZSHELL_RULES);
    for (const [rule, file] of Object.entries(expectedTargets)) {
      expect(byRule.get(rule)?.has(file), `zshell/${rule} should report on ${file}`).toBe(true);
    }
    expect(byRule.get("no-duplicate-primitives")?.has("MediaPanel.tsx")).toBe(true);
    expect(byRule.get("material-icon-grid")?.has("QuickSettingsPanel.tsx")).toBe(true);
  });

  test("valid TSX and CSS Module fixtures pass all zshell/* rules with zero diagnostics", () => {
    const goodFiles: Record<string, string> = {
      "apps/shell/src/surfaces/LayerGood.tsx": `
        export const a = <ShellLayerSurface name="wallpaper" namespace="z-shell-wallpaper" />;
      `,
      "plugins/example/src/Plugin.tsx": `
        export const id = "z-shell/ai-usage";
        export const a = <LayerSurface name="example" />;
      `,
      "packages/sdk/src/motion.ts": `export const tick = () => requestAnimationFrame(tick);`,
      "apps/shell/src/plugins/PluginHost.tsx": `
        import styles from "./PluginHost.module.css";
        declare function registerPluginBarWidget(s: unknown): void;
        export const mount = () => registerPluginBarWidget({ render: () => <box class={styles.wrap}><Widget /></box> });
      `,
      "apps/shell/src/plugins/PluginHost.module.css": `.wrap { padding: 0px; border-radius: inherit; }`,
      "GoodStyles.tsx": `
        import styles from "./GoodStyles.module.css";
        export const card = (danger: boolean) => ({
          backgroundColor: danger ? "var(--color-error-container)" : "var(--color-surface-container)",
          color: danger ? "var(--color-on-error-container)" : "var(--color-on-surface)",
          border: "1px solid color-mix(in srgb, var(--color-primary) 30%, transparent)",
          fontFamily: "var(--font-sans)",
          borderRadius: "22px",
          boxShadow: "var(--shadow-level-2)",
          transitionTimingFunction: "cubic-bezier(0.05, 0.7, 0.1, 1.0)",
        });
        export const fab = { width: "52px", height: "52px", borderRadius: "999px", backgroundColor: "var(--color-primary)" };
        export const copy = <text>Click to connect</text>;
        export const cssBox = <box class={styles.card} />;
      `,
      "GoodStyles.module.css": `.card { background-color: var(--color-surface-container); border-radius: 0 0 16px 16px; transition-timing-function: var(--motion-easing-standard); }`,
      "QuickSettingsPanel.tsx": `
        const avatarRosette = "M0 0";
        export const x = (
          <row data-qs-tile="true" style={{ height: "50px", backgroundColor: "var(--color-primary-container)" }}>
            <box data-qs-tile-icon="true" style={{ borderRadius: "999px" }} />
            <box data-split-divider="true" />
            <Button testId="qs-open-wifi" style={{ borderRadius: "10px" }}>{avatarRosette}</Button>
          </row>
        );
      `,
      "QuickSettingsSubpages.tsx": `export function BluetoothPage() { return <Show when={!dev().connected}><Action label="Remove" /></Show>; }`,
      "OsdOverlay.tsx": `export const x = <text data-tabular="true" style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>68%</text>;`,
      "Clock.tsx": `export const clock = <text style={{ fontFamily: "var(--font-display)", fontVariantNumeric: "tabular-nums" }}>12:30</text>;`,
      "Date.tsx": `export const date = <row><text style={{ fontFamily: "var(--font-dot)" }}>MON</text><text style={{ fontFamily: "var(--font-serif)" }}>June</text></row>;`,
      "LauncherOverlay.tsx": `
        export const x = <row data-composite-input="true"><ShellIcon name="search" /><TextField class="shell-composite-field" onFocus={() => {}} onBlur={() => {}} value="" /></row>;
      `,
      "DockSurface.tsx": `
        import styles from "./DockSurface.module.css";
        export const x = <row class={styles.capsule}><Button testId="dock-launcher" class={styles.tile}><box data-dock-visual="true" class={styles.vis} /></Button></row>;
      `,
      "DockSurface.module.css": `
        .capsule { border-radius: 22px; background-color: var(--color-surface-container); }
        .tile { border-radius: 12px; cursor: pointer; &:disabled { cursor: default; } &:not(:disabled):active > .vis { transform: scale(0.96); } }
        .vis { pointer-events: none; }
      `,
      "SystemMonitorWindow.tsx": `export const s = { backgroundColor: "var(--color-surface-container)" };`,
      "MediaPanel.tsx": `export const x = <WavyProgressTrack />;`,
      "WavyProgressTrack.tsx":
        'export function WavyProgressTrack() { return <><vector d={wavePath} viewBox={`0 0 ${width} 28`} /><box data-slider-thumb="true" /><control role={canScrub ? "slider" : "progressIndicator"} style={{ height: "28px" }} /></>; }',
      "apps/shell/src/surfaces/desktop-widgets/NowPlaying.tsx": `export const x = <WavyProgressTrack />;`,
      "ShellPanels.tsx": `export const View = (k: () => string | null) => <Show when={k()} keyed>{(_key) => <box />}</Show>;`,
      "BarPopups.tsx": `
        export const x = (p: { dismissInstant: () => void }) => (
          <PopupSurface onDismiss={() => p.dismissInstant()} geometryInsets={{ top: 20, right: 28, bottom: 38, left: 28 }}>
            <box style={{ borderRadius: "16px", boxShadow: "var(--shadow-level-2)" }} />
          </PopupSurface>
        );
      `,
      "ClipboardPanel.tsx": `
        export const Esc = () => (
          <box ariaHidden style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "22px", borderRadius: "6px", backgroundColor: "var(--color-surface-container-highest)" }}>
            <text style={{ fontFamily: "var(--font-mono)", fontSize: "10px", lineHeight: "12px" }}>Esc</text>
          </box>
        );
      `,
      "StatusBar.tsx": `
        function WsBtn() { return <Button style={{ width: "24px", height: "24px", borderRadius: "6px" }} />; }
        export const Track = () => <box style={{ width: "32px", padding: "0px" }}><box data-active-indicator="true" style={{ left: "0px", top: "0px", borderRadius: "6px" }} /><WsBtn /></box>;
      `,
      "TelemetryCharts.tsx": `export const x = <vector d={path} viewBox="0 0 30 30" />;`,
      "icons.tsx": `import { SHELL_ROSETTE_PATH } from "./shapes.ts"; export const ICONS = { mediaEq: { viewBox: "0 0 24 24", d: "M7 18h2V6H7v12z" }, shellEmblem: { viewBox: "0 0 64 64", d: SHELL_ROSETTE_PATH } };`,
    };

    expect(runOxlintBatch(goodFiles)).toEqual([]);
  });
});

function parseCubicPoints(d: string): { x: number; y: number }[] {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  expect(nums.length % 2).toBe(0);
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i < nums.length; i += 2) {
    points.push({ x: nums[i]!, y: nums[i + 1]! });
  }
  return points;
}

function assertDihedralSymmetry(
  label: string,
  d: string,
  lobes: number,
  cx: number,
  cy: number,
  size: number,
) {
  const points = parseCubicPoints(d);
  expect(points.length, `${label} point count`).toBeGreaterThan(0);
  const angle = (2 * Math.PI) / lobes;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hasNear = (tx: number, ty: number) =>
    points.some((pt) => Math.hypot(pt.x - tx, pt.y - ty) < 0.01);

  for (const pt of points) {
    expect(pt.x, `${label} x in [0, ${size}]`).toBeGreaterThanOrEqual(0);
    expect(pt.x, `${label} x in [0, ${size}]`).toBeLessThanOrEqual(size);
    expect(pt.y, `${label} y in [0, ${size}]`).toBeGreaterThanOrEqual(0);
    expect(pt.y, `${label} y in [0, ${size}]`).toBeLessThanOrEqual(size);
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    expect(hasNear(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos), `${label} rotation`).toBe(
      true,
    );
    expect(hasNear(2 * cx - pt.x, pt.y), `${label} mirror`).toBe(true);
  }
}

describe("Exact-geometry shapes, generated icons, fonts, and theme stylesheet", () => {
  test("expressive shapes satisfy exact D_n rotational & mirror symmetry within their viewBox", () => {
    assertDihedralSymmetry("SHELL_ROSETTE_PATH", SHELL_ROSETTE_PATH, 8, 32, 32, 64);
    for (const [name, shape] of Object.entries(LOCK_MORPH_SHAPES)) {
      expect(shape.viewBox).toBe("0 0 24 24");
      assertDihedralSymmetry(name, shape.d, shape.lobes, 12, 12, 24);
    }
  });

  test("tabler-icons.generated.ts is synced with buildTablerIconsModule and pure 24x24 outline", () => {
    for (const [name, def] of Object.entries(TABLER_ICON_PATHS)) {
      expect(def.viewBox, name).toBe("0 0 24 24");
      expect(def.d.trim().length, name).toBeGreaterThan(0);
      expect("filledD" in def, name).toBe(false);
    }
    const generated = readFileSync(
      join(repoRoot, "packages/sdk/src/tabler-icons.generated.ts"),
      "utf8",
    );
    expect(generated).toBe(buildTablerIconsModule(repoRoot));
  });

  test("analytical mediaEq and progress wave paths preserve symmetry, continuity, wrap, and taper", () => {
    expect(MEDIA_EQ_REST_PATH).toBe(TABLER_ICON_PATHS.mediaEq.d);
    expect(buildMediaEqWavePath(0, 1.25)).toBe(MEDIA_EQ_REST_PATH);
    expect(buildMediaEqWavePath(1, 0)).not.toBe(buildMediaEqWavePath(1, 0.18));
    for (let step = 0; step <= 10; step++) {
      const lines = buildMediaEqWavePath(1, step * 0.2).split("\n");
      expect(lines).toHaveLength(5);
      for (const line of lines) {
        const match = /^M\d+(?:\.\d+)? (\d+(?:\.\d+)?)v(\d+(?:\.\d+)?)$/.exec(line);
        expect(match).not.toBeNull();
        expect(Math.abs(Number(match![1]) + Number(match![2]) / 2 - 12)).toBeLessThan(1e-2);
      }
    }

    expect(buildMediaWavePath(4, 1, 0)).toBe("");
    expect(buildMediaWavePath(200, 0, 12)).toBe("M 4 14 L 200.000 14");

    const parseKnots = (d: string): readonly [number, number][] => {
      const start = /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/.exec(d);
      expect(start).not.toBeNull();
      const points: [number, number][] = [[Number(start![1]), Number(start![2])]];
      for (const m of d.matchAll(
        /C\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g,
      )) {
        points.push([Number(m[1]), Number(m[2])]);
      }
      return points;
    };

    const full = buildMediaWavePath(200, 1, 0);
    const knots = parseKnots(full);
    expect(knots.find(([x]) => Math.abs(x - 9) < 0.05)?.[1]).toBeCloseTo(11, 2);
    expect(knots.find(([x]) => Math.abs(x - 27) < 0.05)?.[1]).toBeCloseTo(17, 2);
    expect(buildMediaWavePath(200, 1, 36)).toBe(full);

    // Trailing tangent stays continuous across a full cycle without micro-segment jumps.
    const tailAngleDeg = (d: string): number => {
      const matches = [
        ...d.matchAll(
          /C\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g,
        ),
      ];
      const last = matches.at(-1)!;
      return (
        (Math.atan2(Number(last[4]) - Number(last[2]), Number(last[3]) - Number(last[1])) * 180) /
        Math.PI
      );
    };
    let prevAngle = tailAngleDeg(buildMediaWavePath(197, 1, 0));
    for (let frame = 1; frame <= 240; frame++) {
      const angle = tailAngleDeg(buildMediaWavePath(197 + frame * 0.03, 1, frame * (9 / 60)));
      expect(Math.abs(angle - prevAngle)).toBeLessThan(1.5);
      prevAngle = angle;
    }

    // Short span tapers amplitude linearly; full-width spans symmetrically.
    const shortKnots = parseKnots(buildMediaWavePath(13, 1, 0));
    expect(shortKnots.find(([x]) => Math.abs(x - 9) < 0.05)?.[1]).toBeCloseTo(12.5, 2);
    for (const end of [146, 324]) {
      const wave = parseKnots(buildMediaWavePath(end, 1, 0));
      expect(wave[0]![0]).toBe(4);
      expect(wave.at(-1)![0]).toBeCloseTo(end, 2);
    }
  });

  test("bundled font files declared in package.json exist on disk", () => {
    const pkg = JSON.parse(readFileSync(join(shellDir, "package.json"), "utf8")) as {
      zgui?: { fonts?: { family: string; path: string }[] };
    };
    const fonts = pkg.zgui?.fonts ?? [];
    expect(fonts.length).toBeGreaterThan(0);
    for (const font of fonts) {
      expect(existsSync(join(shellDir, font.path)), `missing bundled font ${font.path}`).toBe(true);
    }
  });

  test("buildThemeStylesheet switches surface tiers between solid fallback and frosted glass", () => {
    for (const dark of [true, false]) {
      const solid = buildThemeStylesheet(SHELL_DEFAULT_SCHEME, dark, false);
      const glass = buildThemeStylesheet(SHELL_DEFAULT_SCHEME, dark, true);
      for (const token of [
        "--surface-dock:",
        "--surface-bar-floating:",
        "--surface-popover:",
        "--surface-widget-glass:",
      ]) {
        expect(solid).toContain(`${token} var(--color-surface-container);`);
        expect(glass).toMatch(new RegExp(`${token}\\s*color-mix\\(`));
      }
      expect(solid).toContain("--zgui-ring: var(--color-primary);");
    }
  });
});
