import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSignal, flush } from "@hewel/zgui";
import { mountOwned } from "@hewel/zgui/renderer";
import { DEFAULT_DESKTOP_WIDGETS } from "../src/desktop-widget-layout.ts";
import { SHELL_MOTION_CSS } from "../src/motion.ts";
import {
  buildThemeStylesheet,
  shellThemeRootAttrs,
  useShellTheme,
  SHELL_DEFAULT_SCHEME,
  type ThemeTopicSnapshot,
  type ThemeStylesheetPayload,
} from "../src/theme.ts";
import {
  makeAudioTopic,
  makeLockTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeNetworkTopic,
  makeOutput,
  makeOutputsTopic,
  makePowerTopic,
  makeWorkspacesTopic,
  makeSettings,
  makeSampleThemeSnapshot,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  hasText,
  treeNode,
  pixel,
  previewTest,
  readCapture,
  runPreview,
} from "./preview-harness.ts";

const root = resolve(import.meta.dir, "../../..");
const hooks = `
bar bar-zone bar-segment bar-workspaces bar-workspace bar-window bar-media bar-tray bar-system bar-clock bar-divider bar-badge
dock dock-capsule dock-item dock-icon dock-indicator dock-launcher
popover popover-content menu menu-item tray-overflow
quick-settings qs-header qs-avatar qs-tile qs-tile-icon qs-subpage qs-sliders qs-power
qs-tile-label qs-tile-detail qs-tile-divider qs-tile-expand qs-battery
notifications-panel notification-toasts notification-group notification-card notification-title notification-body
calendar-panel calendar-clock calendar-grid calendar-day media-panel battery-panel sysmon-panel
overlay-backdrop launcher launcher-search launcher-row overview overview-workspace overview-window clipboard clipboard-row clipboard-preview dialog power-dialog
lock lock-scrim lock-hero lock-clock lock-avatar lock-date lock-media
widget-header widget-title widget-clock widget-metric widget-media widget-calendar
slider-stop slider-icon slider-value wavy-progress wavy-wave icon
osd osd-icon idle-warning widgets-layer widget-tile widget-editor kimpanel kimpanel-candidate
window window-sidebar window-nav-item window-content settings-window sysmon-window
button icon-button switch switch-thumb slider slider-track slider-thumb segmented segmented-indicator segmented-item chip progress card input
plugin-widget plugin-panel`
  .trim()
  .split(/\s+/);

test("Selector API v1 hooks remain on shell and SDK components", () => {
  const missing = new Set(hooks.map((name) => `zs-${name}`));
  for (const tree of ["apps/shell", "packages/sdk"]) {
    for (const file of new Bun.Glob(`${tree}/src/**/*.tsx`).scanSync({
      cwd: root,
      absolute: true,
    })) {
      for (const match of readFileSync(file, "utf8").matchAll(/\bcx\(\s*((?:"zs-[\w-]+",\s*)+)/g)) {
        for (const name of match[1]!.match(/zs-[\w-]+/g) ?? []) missing.delete(name);
      }
    }
  }
  expect([...missing]).toEqual([]);
});

test("auth controls never publish protected user theme hooks", () => {
  const protectedHook =
    /\bzs-(?:polkit-dialog|lock-(?:auth|input|capsule|status|dot|power))(?![\w-])/;
  for (const file of new Bun.Glob("apps/shell/src/**/*.tsx").scanSync({
    cwd: root,
    absolute: true,
  })) {
    const source = readFileSync(file, "utf8");
    expect(source, file).not.toMatch(protectedHook);
    if (file.endsWith("/PolkitDialog.tsx")) expect(source).not.toContain("zs-dialog");
  }
});

test("the display face ships with the shell and its license", () => {
  const { zgui } = JSON.parse(readFileSync(resolve(root, "apps/shell/package.json"), "utf8"));
  expect(zgui.fonts).toContainEqual({ family: "Doto", path: "assets/fonts/Doto-Variable.ttf" });
  expect(readFileSync(resolve(root, "apps/shell/assets/fonts/Doto-OFL.txt"), "utf8")).toContain(
    "SIL OPEN FONT LICENSE",
  );
});

previewTest(
  "Nothing OS renders the bundled palette, mode sheet and signal controls in both modes",
  async () => {
    const { dist } = await buildPublishedShell();
    const id = "nothing-os";
    const dir = resolve(root, "themes", id);
    const manifest = Bun.TOML.parse(readFileSync(resolve(dir, "theme.toml"), "utf8")) as {
      name: string;
      stylesheets: Record<"base" | "dark" | "light", string>;
      palette: Record<"dark" | "light", ThemeTopicSnapshot["scheme"]>;
    };
    const { stylesheets, palette } = manifest;
    const compiled = await Bun.build({ entrypoints: [resolve(dir, stylesheets.base)] });
    expect(compiled.success, compiled.logs.join("\n")).toBe(true);
    const base = await compiled.outputs[0]!.text();
    for (const mode of ["dark", "light"] as const) {
      const { workspace, out, cleanup } = createPreviewWorkspace(`nothing-os-${mode}`);
      try {
        const dark = mode === "dark";
        const css = `${base}\n${readFileSync(resolve(dir, stylesheets[mode]), "utf8")}`;
        expect(Buffer.byteLength(css)).toBeLessThan(256 * 1024);
        const css_sha256 = new Bun.CryptoHasher("sha256").update(css).digest("hex");
        const sheet = { id, revision: 1, css_sha256, css };
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);
        const atMs = t.after();
        t.capture("bar-dp-1", "bar", 250);
        t.capture("widgets-dp-1", "widgets");
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs", 450);
        const lockAt = t.after();
        t.capture("lock-dp-1", "lock", 750);
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          id,
          {
            sessionLock: { outcome: "locked" },
            initialTopics: {
              settings: makeSettings({
                theme: { user_theme: id, mode },
                bar: { style: "docked", gaps: 0 },
                desktop_widgets: {
                  ...DEFAULT_DESKTOP_WIDGETS,
                  enabled: true,
                  items: DEFAULT_DESKTOP_WIDGETS.items.filter(({ row }) => row < 2),
                },
              }),
              theme: {
                scheme: palette[mode],
                dark,
                user_theme: {
                  ...snapshot(css_sha256).user_theme,
                  id,
                  name: manifest.name,
                  palette_mode: "static",
                  css_bytes: Buffer.byteLength(css),
                },
              },
              "wayland.outputs": makeOutputsTopic(makeOutput()),
              "wayland.workspaces": makeWorkspacesTopic([
                { id: 1, active: true },
                { id: 2 },
                { id: 3 },
              ]),
              "desktop.media": makeMediaTopic([makeMediaPlayer()]),
              "system.audio": makeAudioTopic(),
              "system.network": makeNetworkTopic(),
              "system.power": makePowerTopic(),
            },
            commands: [{ name: "theme.stylesheet", payload: {}, atMs, result: { data: sheet } }],
            topicUpdates: [
              {
                topic: "session.lock",
                revision: 2,
                atMs: lockAt,
                data: makeLockTopic("locked", 1),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(dist, fixture, scenario, out), 4, 0);
        const bar = readCapture(out, "bar-dp-1", "bar");
        const indicator = treeNode(bar.tree, "bar-workspace-indicator").boundsDevice!;
        expect(pixel(bar.image, indicator.x + 5, indicator.y + 12)).toEqual([215, 25, 33, 255]);
        const qs = readCapture(out, "panel-quick-settings", "qs");
        expect(pixel(qs.image, 226, 27)).toEqual(dark ? [12, 12, 13, 255] : [255, 255, 255, 255]);
        const wifi = treeNode(qs.tree, "qs-tile-card-wifi").boundsDevice!;
        expect(pixel(qs.image, wifi.x + 16, wifi.y + 25)).toEqual([215, 25, 33, 255]);
        const widgets = readCapture(out, "widgets-dp-1", "widgets");
        const media = treeNode(widgets.tree, "widget-now-playing").boundsDevice!;
        expect(pixel(widgets.image, media.x + 40, media.y + 6)).toEqual(
          dark ? [20, 20, 22, 255] : [243, 243, 245, 255],
        );
      } finally {
        cleanup();
      }
    }
  },
  30000,
);

test("shell, SDK and plugin modules use the component layer", () => {
  for (const tree of ["apps/shell", "packages/sdk", "plugins/*"]) {
    const files = [
      ...new Bun.Glob(`${tree}/src/**/*.module.css`).scanSync({ cwd: root, absolute: true }),
    ];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files)
      expect(readFileSync(file, "utf8"), file).toMatch(
        /^@layer z-shell\.components \{[\s\S]*\}\s*$/,
      );
  }
});

test("runtime tokens and motion stay layered, with mode-specific scrims", () => {
  for (const dark of [true, false]) {
    const css = buildThemeStylesheet(SHELL_DEFAULT_SCHEME, dark);
    expect(css).toStartWith("@layer z-shell.tokens { :root {");
    expect(css).toContain(
      `--surface-overlay-scrim: color-mix(in srgb, var(--color-scrim) ${dark ? 45 : 23}%, transparent)`,
    );
  }
  expect(SHELL_MOTION_CSS).toStartWith("@layer z-shell.motion {");
  expect(shellThemeRootAttrs({ ...makeSampleThemeSnapshot(), dark: false }, true)).toEqual({
    "data-theme-mode": "light",
    "data-user-theme": null,
    "data-backdrop-blur": "true",
  });
});

function snapshot(hash: string, revision = 1): ThemeTopicSnapshot {
  return {
    ...makeSampleThemeSnapshot(),
    user_theme: {
      id: "ink",
      name: "Ink",
      source: "user",
      palette_mode: "adaptive",
      mode_coerced: false,
      revision,
      css_sha256: hash,
      typography: null,
      shapes: null,
      icon_pack: null,
      motion_profile: null,
      defaults_backdrop_blur: null,
      has_preset: false,
      assets: {},
      css_bytes: 30,
      warnings: [],
    },
  };
}

const solid = import.meta.resolve("solid-js", import.meta.resolve("@hewel/zgui"));
if (/\/dist\/server(?:\.[^/]+)?\.js$/.test(solid)) {
  test("user theme lifecycle under reactive Solid", async () => {
    const child = Bun.spawn(
      [process.execPath, "--conditions=browser", "test", import.meta.path, "-t", "shares user CSS"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, stdout + stderr).toBe(0);
  });
} else {
  test("shares user CSS by hash, drops late or mismatched replies and releases the last session owner", async () => {
    const shell = Object.getOwnPropertyDescriptor(globalThis, "__zguiShell");
    const sheets = new Map<string, string>();
    Object.defineProperty(globalThis, "__zguiShell", {
      configurable: true,
      value: {
        getSessionGeneration: () => 71,
        installStylesheet: (name: string, css: string) => sheets.set(name, css),
        removeStylesheet: (name: string) => sheets.delete(name),
      },
    });
    const requests: Array<(payload: ThemeStylesheetPayload | null) => void> = [];
    function invokePublic<T>(name: string, payload?: unknown) {
      expect([name, payload]).toEqual(["theme.stylesheet", {}]);
      const { promise, resolve } = Promise.withResolvers<{ data: T }>();
      requests.push((data) => resolve({ data: data as T }));
      return promise;
    }
    const [theme, setTheme] = createSignal<ThemeTopicSnapshot>(snapshot("old"));
    const mount = () => mountOwned(() => useShellTheme(theme, () => false, invokePublic));
    const css = ".zs-bar { background: red; }";
    const sheet = "z-shell-user-theme";
    const update = (next: ThemeTopicSnapshot) => {
      setTheme(next);
      flush();
    };
    const clear = { ...makeSampleThemeSnapshot(), user_theme: null };
    const reply = async (i: number, hash: string, text = css) => {
      requests[i]!({ id: "ink", revision: i + 1, css_sha256: hash, css: text });
      await Promise.resolve();
    };
    let first: (() => void) | undefined;
    let second: (() => void) | undefined;
    try {
      first = mount();
      second = mount();
      flush();
      update(snapshot("new", 2));
      await reply(1, "new");
      await reply(0, "old", "stale");
      expect(sheets.get(sheet)).toBe(css);
      update({ ...snapshot("new", 3), dark: false });
      update(clear);
      expect(sheets.has(sheet)).toBe(false);
      update(snapshot("new", 4));
      expect(requests).toHaveLength(2);
      first();
      first = undefined;
      expect(sheets.get(sheet)).toBe(css);
      update(snapshot("wrong"));
      expect(sheets.get(sheet)).toBe(css);
      await reply(2, "other");
      expect(sheets.get(sheet)).toBe(css);
      update(snapshot("empty"));
      await reply(3, "empty", "");
      expect(sheets.has(sheet)).toBe(false);
      update(snapshot("inactive"));
      requests[4]!(null);
      await Promise.resolve();
      expect(sheets.has(sheet)).toBe(false);
      update(snapshot("pending"));
      update(clear);
      await reply(5, "pending");
      expect(sheets.has(sheet)).toBe(false);
      update(snapshot("last"));
      await reply(6, "last");
      expect(sheets.get(sheet)).toBe(css);
      update(snapshot("replacement"));
      expect(sheets.get(sheet)).toBe(css);
      await reply(7, "replacement", ".zs-bar { background: blue; }");
      expect(sheets.get(sheet)).toContain("blue");
      second();
      second = undefined;
      expect(sheets.size).toBe(0);
    } finally {
      first?.();
      second?.();
      if (shell) Object.defineProperty(globalThis, "__zguiShell", shell);
      else Reflect.deleteProperty(globalThis, "__zguiShell");
    }
  });
}

previewTest(
  "Appearance selects, rescans and resets a theme with diagnostics",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-theme-picker-");
    try {
      const surface = "settings-window";
      const t = createVirtualTimeline();
      t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);
      const listAt = t.after(15);
      t.control(
        ["settings", "appearance"],
        '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
      );
      t.capture(surface, "catalog", 240);
      const selectAt = t.after(15);
      t.click(surface, "settings-theme-ink");
      t.capture(surface, "selected", 240);
      const rescanAt = t.after(15);
      t.click(surface, "settings-rescan-themes");
      t.capture(surface, "broken", 240);
      const resetAt = t.after(15);
      t.click(surface, "settings-reset-theme");
      t.capture(surface, "reset", 240);
      const ink = {
        id: "ink",
        name: "Ink",
        source: "system",
        modes: ["dark"],
        author: "Studio",
        version: "1.0",
        palette_mode: "static",
        preview_colors: ["#123456", "#ffffff"],
        valid: true,
        error: null,
      };
      const active = snapshot("picker");
      const selected = {
        ...active,
        user_theme: { ...active.user_theme, palette_mode: "static", mode_coerced: true },
      };
      const settings = (user_theme: string | null) =>
        makeSettings({ theme: { user_theme, mode: "light", motion_scheme: "reduced" } });
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "picker",
        {
          initialTopics: { settings: settings(null) },
          commands: [
            {
              name: "wallpaper.list",
              payload: { offset: 0, limit: 16 },
              atMs: listAt,
              result: { data: { items: [], total: 0 } },
            },
            {
              name: "theme.list",
              payload: {},
              atMs: listAt,
              result: { data: { themes: [ink], search_dirs: ["/themes"] } },
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { theme: { user_theme: "ink" } },
              atMs: selectAt,
            },
            {
              name: "theme.stylesheet",
              payload: {},
              atMs: selectAt + 15,
              result: {
                data: {
                  id: "ink",
                  revision: 1,
                  css_sha256: "picker",
                  css: ".zs-button { border-radius: 6px; }",
                },
              },
            },
            {
              name: "theme.rescan",
              payload: {},
              atMs: rescanAt,
              result: {
                data: {
                  themes: [{ ...ink, valid: false, error: "theme.css:3: unexpected }" }],
                  search_dirs: ["/themes"],
                },
              },
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { theme: { user_theme: null } },
              atMs: resetAt,
            },
          ],
          topicUpdates: [
            { topic: "settings", revision: 2, data: settings("ink"), atMs: selectAt },
            { topic: "theme", revision: 2, data: selected, atMs: selectAt },
            {
              topic: "theme",
              revision: 3,
              data: { ...selected, last_error: "Failed to reload Ink" },
              atMs: rescanAt,
            },
            { topic: "settings", revision: 3, data: settings(null), atMs: resetAt },
            { topic: "theme", revision: 4, data: makeSampleThemeSnapshot(), atMs: resetAt },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 4, 0);
      const tree = (id: string) => readCapture(out, surface, id).tree;
      const catalog = tree("catalog");
      for (const label of [
        "Shell theme",
        "Default",
        "Ink",
        "Studio · 1.0 · System · Dark",
        "Default · Material 3 · 1 discovered",
      ]) {
        expect(hasText(catalog, label), label).toBe(true);
      }
      const chosen = tree("selected");
      expect(hasText(chosen, "Palette set by Ink")).toBe(true);
      expect(hasText(chosen, "Ink only supports dark mode. Your mode preference is saved.")).toBe(
        true,
      );
      const broken = tree("broken");
      expect(treeNode(broken, "settings-theme-ink").state?.enabled).toBe(false);
      for (const label of [
        "Failed to reload Ink",
        "Reset to default",
        "theme.css:3: unexpected }",
      ]) {
        expect(hasText(broken, label), label).toBe(true);
      }
      expect(hasText(tree("reset"), "Reset to default")).toBe(false);
    } finally {
      cleanup();
    }
  },
  30000,
);

previewTest(
  "unlayered user CSS overrides the docked bar and resets on theme removal",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-user-theme-");
    try {
      const t = createVirtualTimeline();
      t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);
      const atMs = t.after(20);
      t.capture("bar-dp-1", "ink", 250);
      const light = t.after(20);
      t.capture("bar-dp-1", "light", 250);
      const reset = t.after(20);
      t.capture("bar-dp-1", "default", 250);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "user-theme",
        {
          initialTopics: {
            theme: snapshot("ink"),
            settings: makeSettings({ bar: { style: "docked", gaps: 0 } }),
          },
          commands: [
            {
              name: "theme.stylesheet",
              payload: {},
              atMs,
              result: {
                data: {
                  id: "ink",
                  revision: 1,
                  css_sha256: "ink",
                  css: `.zs-bar { background-color: #ff00ff; }
                    [data-theme-mode="light"][data-user-theme="ink"][data-backdrop-blur="false"] { background-color: #00ffff; }`,
                },
              },
            },
          ],
          topicUpdates: [
            {
              topic: "theme",
              revision: 2,
              atMs: light,
              data: { ...snapshot("ink", 2), dark: false },
            },
            {
              topic: "theme",
              revision: 3,
              atMs: reset,
              data: { ...makeSampleThemeSnapshot(), user_theme: null },
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 3, 0);
      const color = (id: string) => pixel(readCapture(out, "bar-dp-1", id).image, 450, 4);
      expect(color("ink")).toEqual([255, 0, 255, 255]);
      expect(color("light")).toEqual([0, 255, 255, 255]);
      expect(color("default")).toEqual([29, 32, 36, 255]);
    } finally {
      cleanup();
    }
  },
  30000,
);
