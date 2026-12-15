import { expect } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_DESKTOP_WIDGETS } from "../src/desktop-widget-layout.ts";
import type { ThemePresetManifest } from "../src/theme.ts";
import {
  SHELL_TOPIC_ORDER,
  makeClipboardEntry,
  makeClipboardTopic,
  makeIdleTopic,
  makeWallpaperTopic,
  makeAudioTopic,
  makeBlobHandle,
  makeLockTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeNetworkTopic,
  makeNotificationsTopic,
  makePowerTopic,
  makeSampleTelemetrySnapshot,
  makeSampleThemeSnapshot,
  makeSettings,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  assertIsolatedHover,
  buildPublishedShell,
  centerPixel,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  pixel,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  treeNode,
  type PreviewCapture,
} from "./preview-harness.ts";

const id = "nothing-os";
const dir = join(repoRoot, "themes", id);
const manifest = Bun.TOML.parse(readFileSync(join(dir, "theme.toml"), "utf8")) as {
  preset: ThemePresetManifest;
  palette: { dark: unknown };
  typography: unknown;
  shapes: unknown;
  icons: { pack: string };
  motion: { profile: string };
  assets: { glyph: string };
};
const p = manifest.preset;
const glyph = readFileSync(join(dir, manifest.assets.glyph));
const token = new Bun.CryptoHasher("sha256").update(glyph).digest("hex");
const themeSettings = { user_theme: id, motion_scheme: "reduced" };
const quick_settings = { layout: p.quick_settings_layout, tiles: p.quick_settings_tiles };
const desktop_widgets = {
  enabled: true,
  layout_mode: p.desktop_layout,
  bento_items: p.desktop_bento_items,
};
const lock = {
  clock_face: p.lock_clock_face,
  clock_align: p.lock_clock_align,
  clock_weight: p.lock_clock_weight,
  widgets: p.lock_widgets,
};
async function kit(atMs: number) {
  const compiled = await Bun.build({ entrypoints: [join(dir, "theme.css")] });
  const css = `${await compiled.outputs[0]!.text()}\n${readFileSync(join(dir, "dark.css"), "utf8")}`;
  const css_sha256 = new Bun.CryptoHasher("sha256").update(css).digest("hex");
  const user_theme = {
    id,
    name: "Nothing OS",
    source: "system",
    palette_mode: "static",
    mode_coerced: false,
    revision: 1,
    css_sha256,
    css_bytes: Buffer.byteLength(css),
    warnings: [],
    has_preset: true,
    typography: manifest.typography,
    shapes: manifest.shapes,
    icon_pack: manifest.icons.pack,
    motion_profile: manifest.motion.profile,
    assets: { glyph: makeBlobHandle(token, glyph.length) },
  };
  return {
    theme: { dark: true, scheme: manifest.palette.dark, user_theme },
    sheet: {
      name: "theme.stylesheet",
      payload: {},
      atMs,
      result: { data: { id, revision: 1, css_sha256, css } },
    },
  };
}
function capture(out: string, surface: string, name: string) {
  const output = process.env.Z_SHELL_KIT_PREVIEWS;
  if (output) {
    mkdirSync(output, { recursive: true });
    copyFileSync(
      join(out, "captures/surfaces", surface, `${name}.png`),
      join(output, `${name}.png`),
    );
  }
  return readCapture(out, surface, name);
}
const widgets = "widgets-dp-1",
  qs = "panel-quick-settings",
  screen = "lock-dp-1";

function splitBounds(rest: PreviewCapture, cardId: string, id: string, capWidth: number) {
  const card = treeNode(rest.tree, cardId).boundsDevice!;
  const left = treeNode(rest.tree, `qs-tile-${id}`).boundsDevice!;
  const right = treeNode(rest.tree, `qs-open-${id}`).boundsDevice!;
  // Only the outer hairline and the divider sit outside the two hit targets.
  for (const half of [left, right]) {
    expect(half.y).toBe(card.y + 1);
    expect(half.height).toBe(card.height - 2);
  }
  expect(left.x).toBe(card.x + 1);
  expect(left.x + left.width + 1).toBe(right.x);
  expect(right.width).toBe(capWidth);
  expect(right.x + right.width).toBe(card.x + card.width - 1);
  return { left, right };
}

previewTest(
  "Quick Settings hover reaches the clipped edges and stops at the split",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("qs-hover-");
    try {
      const t = createVirtualTimeline();
      t.boot([makeMonitor()]);
      const { theme, sheet } = await kit(t.after());
      t.advance("theme-ready", 200);
      t.click("bar-dp-1", "bar-quick-settings");
      t.capture(qs, "bento-rest", 450);
      t.hover(qs, "qs-tile-bluetooth", "bento-hover-bt-left");
      t.hover(qs, "qs-open-bluetooth", "bento-hover-bt-right");
      t.hover(qs, "qs-tile-wifi", "bento-hover-wifi-paper");
      t.hover(qs, "qs-tile-keep-awake", "signal-hover");
      t.move(qs, "qs-open-settings");
      const themedAt = t.after();
      t.capture(qs, "themed-rest", 450);
      t.hover(qs, "qs-tile-wifi", "themed-hover");
      t.move(qs, "qs-open-settings");
      const resetAt = t.after();
      t.capture(qs, "classic-rest", 450);
      t.hover(qs, "qs-tile-wifi", "classic-m3-hover-left");
      t.hover(qs, "qs-open-wifi", "classic-m3-hover-right");
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "qs-hover",
        {
          initialTopics: {
            theme,
            settings: makeSettings({
              theme: themeSettings,
              quick_settings: {
                layout: "bento",
                tiles: quick_settings.tiles?.map((tile) =>
                  tile.id === "bluetooth" ? { ...tile, polarity: "ink" } : tile,
                ),
              },
            }),
            "system.network": makeNetworkTopic(),
            "system.bluetooth": {
              available: true,
              adapters: [{ path: "/org/bluez/hci0", powered: true, discovering: false }],
              devices: [],
            },
            "system.power": makePowerTopic(),
            "system.audio": makeAudioTopic(),
            "session.idle": makeIdleTopic({ caffeine: true }),
          },
          commands: [sheet],
          topicUpdates: [
            {
              topic: "settings",
              revision: 2,
              atMs: themedAt,
              data: makeSettings({ theme: themeSettings }),
            },
            { topic: "settings", revision: 3, atMs: resetAt, data: makeSettings() },
            { topic: "theme", revision: 2, atMs: resetAt, data: makeSampleThemeSnapshot() },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 10, 0);
      const bento = readCapture(out, qs, "bento-rest");
      const classic = readCapture(out, qs, "classic-rest");
      for (const [rest, card, id, width, prefix] of [
        [bento, "qs-bento-bluetooth", "bluetooth", 42, "bento-hover-bt"],
        [classic, "qs-tile-card-wifi", "wifi", 36, "classic-m3-hover"],
      ] as const) {
        const { left, right } = splitBounds(rest, card, id, width);
        const toggle = capture(out, qs, `${prefix}-left`);
        const open = capture(out, qs, `${prefix}-right`);
        assertIsolatedHover(rest, toggle, `qs-tile-${id}`, right, prefix);
        assertIsolatedHover(rest, open, `qs-open-${id}`, left, prefix);
        const mid = left.y + Math.floor(left.height / 2);
        for (const [hover, x, edge] of [
          [toggle, right.x - 3, left.x + 2],
          [open, right.x + 2, right.x + right.width - 3],
        ] as const) {
          const tint = pixel(hover.image, edge, mid);
          expect(tint[0]!).toBeGreaterThan(pixel(rest.image, edge, mid)[0]!);
          expect(pixel(hover.image, x, left.y + 2)).toEqual(tint);
          expect(pixel(hover.image, x, left.y + left.height - 3)).toEqual(tint);
          if (rest === bento) expect(Math.abs(tint[0]! - (12 + (245 - 12) * 0.08))).toBeLessThan(2);
        }
      }
      splitBounds(classic, "qs-tile-card-profile", "profile", 36);
      const themed = readCapture(out, qs, "themed-rest");
      for (const [rest, hover, card, width] of [
        [bento, capture(out, qs, "bento-hover-wifi-paper"), "qs-bento-wifi", 42],
        [themed, readCapture(out, qs, "themed-hover"), "qs-tile-card-wifi", 36],
      ] as const) {
        const { left, right } = splitBounds(rest, card, "wifi", width);
        const x = left.x + 3;
        const y = left.y + Math.floor(left.height / 2);
        expect(pixel(hover.image, x, y)[0]!).toBeLessThan(pixel(rest.image, x, y)[0]!);
        expect(pixel(hover.image, right.x + 3, y)).toEqual(pixel(rest.image, right.x + 3, y));
      }
      const circle = treeNode(bento.tree, "qs-bento-keep-awake").boundsDevice!;
      const signal = readCapture(out, qs, "signal-hover");
      expect(pixel(signal.image, circle.x + 3, circle.y + 42)[1]!).toBeGreaterThan(
        pixel(bento.image, circle.x + 3, circle.y + 42)[1]!,
      );
      expect(pixel(signal.image, circle.x + 3, circle.y + 3)).toEqual(
        pixel(bento.image, circle.x + 3, circle.y + 3),
      );
    } finally {
      cleanup();
    }
  },
  30000,
);

previewTest(
  "Nothing OS uses live Bento faces, inherits output grids, and restores classic Quick Settings",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("kit-bento-");
    try {
      const t = createVirtualTimeline();
      t.boot([makeMonitor()]);
      const { theme, sheet } = await kit(t.after());
      const blobAt = t.after(35);
      t.capture(widgets, "nothing-bento-desktop", 320);
      t.click("bar-dp-1", "bar-quick-settings");
      t.capture(qs, "nothing-bento-qs-fixed", 450);
      t.click(qs, "qs-bento-dnd");
      const dndAt = t.after();
      t.advance("dnd-reply", 100);
      t.click(qs, "qs-bento-wifi");
      const wifiAt = t.after();
      t.advance("wifi-reply", 100);
      const emptyAt = t.after();
      t.capture(widgets, "empty", 220);
      const migrateAt = t.after();
      t.capture(widgets, "migrate", 220);
      const resetAt = t.after();
      t.capture(qs, "material-classic-qs", 500);
      const settings = (overrides: Record<string, unknown>) =>
        makeSettings({
          theme: themeSettings,
          quick_settings,
          desktop_widgets: { ...DEFAULT_DESKTOP_WIDGETS, ...desktop_widgets, ...overrides },
        });
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bento",
        {
          initialTopics: {
            theme,
            settings: settings({ outputs: { "DP-1": { items: [] } } }),
            "desktop.media": makeMediaTopic([makeMediaPlayer()]),
            "system.telemetry": makeSampleTelemetrySnapshot({ includeGpu: true }),
            "system.power": makePowerTopic(),
            "system.audio": makeAudioTopic(),
            "system.network": makeNetworkTopic({
              activeApId: null,
              activeSsid: null,
              ethernet: [{ interface: "eth0", carrier: true }],
            }),
            "system.bluetooth": {
              available: true,
              adapters: [{ path: "/org/bluez/hci0", powered: true, discovering: false }],
              devices: [],
            },
            "session.idle": makeIdleTopic({ caffeine: true }),
            wallpaper: makeWallpaperTopic(null, 1),
            clipboard: makeClipboardTopic([makeClipboardEntry(1, "Example")]),
            "desktop.notifications": makeNotificationsTopic(),
          },
          commands: [
            sheet,
            {
              socket: "host",
              name: "theme.fetch-blob",
              payload: { token },
              atMs: blobAt,
              result: { data: { mime: "image/png", byte_len: glyph.length, bytes: [...glyph] } },
            },
            { name: "notifications.set-dnd", payload: { dnd: true }, atMs: dndAt },
            { name: "network.wifi.set-enabled", payload: { enabled: false }, atMs: wifiAt },
          ],
          topicUpdates: [
            {
              topic: "settings",
              revision: 2,
              atMs: emptyAt,
              data: settings({ outputs: { "DP-1": { items: [], bento_items: [] } } }),
            },
            {
              topic: "settings",
              revision: 3,
              atMs: migrateAt,
              data: settings({
                bento_items: [],
                items: [{ id: "clock-weather", side: "left", row: 0, col: 0 }],
              }),
            },
            { topic: "settings", revision: 4, atMs: resetAt, data: makeSettings() },
            { topic: "theme", revision: 2, atMs: resetAt, data: makeSampleThemeSnapshot() },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 5, 0);
      const desktop = capture(out, widgets, "nothing-bento-desktop");
      const panel = capture(out, qs, "nothing-bento-qs-fixed");
      const classic = capture(out, qs, "material-classic-qs");
      expectNodes(desktop.tree, [
        "bento-dial",
        "bento-digits",
        "bento-date",
        "bento-monitor",
        "bento-vinyl",
        "bento-charge",
        "bento-compass",
      ]);
      expect(hasText(desktop.tree, "Ambient Flow")).toBe(true);
      expect(hasText(desktop.tree, "84%")).toBe(true);
      const sticker = treeNode(desktop.tree, "bento-compass").boundsDevice!;
      expect(pixel(desktop.image, sticker.x + 2, sticker.y + 2)[3]).toBe(0);
      expect(
        pixel(
          desktop.image,
          Math.floor(sticker.x + sticker.width / 2),
          Math.floor(sticker.y + sticker.height / 2),
        )[3],
      ).toBe(255);
      const wifi = treeNode(panel.tree, "qs-bento-wifi").boundsDevice!;
      const dnd = treeNode(panel.tree, "qs-bento-dnd").boundsDevice!;
      expect(wifi).toMatchObject({ width: 178, height: 84 });
      expect(dnd).toMatchObject({ width: 84, height: 84 });
      for (const id of ["wallpaper", "clipboard"]) {
        expect(treeNode(panel.tree, `qs-bento-${id}`).boundsDevice).toMatchObject({
          width: 178,
          height: 84,
        });
      }
      expect(hasText(panel.tree, "1 ENTRY")).toBe(true);
      expect(hasText(panel.tree, "1 WALLPAPER")).toBe(true);
      const ring = treeNode(panel.tree, "signal-wifi").boundsDevice!;
      expect(ring).toMatchObject({ width: 7, height: 7 });
      expect(centerPixel(panel.image, ring)).toEqual([243, 243, 245, 255]);
      expect(pixel(panel.image, ring.x + 3, ring.y)).toEqual([215, 25, 33, 255]);
      const dot = treeNode(panel.tree, "signal-bluetooth").boundsDevice!;
      expect(dot).toMatchObject({ width: 7, height: 7 });
      expect(centerPixel(panel.image, dot)).toEqual([215, 25, 33, 255]);
      expectNodes(panel.tree, ["signal-keep-awake"]);
      expectNodes(classic.tree, ["qs-tile-card-wifi", "qs-tile-card-profile"]);
      expect(hasNode(classic.tree, "qs-bento-dnd")).toBe(false);
      expect(hasNode(readCapture(out, widgets, "empty").tree, "bento-dial")).toBe(false);
      expectNodes(readCapture(out, widgets, "migrate").tree, ["bento-clock-weather-left-0-0"]);
    } finally {
      cleanup();
    }
  },
  30000,
);

previewTest(
  "portrait migration fits the full legacy layout beside a left bar",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("portrait-bento-");
    try {
      const t = createVirtualTimeline();
      t.boot([makeMonitor("dp-1", "DP-1", 1080, 1920)]);
      const { theme, sheet } = await kit(t.after());
      t.advance("theme-ready", 100);
      const atMs = t.after();
      const settings = { theme: themeSettings, bar: { position: "left" } };
      const loadedAt = t.after(100);
      const quotaTopic = "plugin.z-shell.ai-usage.quotas";
      const quotaId = SHELL_TOPIC_ORDER.length + 3;
      t.capture(widgets, "portrait-migrated-bento", 400);
      t.capture("bar-dp-1", "portrait-bar");
      const presetAt = t.after();
      const unsubscribeAt = t.after(60);
      t.capture(widgets, "portrait-preset", 300);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "portrait",
        {
          initialTopics: {
            theme,
            settings: makeSettings(settings),
            "desktop.media": makeMediaTopic([makeMediaPlayer()]),
            "system.telemetry": makeSampleTelemetrySnapshot({ includeGpu: true }),
            "session.idle": makeIdleTopic({ caffeine: true }),
            "system.network": makeNetworkTopic(),
            "system.audio": makeAudioTopic(),
            "system.power": makePowerTopic(),
          },
          topicUpdates: [
            {
              topic: "settings",
              revision: 2,
              atMs,
              data: makeSettings({
                ...settings,
                desktop_widgets: {
                  ...DEFAULT_DESKTOP_WIDGETS,
                  enabled: true,
                  layout_mode: "bento",
                  bento_items: [],
                },
              }),
            },
            {
              topic: "settings",
              revision: 3,
              atMs: presetAt,
              data: makeSettings({
                ...settings,
                desktop_widgets: { ...DEFAULT_DESKTOP_WIDGETS, ...desktop_widgets },
              }),
            },
          ],
          commands: [
            sheet,
            {
              socket: "host",
              name: "state.get-table",
              payload: { key: "quick_tasks", fresh: true },
              atMs: loadedAt,
              result: {
                data: {
                  key: "quick_tasks",
                  value: {
                    version: 1,
                    next_id: 2,
                    items: [{ id: 1, text: "Review agenda", done: false }],
                  },
                },
              },
            },
            {
              socket: "host",
              name: "theme.fetch-blob",
              payload: { token },
              atMs: unsubscribeAt,
              result: { data: { mime: "image/png", byte_len: glyph.length, bytes: [...glyph] } },
            },
          ],
          publicTopicUnsubscribes: [{ topic: quotaTopic, id: quotaId + 1, atMs: unsubscribeAt }],
          publicTopicSubscriptions: [
            {
              topic: quotaTopic,
              id: quotaId,
              atMs: loadedAt,
              data: {
                quotas: [{ remainingPercent: 72, resetsAt: null }],
                stale: false,
                offlineBlocked: false,
                lastError: null,
              },
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 3, 0);
      const preset = readCapture(out, widgets, "portrait-preset");
      expect(treeNode(preset.tree, "bento-digits").boundsDevice?.width).toBe(120);
      const desktop = capture(out, widgets, "portrait-migrated-bento");
      const bar = capture(out, "bar-dp-1", "portrait-bar");
      expect(desktop.image.width).toBe(1080);
      expect(desktop.image.height).toBe(1920);
      expect(bar.image.height).toBe(1920);
      for (const { id, side, row, col } of DEFAULT_DESKTOP_WIDGETS.items) {
        const tile = treeNode(desktop.tree, `bento-${id}-${side}-${row}-${col}`);
        const bounds = tile.boundsDevice!;
        expect(bounds.x).toBeGreaterThanOrEqual(bar.image.width);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(1080);
        expect(bounds.height).toBeGreaterThanOrEqual(
          id === "ai-quota" || id === "keep-awake" ? 92 : 196,
        );
        const descendants = new Set([tile.token]);
        for (const child of desktop.tree.nodes) {
          if (!child.parent || !descendants.has(child.parent)) continue;
          descendants.add(child.token);
          if (!child.boundsDevice) continue;
          const { y, height } = child.boundsDevice;
          expect(y, id).toBeGreaterThanOrEqual(bounds.y);
          expect(y + height, id).toBeLessThanOrEqual(bounds.y + bounds.height);
        }
      }
      for (const text of ["Ambient Flow", "72%", "1 open"])
        expect(hasText(desktop.tree, text), text).toBe(true);
      expect(desktop.tree.nodes.some((n) => n.text?.startsWith("RAM "))).toBe(true);
    } finally {
      cleanup();
    }
  },
  30000,
);

previewTest(
  "Trusted analog and serif ambient clocks leave the password stage intact",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("kit-lock-");
    try {
      const t = createVirtualTimeline();
      t.boot([makeMonitor()]);
      const { theme, sheet } = await kit(t.after());
      const lockAt = t.after(120);
      t.capture(screen, "nothing-lock-analog", 850);
      const serifAt = t.after();
      t.capture(screen, "nothing-lock-serif", 350);
      t.click(screen, "lock-wake");
      t.capture(screen, "auth", 850);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "lock",
        {
          sessionLock: { outcome: "locked" },
          initialTopics: {
            theme,
            settings: makeSettings({ theme: themeSettings, lock }),
            "system.power": makePowerTopic(),
            "desktop.media": makeMediaTopic([makeMediaPlayer()]),
          },
          commands: [sheet],
          topicUpdates: [
            { topic: "session.lock", revision: 2, atMs: lockAt, data: makeLockTopic("locked", 1) },
            {
              topic: "settings",
              revision: 2,
              atMs: serifAt,
              data: makeSettings({
                theme: themeSettings,
                lock: { ...lock, clock_face: "serif", widgets: ["date"] },
              }),
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 3, 0);
      const analog = capture(out, screen, "nothing-lock-analog"),
        serif = capture(out, screen, "nothing-lock-serif");
      expect(hasText(analog.tree, "84% · Discharging")).toBe(true);
      expect(hasText(serif.tree, "84% · Discharging")).toBe(false);
      expect(serif.tree.nodes.some((n) => /^\d\d:\d\d/.test(n.text ?? ""))).toBe(true);
      expectNodes(readCapture(out, screen, "auth").tree, [
        "lock-password-capsule",
        "lock-auth-stage",
      ]);
    } finally {
      cleanup();
    }
  },
  30000,
);

previewTest(
  "Appearance previews the kit and applies and undoes only checked sections in one patch each",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("kit-preset-");
    try {
      const surface = "settings-window";
      const t = createVirtualTimeline();
      t.boot([makeMonitor()]);
      const { theme, sheet } = await kit(t.after());
      t.advance("theme", 150);
      const listAt = t.after(),
        presetAt = t.after(30);
      t.control(
        ["settings", "appearance"],
        '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
      );
      t.capture(surface, "preview", 300);
      t.click(surface, "preset-quick_settings");
      t.advance("exclude", 150);
      t.click(surface, "preset-apply");
      const applyAt = t.after();
      t.capture(surface, "applied", 300);
      t.click(surface, "preset-undo");
      const undoAt = t.after();
      t.capture(surface, "restored", 300);
      t.wheel(surface, "settings-appearance-pane", 650);
      t.capture(surface, "controls", 400);
      t.click(surface, "lock-face-serif");
      const faceAt = t.after();
      t.advance("face-reply", 100);
      t.click(surface, "lock-align-right");
      const alignAt = t.after();
      t.advance("align-reply", 100);
      t.click(surface, "qs-layout-bento");
      const quickAt = t.after();
      t.advance("quick-reply", 100);
      t.click(surface, "desktop-layout-bento");
      const desktopAt = t.after();
      t.capture(surface, "picked", 300);
      const original = {
        clock_face: "dot",
        clock_align: "left",
        clock_weight: "medium",
        widgets: [],
      };
      const settings = makeSettings({
        theme: { ...themeSettings, backdrop_blur: true, icon_pack: "tabler" },
        lock: original,
      });
      const patch = {
        theme: {
          icon_pack: "nothing",
          motion_profile: "mechanical",
          shape_recipe: "circle",
          backdrop_blur: false,
        },
        desktop_widgets,
        lock,
      };
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "preset",
        {
          initialTopics: { theme, settings },
          commands: [
            sheet,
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
              result: { data: { themes: [], search_dirs: [] } },
            },
            {
              name: "theme.preset",
              payload: { id: null },
              atMs: presetAt,
              result: { data: { id, name: "Nothing OS", preset: p } },
            },
            { socket: "host", name: "settings.patch", payload: patch, atMs: applyAt },
            {
              socket: "host",
              name: "theme.fetch-blob",
              payload: { token },
              atMs: applyAt + 30,
              result: { data: { mime: "image/png", byte_len: glyph.length, bytes: [...glyph] } },
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: {
                theme: {
                  icon_pack: "tabler",
                  motion_profile: null,
                  shape_recipe: null,
                  backdrop_blur: true,
                },
                desktop_widgets: { enabled: false, layout_mode: "classic", bento_items: [] },
                lock: original,
              },
              atMs: undoAt,
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { lock: { clock_face: "serif" } },
              atMs: faceAt,
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { lock: { clock_align: "right" } },
              atMs: alignAt,
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { quick_settings: { layout: "bento" } },
              atMs: quickAt,
            },
            {
              socket: "host",
              name: "settings.patch",
              payload: { desktop_widgets: { layout_mode: "bento" } },
              atMs: desktopAt,
            },
          ],
          topicUpdates: [
            {
              topic: "settings",
              revision: 2,
              atMs: applyAt,
              data: makeSettings({
                ...patch,
                theme: { ...themeSettings, ...patch.theme },
                desktop_widgets: { ...DEFAULT_DESKTOP_WIDGETS, ...desktop_widgets },
              }),
            },
            { topic: "settings", revision: 3, atMs: undoAt, data: settings },
            {
              topic: "settings",
              revision: 4,
              atMs: faceAt,
              data: { ...settings, lock: { ...original, clock_face: "serif" } },
            },
            {
              topic: "settings",
              revision: 5,
              atMs: alignAt,
              data: {
                ...settings,
                lock: { ...original, clock_face: "serif", clock_align: "right" },
              },
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 5, 0);
      const preview = readCapture(out, surface, "preview");
      expectNodes(preview.tree, ["preset-preview", "preset-apply"]);
      expect(hasText(preview.tree, "Wi-Fi")).toBe(true);
      expectNodes(readCapture(out, surface, "applied").tree, ["preset-undo"]);
      expect(hasNode(readCapture(out, surface, "restored").tree, "preset-undo")).toBe(false);
      const timeX = (name: string) =>
        readCapture(out, surface, name).tree.nodes.find(
          (n) => n.kind === "text" && n.text === "10:10",
        )!.boundsDevice!.x;
      expect(timeX("picked")).toBeGreaterThan(timeX("controls"));
    } finally {
      cleanup();
    }
  },
  30000,
);
