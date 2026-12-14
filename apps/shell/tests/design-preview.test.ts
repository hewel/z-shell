import { beforeAll, describe, expect } from "bun:test";
import { join } from "node:path";

import type { PublishedApplication } from "@hewel/zgui-build";
import {
  makeAudioSink,
  makeAudioTopic,
  makeBlobHandle,
  makeClipboardEntry,
  makeClipboardTopic,
  makeIdleRule,
  makeIdleTopic,
  makeImeTopic,
  makeLightTheme,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeNetworkTopic,
  makeNotification,
  makeNotificationsTopic,
  makeOutput,
  makeOutputsTopic,
  makePolkitPrompt,
  makePolkitTopic,
  makePowerTopic,
  makeSamplePluginsTopicSnapshot,
  makeSampleTelemetrySnapshot,
  makeSettings,
  makeSolidPngBytes,
  makeTrayItem,
  makeTrayMenuNode,
  emptyThemeList,
  makeWallpaperCatalog,
  makeWallpaperTopic,
  makeWindow,
  makeWorkspacesTopic,
  writePreviewScenario,
  type FixtureCommandExpectation,
} from "./fixture-builder.ts";
import {
  assertCardHover,
  assertIsolatedHover,
  assertMinHitTargets,
  assertPopupChrome,
  assertRoundedBlurStrips,
  assertRoundedHoverCorners,
  assertSameBounds,
  blurRegionCoversPoint,
  blurRegionIntersectsRect,
  buildPublishedShell,
  createBlurProfile,
  centerPixel,
  createPreviewWorkspace,
  createVirtualTimeline,
  diffNode,
  diffRegionPixels,
  expectCleanPreview,
  expectNodes,
  hasNode,
  maxRowAlpha,
  pixel,
  previewAvailable,
  previewSurfaces,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
  type DeviceBounds,
} from "./preview-harness.ts";

let published: PublishedApplication;

const defaultApps = {
  available: true,
  count: 2,
  pinned_apps: ["org.example.editor", "org.example.browser"],
  apps: [
    {
      id: "org.example.editor",
      title: "Editor",
      startup_wm_class: "org.example.editor",
      icon: null,
    },
    {
      id: "org.example.browser",
      title: "Browser",
      startup_wm_class: "org.example.browser",
      icon: null,
    },
  ],
};
const defaultIme = makeImeTopic({
  mode: "indicator_only",
  active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
  group_ims: [{ unique_name: "keyboard-us", label: "English", short_label: "EN" }],
});

const centerY = (b: DeviceBounds) => b.y + b.height / 2;
const launcherReply = (
  query_id: number,
  items: readonly (readonly [
    string,
    string,
    string?,
    {
      readonly pinned?: boolean;
      readonly actions?: readonly { readonly action_id: string; readonly title: string }[];
    }?,
  ])[],
) => ({
  data: {
    query_id,
    items: items.map(([item_id, title, subtitle, opts]) => ({
      provider_id: "desktop",
      item_id,
      title,
      ...(subtitle ? { subtitle } : {}),
      icon: null,
      actions: opts?.actions ?? [],
      score: 0,
      ...(opts?.pinned === undefined ? {} : { pinned: opts.pinned }),
    })),
  },
});
const blobCmd = (
  name: string,
  token: string,
  bytes: number[],
  atMs: number,
  id?: number,
): FixtureCommandExpectation => ({
  socket: "host",
  ...(id === undefined ? {} : { id }),
  name,
  payload: { token },
  atMs,
  result: { data: { mime: "image/png", byte_len: bytes.length, bytes } },
});
const makeShowcaseTopics = (overrides: Record<string, unknown> = {}) => ({
  "wayland.outputs": makeOutputsTopic(makeOutput(1, "HDMI-A-1", 1280, 720)),
  "wayland.workspaces": makeWorkspacesTopic([
    { id: 1, name: "design" },
    { id: 2, name: "main", active: true },
    { id: 3, name: "chat", urgent: true },
    { id: 4, name: "4" },
  ]),
  "wayland.windows": {
    capability: "connected",
    windows: [
      makeWindow(
        10,
        "org.example.editor",
        "VeryLongProjectName — crates/z-shell-theme/src/palette.rs — Extremely Verbose Editor Window Title That Must Truncate",
        { activated: true },
      ),
      makeWindow(11, "org.example.browser", "Paper — z-shell"),
    ],
  },
  "desktop.apps": defaultApps,
  "desktop.notifications": makeNotificationsTopic(
    [],
    [makeNotification(1, { summary: "Update ready", body: "Concentric badge cap check" })],
  ),
  "desktop.ime": defaultIme,
  "desktop.media": makeMediaTopic([
    makeMediaPlayer("spotify", {
      metadata: {
        title:
          "An Exceptionally Long Ambient Track Title Designed To Test Bar Collision Constraints",
        artists: ["Synthetic Orchestra Featuring Extra Guests"],
        album: "Geometry Verification",
        length_us: 240_000_000,
      },
    }),
  ]),
  "system.audio": makeAudioTopic(0.65),
  "system.power": makePowerTopic(),
  "session.idle": makeIdleTopic({
    rules: [
      makeIdleRule("lock", "lock", 300),
      makeIdleRule("dpms", "screen_off", 600, { locked_timeout_seconds: 30 }),
    ],
  }),
  settings: makeSettings({ bar: { style: "floating" }, theme: { backdrop_blur: true } }),
  ...overrides,
});

describe("apps/shell design geometry & pixel lint", () => {
  beforeAll(async () => {
    if (!previewAvailable) return;
    published = await buildPublishedShell();
  });

  // 1. Capture prefix: z-shell-preview-design (bar, dock, qs, cal, media, settings, power, launcher)
  previewTest(
    "Design geometry & pixel lint: hit targets, shadow bleed, corner transparency, dock alignment, hover stability, and width tiers",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-");
      try {
        const t = createVirtualTimeline();
        t.boot([makeMonitor("HDMI-A-1", "HDMI-A-1", 1280, 720)]);
        t.capture("bar-hdmi-a-1", "bar");
        t.capture("dock-hdmi-a-1", "dock");
        t.hover("dock-hdmi-a-1", "dock-app-org.example.editor", "dock-hover", 250);

        t.click("bar-hdmi-a-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs", 450);
        t.click("panel-quick-settings", "qs-battery-row");
        t.capture("panel-quick-settings", "qs-battery", 400);

        t.click("bar-hdmi-a-1", "bar-clock");
        t.capture("panel-calendar", "cal", 450);

        const mediaRefreshAt = t.after(20);
        t.click("bar-hdmi-a-1", "bar-media");
        t.capture("panel-media", "media", 250);

        const wpListAt = t.after(20);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.capture("settings-window", "settings", 250);
        for (const tab of ["bar", "idle", "power"] as const) {
          t.click("settings-window", `settings-nav-${tab}`);
          t.capture("settings-window", `settings-${tab}`, 250);
        }
        t.control(["settings", "close"], '{"settingsWindowOpen":false}');
        t.advance("settings-close", 100);

        t.control(["power", "poweroff"], '{"pendingPowerAction":"poweroff"}');
        t.capture("power-dialog", "power", 450);

        const launcherAt = t.after(20);
        t.control(["panel", "launcher"], '{"activePanel":"launcher"}');
        t.capture("launcher-overlay", "launcher", 350);

        t.click("bar-hdmi-a-1", "bar-overview");
        t.capture("overview-overlay", "overview", 450);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-geometry-lint",
          {
            initialTopics: makeShowcaseTopics(),
            commands: [
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: mediaRefreshAt },
              {
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpListAt,
                result: { total: 0, items: [] },
              },
              emptyThemeList(wpListAt),
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: launcherAt,
                result: launcherReply(1, [
                  [
                    "org.example.editor",
                    "Editor",
                    "Code editor and workspace",
                    {
                      pinned: true,
                      actions: [{ action_id: "new-window", title: "New Window" }],
                    },
                  ],
                  ["org.example.browser", "Browser", "Web browser", { pinned: true }],
                  [
                    "org.example.terminal",
                    "Alacritty",
                    "GPU-accelerated terminal",
                    { pinned: false },
                  ],
                  ["org.example.files", "Files", "Browse local folders", { pinned: false }],
                  ["org.example.music", "Spotify", "Music & podcasts", { pinned: false }],
                ]),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 14, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const caps = {
          bar: cap("bar-hdmi-a-1", "bar"),
          dock: cap("dock-hdmi-a-1", "dock"),
          qs: cap("panel-quick-settings", "qs"),
          "qs-battery": cap("panel-quick-settings", "qs-battery"),
          cal: cap("panel-calendar", "cal"),
          media: cap("panel-media", "media"),
          settings: cap("settings-window", "settings"),
          "settings-bar": cap("settings-window", "settings-bar"),
          "settings-idle": cap("settings-window", "settings-idle"),
          "settings-power": cap("settings-window", "settings-power"),
          power: cap("power-dialog", "power"),
          launcher: cap("launcher-overlay", "launcher"),
          overview: cap("overview-overlay", "overview"),
        };
        for (const [label, c] of Object.entries(caps)) assertMinHitTargets(c.tree, label);

        const { bar, dock, qs, cal, media, settings, power, launcher, overview } = caps;
        expect(maxRowAlpha(bar.image, 0)).toBeLessThanOrEqual(8);
        expect(maxRowAlpha(bar.image, bar.image.height - 1)).toBeLessThanOrEqual(8);
        expect(maxRowAlpha(dock.image, 0)).toBeLessThanOrEqual(8);

        assertPopupChrome(qs, "panel-root-quick-settings", "qs", {
          width: 396,
          maxHeight: 760,
          blurRadius: 22,
        });
        assertPopupChrome(caps["qs-battery"], "panel-root-quick-settings", "qs-battery", {
          width: 396,
          maxHeight: 760,
          blurRadius: 22,
        });
        assertPopupChrome(cal, "panel-root-calendar", "cal", { width: 804, maxHeight: 400 });
        const calendar = treeNode(cal.tree, "panel-root-calendar").boundsLogical!;
        const notifications = treeNode(cal.tree, "panel-root-notifications").boundsLogical!;
        expect([calendar.width, calendar.height]).toEqual([396, 400]);
        expect(notifications).toEqual({ ...calendar, x: calendar.x + calendar.width + 12 });
        const blur = cal.frame.blurRegion;
        if (!Array.isArray(blur)) throw new Error("Expected separate clock panel blur regions");
        for (const card of [calendar, notifications]) {
          assertRoundedBlurStrips(
            blur.filter((strip) => strip.x >= card.x && strip.x < card.x + card.width),
            card,
            22,
            "clock panel",
          );
        }
        const gap = {
          x: calendar.x + calendar.width,
          y: calendar.y,
          width: 12,
          height: calendar.height,
        };
        expect(blurRegionIntersectsRect(blur, gap)).toBe(false);
        expect(pixel(cal.image, gap.x + 6, centerY(gap))[3]).toBeLessThan(128);
        assertPopupChrome(media, "panel-root-media", "media", {
          width: 396,
          maxHeight: 420,
          blurRadius: 22,
        });

        expect(Array.isArray(bar.frame.blurRegion)).toBe(true);
        assertRoundedBlurStrips(
          dock.frame.blurRegion,
          treeNode(dock.tree, "dock-root-HDMI-A-1").boundsLogical!,
          22,
          "dock blur",
        );
        expect(settings.frame.blurRegion).toBe("none");
        expect(treeNode(settings.tree, "settings-blur-protocol").text).toBe(
          "None (solid fallback)",
        );

        for (const [cx, cy] of [
          [0, 0],
          [819, 0],
          [0, 599],
          [819, 599],
        ] as const)
          expect(pixel(settings.image, cx, cy)[3]).toBe(255);
        for (const c of [
          settings,
          caps["settings-bar"],
          caps["settings-idle"],
          caps["settings-power"],
        ])
          expect([c.image.width, c.image.height]).toEqual([820, 600]);
        expect(Math.round(treeNode(settings.tree, "settings-sidebar").boundsLogical!.width)).toBe(
          216,
        );
        expect(
          Math.round(treeNode(settings.tree, "settings-content-pane").boundsLogical!.width),
        ).toBe(604);

        const dockCap = treeNode(dock.tree, "dock-root-HDMI-A-1").boundsLogical!;
        const dockDev = treeNode(dock.tree, "dock-root-HDMI-A-1").boundsDevice!;
        const dockLauncher = treeNode(dock.tree, "dock-launcher").boundsLogical!;
        expect(Math.abs(centerY(dockLauncher) - centerY(dockCap))).toBeLessThanOrEqual(1);
        expect(
          pixel(dock.image, Math.round(dockDev.x + 8), Math.round(dockDev.y + 8))[3],
        ).toBeGreaterThanOrEqual(200);
        for (const id of ["org.example.editor", "org.example.browser"]) {
          expect(
            Math.abs(
              centerY(treeNode(dock.tree, `dock-app-${id}`).boundsLogical!) - centerY(dockLauncher),
            ),
          ).toBeLessThanOrEqual(1);
        }
        const dockHover = cap("dock-hdmi-a-1", "dock-hover");
        assertSameBounds(
          treeNode(dock.tree, "dock-app-org.example.editor").boundsLogical!,
          treeNode(dockHover.tree, "dock-app-org.example.editor").boundsLogical!,
          "dock hover",
        );

        const launcherCard = treeNode(launcher.tree, "launcher-card").boundsLogical!;
        expect(Math.round(launcherCard.width)).toBe(652);
        assertRoundedBlurStrips(launcher.frame.blurRegion, launcherCard, 22, "launcher blur");
        const lBar = treeNode(launcher.tree, "launcher-search-bar").boundsLogical!;
        const lEsc = treeNode(launcher.tree, "launcher-esc-badge").boundsLogical!;
        expect(Math.abs(centerY(lEsc) - centerY(lBar))).toBeLessThanOrEqual(1);
        expect(Math.round(treeNode(overview.tree, "overview-card").boundsLogical!.width)).toBe(684);
        const workspaceLabels = overview.tree.nodes
          .filter((node) => node.kind === "text")
          .map((node) => node.text);
        expect(workspaceLabels).toContain("design");
        expect(workspaceLabels.filter((label) => label === "4")).toHaveLength(1);
        expect(workspaceLabels).not.toContain("Workspace 4");
        expect(Math.round(treeNode(power.tree, "power-dialog-card").boundsLogical!.width)).toBe(
          360,
        );
        expect(Math.round(treeNode(power.tree, "power-dialog-confirm").boundsLogical!.height)).toBe(
          34,
        );

        const activeWin = treeNode(bar.tree, "bar-active-window").boundsLogical!;
        const clock = treeNode(bar.tree, "bar-clock").boundsLogical!;
        const barMedia = treeNode(bar.tree, "bar-media").boundsLogical!;
        expect(activeWin.x + activeWin.width).toBeLessThanOrEqual(clock.x);
        expect(clock.x + clock.width).toBeLessThanOrEqual(barMedia.x);

        const sliders = qs.tree.nodes.filter((n) => n.role === "slider" && n.boundsLogical);
        expect(sliders.length).toBeGreaterThanOrEqual(2);
        for (const s of sliders.slice(1))
          expect([s.boundsLogical!.x, s.boundsLogical!.width]).toEqual([
            sliders[0]!.boundsLogical!.x,
            sliders[0]!.boundsLogical!.width,
          ]);
        for (const [c, id] of [
          [qs, "qs-main"],
          [cal, "panel-calendar"],
          [cal, "cal-notif-scroll"],
          [caps["settings-bar"], "settings-content-pane"],
        ] as const) {
          const m = treeNode(c.tree, id).scrollMetrics;
          if (m) expect(m.overflowY, id).toBe(false);
        }
        const barPane = treeNode(caps["settings-bar"].tree, "settings-bar-pane").boundsLogical!;
        expect(barPane.y + barPane.height).toBeLessThanOrEqual(600);

        const chip = treeNode(media.tree, "media-player-spotify").boundsDevice!;
        const playBtn = treeNode(media.tree, "media-play-pause").boundsDevice!;
        expect(
          pixel(media.image, Math.round(chip.x + 5), Math.round(chip.y + chip.height / 2)),
        ).not.toEqual(
          pixel(
            media.image,
            Math.round(playBtn.x + 12),
            Math.round(playBtn.y + playBtn.height / 2),
          ),
        );
        expect(treeNode(qs.tree, "qs-avatar-fallback").boundsDevice).toBeDefined();
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 2. Capture prefix: z-shell-preview-design-docked (bar-docked, polkit-23)
  previewTest(
    "Docked Top Bar (38px), Polkit 23 Auth Prompt (360px), and Reduced Motion surface checks",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-docked-");
      try {
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);
        t.capture("bar-dp-1", "bar-docked");

        const mediaRefreshAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.capture("panel-media", "media-reduced", 120);
        t.capture("panel-media", "media-reduced-t180", 180);

        const polkitAt = t.after(15);
        t.capture("polkit-dialog", "polkit-23", 150);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-docked",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "wayland.workspaces": makeWorkspacesTopic([
                { id: 1, name: "design" },
                { id: 2, name: "main", active: true },
              ]),
              settings: makeSettings({
                bar: { style: "docked", gaps: 0, dock_enabled: false },
                theme: { motion_scheme: "reduced" },
              }),
              "desktop.notifications": makeNotificationsTopic([], [makeNotification(1)]),
              "desktop.ime": defaultIme,
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("spotify", {
                  position_us: 90_000_000,
                  metadata: {
                    title: "Reduced Motion Track",
                    album: "Calm",
                    length_us: 180_000_000,
                  },
                }),
              ]),
            },
            topicUpdates: [
              {
                atMs: polkitAt,
                topic: "session.polkit",
                revision: 2,
                data: makePolkitTopic(
                  makePolkitPrompt(7, {
                    action_id: "org.freedesktop.systemd1.manage-units",
                    message: "Authentication is required to restart system services.",
                    details: { unit: "NetworkManager.service" },
                  }),
                ),
              },
            ],
            commands: [
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: mediaRefreshAt },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 4, 0);

        const barDocked = readCapture(out, "bar-dp-1", "bar-docked");
        const mediaRed = readCapture(out, "panel-media", "media-reduced");
        const mediaRed180 = readCapture(out, "panel-media", "media-reduced-t180");
        const polkit = readCapture(out, "polkit-dialog", "polkit-23");

        expect([barDocked.image.width, barDocked.image.height]).toEqual([1440, 38]);
        expect(barDocked.frame.blurRegion).toBe("none");
        expect(treeNode(barDocked.tree, "ws-2").text).toBe("2");
        const wsWell = treeNode(barDocked.tree, "bar-workspaces").boundsDevice!;
        expect(
          pixel(barDocked.image, Math.round(wsWell.x + 1), Math.round(wsWell.y + 4)),
        ).not.toEqual(pixel(barDocked.image, 4, 4));

        expect(Math.round(treeNode(mediaRed.tree, "panel-root-media").boundsLogical!.width)).toBe(
          396,
        );
        expect(pixel(mediaRed.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expect(diffNode(mediaRed, mediaRed180, "media-player-eq-spotify")).toBe(0);
        expect(diffNode(mediaRed, mediaRed180, "media-cover-fallback")).toBe(0);

        expect(Math.round(treeNode(polkit.tree, "polkit-card").boundsLogical!.width)).toBe(360);
        expect(Math.round(treeNode(polkit.tree, "polkit-submit").boundsLogical!.height)).toBe(34);
        expect(treeNode(polkit.tree, "polkit-action-id").text).toBe(
          "org.freedesktop.systemd1.manage-units",
        );
        for (const [k, c] of Object.entries({
          "bar-docked": barDocked,
          "media-reduced": mediaRed,
          "polkit-23": polkit,
        }))
          assertMinHitTargets(c.tree, k);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 3. Capture prefix: z-shell-preview-design-vertical (bar-left, bar-left-docked-active)
  previewTest(
    "Vertical Left Bar (09B/09D) geometry, nested containment, cutout dot, and long nested tray menu",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-vertical-",
      );
      try {
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)], 250);
        t.capture("bar-dp-1", "bar-left");
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-left", 450);
        const dockedAt = t.after(10);
        t.advance("docked-apply", 80);
        t.click("bar-dp-1", "bar-clock");
        t.capture("bar-dp-1", "bar-left-docked-active", 450);
        t.click("bar-dp-1", "tray-item-razer", "secondary");
        t.capture("tray-menu", "tray-menu-long", 450);

        const rates = [
          "125 Hz (8 msec latency)",
          "500 Hz (2 msec latency)",
          "1000 Hz (1 msec latency)",
          "2000 Hz (0.5 msec latency)",
          "4000 Hz (0.25 msec latency)",
          "8000 Hz (0.125 msec latency)",
        ];
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-vertical",
          {
            initialTopics: {
              "wayland.workspaces": makeWorkspacesTopic(
                [1, 2, 3, 4].map((id) => ({
                  id,
                  idStr: null,
                  coordinates: [0, id - 1],
                  active: id === 1,
                })),
              ),
              "desktop.tray": {
                available: true,
                items: [
                  makeTrayItem("razer", {
                    title: "Polychromatic",
                    category: "Hardware",
                    menu: {
                      revision: 1,
                      root: makeTrayMenuNode(0, null, {
                        children: [
                          makeTrayMenuNode(1, "Razer Viper V3 Pro (Wireless)", {
                            children: [
                              makeTrayMenuNode(2, "Poll Rate", {
                                children: rates.map((label, i) =>
                                  makeTrayMenuNode(3 + i, label, {
                                    toggle_type: "radio",
                                    toggle_state: i === 2 ? 1 : 0,
                                  }),
                                ),
                              }),
                              makeTrayMenuNode(9, "Sleep mode after"),
                              makeTrayMenuNode(10, "Battery saver threshold"),
                            ],
                          }),
                        ],
                      }),
                    },
                  }),
                ],
              },
              "desktop.notifications": makeNotificationsTopic(
                [],
                [makeNotification(1), makeNotification(2)],
              ),
              "desktop.ime": defaultIme,
              settings: makeSettings({
                bar: { position: "left", style: "floating" },
                theme: { backdrop_blur: true },
              }),
            },
            topicUpdates: [
              {
                atMs: dockedAt,
                topic: "settings",
                revision: 2,
                data: makeSettings({
                  bar: {
                    position: "left",
                    style: "docked",
                    gaps: 0,
                    dock_enabled: false,
                    workspace_numbers: false,
                  },
                  theme: { backdrop_blur: true },
                }),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 4, 0);

        const barLeft = readCapture(out, "bar-dp-1", "bar-left");
        const qsLeft = readCapture(out, "panel-quick-settings", "qs-left");
        const barDocked = readCapture(out, "bar-dp-1", "bar-left-docked-active");
        const trayMenu = readCapture(out, "tray-menu", "tray-menu-long");

        assertPopupChrome(trayMenu, "tray-menu-card", "tray-menu-long", { blurRadius: 16 });
        const trayGeom = trayMenu.frame.windowGeometry!;
        expect(trayGeom.width).toBeGreaterThanOrEqual(270);
        expect(trayGeom.width).toBeLessThanOrEqual(360);
        expect(trayGeom.height).toBeGreaterThan(360);
        const lastRow = treeNode(trayMenu.tree, "tray-menu-item-10").boundsLogical!;
        expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(trayGeom.y + trayGeom.height - 6);

        expect([barLeft.image.width, barLeft.image.height]).toEqual([76, 896]);
        expect(pixel(barLeft.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expect(Array.isArray(barLeft.frame.blurRegion)).toBe(true);
        expect(barDocked.frame.blurRegion).toBe("none");
        expect(
          Math.round(treeNode(qsLeft.tree, "panel-root-quick-settings").boundsLogical!.width),
        ).toBe(396);

        for (const [label, cap] of [
          ["bar-left", barLeft],
          ["bar-left-docked-active", barDocked],
        ] as const) {
          const clk = treeNode(cap.tree, "bar-clock").boundsLogical!;
          const badge = treeNode(cap.tree, "bar-notifications-badge").boundsLogical!;
          expect(badge.x - clk.x, `${label} badge left`).toBeGreaterThanOrEqual(2.5);
          expect(
            clk.x + clk.width - (badge.x + badge.width),
            `${label} badge right`,
          ).toBeGreaterThanOrEqual(2.5);
          expect(
            treeNode(cap.tree, "bar-ime").boundsLogical!.x -
              treeNode(cap.tree, "bar-system-capsule").boundsLogical!.x,
            `${label} ime`,
          ).toBeGreaterThanOrEqual(2.5);
          const ws1 = treeNode(cap.tree, "ws-1").boundsLogical!;
          expect(Math.round(ws1.width)).toBe(Math.round(ws1.height));
          const track = treeNode(cap.tree, "bar-workspaces").boundsLogical!;
          const ov = treeNode(cap.tree, "bar-overview").boundsLogical!;
          expect(ov.x).toBeGreaterThanOrEqual(track.x);
          expect(ov.x + ov.width).toBeLessThanOrEqual(track.x + track.width);
        }

        const cutout = treeNode(barDocked.tree, "ws-cutout-1").boundsLogical!;
        const dot2 = treeNode(barDocked.tree, "ws-dot-2").boundsLogical!;
        expect([Math.round(cutout.width), Math.round(cutout.height)]).toEqual([6, 6]);
        expect([Math.round(dot2.width), Math.round(dot2.height)]).toEqual([6, 6]);
        const ws1Dev = treeNode(barDocked.tree, "ws-1").boundsDevice!;
        expect(centerPixel(barDocked.image, ws1Dev)).not.toEqual(
          pixel(
            barDocked.image,
            Math.round(ws1Dev.x + 3),
            Math.round(ws1Dev.y + ws1Dev.height / 2),
          ),
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 4. Capture prefix: z-shell-preview-design-light (bar-light, dock-light, qs-light, media-light, settings-light)
  previewTest(
    "Light Mode Showcase (dark: false): bright HCT palette, airy scrim, shadows, and optical cap insets",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-light-");
      try {
        const t = createVirtualTimeline();
        t.boot([makeMonitor("HDMI-A-1", "HDMI-A-1", 1280, 720)], 250);
        t.capture("bar-hdmi-a-1", "bar-light");
        t.capture("dock-hdmi-a-1", "dock-light");
        t.click("bar-hdmi-a-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-light", 450);
        t.click("bar-hdmi-a-1", "bar-clock");
        t.capture("panel-calendar", "cal-light", 450);
        const mediaRefreshAt = t.after(20);
        t.click("bar-hdmi-a-1", "bar-media");
        t.capture("panel-media", "media-light", 250);
        const wpListAt = t.after(20);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.capture("settings-window", "settings-light", 250);
        t.control(["power", "poweroff"], '{"pendingPowerAction":"poweroff"}');
        t.capture("power-dialog", "power-light", 450);
        const launcherLightAt = t.after(20);
        t.control(["panel", "launcher"], '{"activePanel":"launcher"}');
        t.capture("launcher-overlay", "launcher-light", 350);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-light",
          {
            initialTopics: makeShowcaseTopics({
              theme: makeLightTheme(),
              settings: makeSettings({
                bar: { style: "floating" },
                theme: { mode: "light", seed_color: "#1976D2" },
              }),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("spotify", {
                  metadata: { title: "Daylight Study", album: "Light Mode Showcase" },
                }),
              ]),
            }),
            commands: [
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: mediaRefreshAt },
              {
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpListAt,
                result: { total: 0, items: [] },
              },
              emptyThemeList(wpListAt),
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: launcherLightAt,
                result: launcherReply(1, [
                  [
                    "org.example.editor",
                    "Editor",
                    "Code editor and workspace",
                    {
                      pinned: true,
                      actions: [{ action_id: "new-window", title: "New Window" }],
                    },
                  ],
                  ["org.example.browser", "Browser", "Web browser", { pinned: true }],
                  [
                    "org.example.terminal",
                    "Alacritty",
                    "GPU-accelerated terminal",
                    { pinned: false },
                  ],
                  ["org.example.files", "Files", "Browse local folders", { pinned: false }],
                ]),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 8, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const lightPanels = cap("panel-calendar", "cal-light");
        expect(lightPanels.frame.blurRegion).toBe("none");
        assertMinHitTargets(lightPanels.tree, "cal-light");
        const caps = {
          "bar-light": cap("bar-hdmi-a-1", "bar-light"),
          "dock-light": cap("dock-hdmi-a-1", "dock-light"),
          "qs-light": cap("panel-quick-settings", "qs-light"),
          "media-light": cap("panel-media", "media-light"),
          "settings-light": cap("settings-window", "settings-light"),
          "power-light": cap("power-dialog", "power-light"),
          "launcher-light": cap("launcher-overlay", "launcher-light"),
        };
        assertMinHitTargets(caps["launcher-light"].tree, "launcher-light");
        expect(caps["launcher-light"].frame.blurRegion).toBe("none");
        const [barL, dockL, qsL] = [caps["bar-light"], caps["dock-light"], caps["qs-light"]];
        const qsCard = treeNode(qsL.tree, "panel-root-quick-settings").boundsDevice!;
        const qsBg = pixel(qsL.image, Math.round(qsCard.x + 12), Math.round(qsCard.y + 12));
        expect(qsBg[0]! + qsBg[1]! + qsBg[2]!).toBeGreaterThan(680);
        const setCorner = pixel(caps["settings-light"].image, 0, 0);
        expect(setCorner[3]).toBe(255);
        expect(setCorner[0]! + setCorner[1]! + setCorner[2]!).toBeGreaterThan(700);

        const scrim = pixel(caps["power-light"].image, 4, 4)[3]!;
        expect(scrim).toBeGreaterThan(40);
        expect(scrim).toBeLessThanOrEqual(76);
        expect(maxRowAlpha(barL.image, 0)).toBeLessThanOrEqual(8);
        expect(maxRowAlpha(dockL.image, 0)).toBeLessThanOrEqual(8);
        expect(pixel(qsL.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expect(pixel(caps["media-light"].image, 0, 0)).toEqual([0, 0, 0, 0]);

        const dockDev = treeNode(dockL.tree, "dock-root-HDMI-A-1").boundsDevice!;
        expect(
          pixel(dockL.image, Math.round(dockDev.x + 8), Math.round(dockDev.y + 8))[3],
        ).toBeGreaterThanOrEqual(200);
        const clkB = treeNode(barL.tree, "bar-clock").boundsLogical!;
        const bdgB = treeNode(barL.tree, "bar-notifications-badge").boundsLogical!;
        expect(
          Math.abs(clkB.x + clkB.width - (bdgB.x + bdgB.width) - (bdgB.y - clkB.y)),
        ).toBeLessThanOrEqual(1.5);
        expect(
          treeNode(barL.tree, "bar-clock-text").boundsLogical!.x - clkB.x,
        ).toBeGreaterThanOrEqual(10);
        const sysB = treeNode(barL.tree, "bar-system-capsule").boundsLogical!;
        const imeB = treeNode(barL.tree, "bar-ime").boundsLogical!;
        expect(Math.abs(imeB.x - sysB.x - (imeB.y - sysB.y))).toBeLessThanOrEqual(1.5);
        for (const [k, c] of Object.entries(caps)) assertMinHitTargets(c.tree, k);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Clock panels: right bar, stacked narrow output, live-only alerts and shared dismissal",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-clock-panels-");
      try {
        const monitors = [
          makeMonitor("dp-1", "DP-1", 1280, 720),
          makeMonitor("hdmi-1", "HDMI-1", 840, 720, { x: 1280 }),
        ];
        const t = createVirtualTimeline();
        t.boot(monitors);
        // The badge passes pointer events through to its enclosing clock button.
        t.step({
          id: "click-clock-badge",
          op: "pointer.click",
          surface: "bar-dp-1",
          position: { x: 23, y: 381 },
          button: "primary",
        });
        t.advance("open-clock", 400);
        const incoming = t.after(10);
        t.capture("panel-calendar", "right", 250);
        t.click("panel-calendar", "cal-notif-group-toggle-11");
        t.capture("panel-calendar", "right-expanded", 450);
        t.monitors(monitors, "during-clock");
        t.key("panel-calendar", "Escape");
        t.advance("escape", 300);
        t.monitors(monitors, "after-escape");
        t.click("bar-hdmi-1", "bar-clock");
        t.capture("panel-calendar", "stacked", 400);
        t.monitors(monitors, "on-other-output");
        t.click("bar-hdmi-1", "bar-clock");
        t.advance("toggle-close", 300);
        t.monitors(monitors, "after-toggle");
        const saved = makeNotification(10);
        const live = makeNotification(11, { summary: "Transient alert" });
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "clock-panels",
          {
            initialTopics: {
              settings: makeSettings({
                bar: { position: "right" },
                notifications: { output: "DP-1" },
              }),
              "desktop.notifications": makeNotificationsTopic([], [saved]),
            },
            topicUpdates: [
              {
                topic: "desktop.notifications",
                revision: 2,
                atMs: incoming,
                data: makeNotificationsTopic([live, saved], [saved]),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);
        const right = readCapture(out, "panel-calendar", "right").tree;
        const calendar = treeNode(right, "panel-root-calendar").boundsLogical!;
        const notifications = treeNode(right, "panel-root-notifications").boundsLogical!;
        expect(calendar.x).toBe(notifications.x + notifications.width + 12);
        expectNodes(right, ["cal-notif-11", "cal-notif-group-toggle-11"]);
        expect(hasNode(right, "cal-notif-10")).toBe(false);
        expect(treeNode(right, "cal-notif-group-count-11").text).toBe("2");
        expectNodes(readCapture(out, "panel-calendar", "right-expanded").tree, [
          "cal-notif-group-header-11",
          "cal-notif-11",
          "cal-notif-10",
        ]);
        expect(treeNode(right, "cal-notif-count").text).toBe("2");
        expect(previewSurfaces(out, "during-clock")).not.toContain("notification-toasts");
        expect(previewSurfaces(out, "after-escape")).not.toContain("panel-calendar");
        const stacked = readCapture(out, "panel-calendar", "stacked");
        const upper = treeNode(stacked.tree, "panel-root-calendar").boundsLogical!;
        const lower = treeNode(stacked.tree, "panel-root-notifications").boundsLogical!;
        expect([lower.x, lower.y]).toEqual([upper.x, upper.y + upper.height + 12]);
        expect(stacked.frame.windowGeometry!.height).toBeLessThanOrEqual(720);
        expect(hasNode(stacked.tree, "cal-notif-11")).toBe(false);
        expect(previewSurfaces(out, "on-other-output")).toContain("notification-toasts");
        expect(previewSurfaces(out, "after-toggle")).not.toContain("panel-calendar");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 5. Capture prefix: z-shell-preview-design-chaos (bar-chaos, cal-chaos, qs-chaos)
  previewTest(
    "L4 Chaos & Edge Fixtures: 17+ notifications scroll isolation, empty default action, vertical circles & Ethernet+Wi-Fi standby",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-chaos-");
      try {
        const tallPng = makeSolidPngBytes(24, 192, 0x3b, 0x82, 0xf6);
        const history = Array.from({ length: 17 }, (_, i) =>
          makeNotification(i + 1, {
            app_name: i === 0 ? "Ghostty" : i % 2 === 0 ? "Screenshot" : "System",
            summary: i === 0 ? "Antigravity CLI is ready" : `Notification item #${i + 1}`,
            body: i === 0 ? "Click card to focus terminal" : `Body text for chaos item ${i + 1}`,
            icon:
              i === 1
                ? makeBlobHandle("chaos-tall-strip", tallPng.length, { width: 82, height: 643 })
                : null,
            actions:
              i === 0
                ? [{ key: "default", label: "" }]
                : i === 1
                  ? [
                      { key: "open", label: "Open" },
                      { key: "copy", label: "Copy" },
                    ]
                  : [],
          }),
        );
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)], 250);
        t.capture("bar-dp-1", "bar-chaos");
        t.click("bar-dp-1", "bar-clock");
        const tallBlobAt = t.after(15);
        t.capture("panel-calendar", "cal-chaos", 450);
        t.wheel("panel-calendar", "cal-notif-scroll", 180);
        t.capture("panel-calendar", "cal-scrolled", 300);
        t.click("panel-calendar", "cal-next-month");
        t.capture("panel-calendar", "cal-next", 100);
        const clearAt = t.after(5);
        t.click("panel-calendar", "cal-clear-all");
        t.capture("panel-calendar", "cal-cleared", 100);
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-chaos", 450);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-chaos",
          {
            initialTopics: {
              "desktop.notifications": makeNotificationsTopic([], history),
              "desktop.ime": makeImeTopic({
                mode: "indicator_only",
                active_im: { unique_name: "rime", label: "Rime", short_label: "中" },
                group_ims: [{ unique_name: "rime", label: "Rime", short_label: "中" }],
              }),
              "system.network": makeNetworkTopic({
                activeSsid: null,
                activeApId: null,
                ethernet: [
                  {
                    id: "eth0",
                    interface: "enp4s0",
                    state: "activated",
                    carrier: true,
                    active_connection: "Wired",
                  },
                ],
              }),
              settings: makeSettings({
                bar: { position: "left", style: "floating", dock_enabled: false },
              }),
            },
            commands: [
              blobCmd("notifications.fetch-blob", "chaos-tall-strip", tallPng, tallBlobAt),
              { name: "notifications.clear", payload: {}, atMs: clearAt },
            ],
            topicUpdates: [
              {
                topic: "desktop.notifications",
                revision: 2,
                atMs: clearAt + 1,
                data: makeNotificationsTopic(),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 6, 0);

        const barC = readCapture(out, "bar-dp-1", "bar-chaos").tree;
        const calC = readCapture(out, "panel-calendar", "cal-chaos").tree;
        const qsC = readCapture(out, "panel-quick-settings", "qs-chaos").tree;

        const badge = treeNode(barC, "bar-notifications-badge").boundsLogical!;
        const ime = treeNode(barC, "bar-ime").boundsLogical!;
        expect([Math.round(badge.width), Math.round(badge.height)]).toEqual([28, 28]);
        expect([Math.round(ime.width), Math.round(ime.height)]).toEqual([30, 30]);

        const calRoot = treeNode(calC, "panel-root-calendar").boundsLogical!;
        const notifRoot = treeNode(calC, "panel-root-notifications").boundsLogical!;
        expect(notifRoot.x).toBe(calRoot.x + calRoot.width + 12);
        expect(treeNode(calC, "cal-notif-scroll").scrollMetrics?.overflowY).toBe(true);
        const scrolled = readCapture(out, "panel-calendar", "cal-scrolled").tree;
        const next = readCapture(out, "panel-calendar", "cal-next").tree;
        const cleared = readCapture(out, "panel-calendar", "cal-cleared").tree;
        const offset = treeNode(scrolled, "cal-notif-scroll").scrollMetrics?.offsetY;
        expect(offset).toBeGreaterThan(0);
        expect(treeNode(next, "cal-notif-scroll").scrollMetrics?.offsetY).toBe(offset);
        const month = treeNode(next, "cal-month-title").text;
        expect(month).not.toBe(treeNode(calC, "cal-month-title").text);
        expect(treeNode(cleared, "cal-month-title").text).toBe(month);
        expectNodes(cleared, ["cal-notif-empty", "cal-dnd-toggle"]);
        assertSameBounds(
          notifRoot,
          treeNode(cleared, "panel-root-notifications").boundsLogical!,
          "empty panel",
        );
        assertSameBounds(
          treeNode(calC, "cal-dnd-toggle").boundsLogical!,
          treeNode(scrolled, "cal-dnd-toggle").boundsLogical!,
          "pinned DND",
        );

        expect(
          hasNode(calC, "cal-notif-action-1-default") || hasNode(calC, "cal-notif-default-3"),
        ).toBe(false);
        expectNodes(calC, [
          "cal-notif-default-1",
          "cal-notif-action-2-open",
          "cal-notif-dismiss-3",
        ]);
        const card2 = treeNode(calC, "cal-notif-2").boundsLogical!;
        const prev2 = treeNode(calC, "cal-notif-preview-2").boundsLogical!;
        expect(prev2.height).toBeLessThanOrEqual(140);
        expect(prev2.y + prev2.height).toBeLessThanOrEqual(card2.y + card2.height);

        const wifi = treeNode(qsC, "qs-tile-wifi");
        expect(wifi.state?.enabled).toBe(true);
        expect(wifi.text).toContain("Ethernet · Standby");
        expectNodes(qsC, ["qs-avatar-fallback"]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 6. Capture prefix: z-shell-preview-design-interactive (bar-ws-t60, media-unseekable-hover, idle-rule-hover, idle-command-editor, toast-16x9)
  previewTest(
    "L4 Interactive Invariants, In-Flight Motion Keyframes & 16:9 Screenshot Toast Icon",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-interactive-",
      );
      try {
        const shot16x9 = makeSolidPngBytes(64, 36, 0x22, 0xd3, 0xee);
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);

        t.capture("bar-dp-1", "bar-ws-t0");
        const wsSwitchAt = t.after(10);
        t.capture("bar-dp-1", "bar-ws-t60", 70);
        t.capture("bar-dp-1", "bar-ws-t450", 400);

        const mediaRefreshAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.capture("panel-media", "media-unseekable-rest", 350);
        t.hover("panel-media", "media-progress", "media-unseekable-hover");
        t.step({
          id: "hover-disabled",
          op: "pointer.move",
          surface: "panel-media",
          position: { x: 55, y: 244 },
        });
        t.capture("panel-media", "media-disabled-hover", 150);

        t.control(["settings", "idle"], '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}');
        t.capture("settings-window", "idle-rest", 350);
        t.hover("settings-window", "settings-idle-rule-dpms", "idle-rule-hover");
        t.step({
          id: "press-rule",
          op: "pointer.down",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
          button: "primary",
        });
        t.capture("settings-window", "idle-rule-pressed", 80);
        t.step({
          id: "release-rule",
          op: "pointer.up",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
          button: "primary",
        });
        t.capture("settings-window", "idle-seg-t0", 250);
        const idlePatchAt = t.after(15);
        t.click("settings-window", "settings-idle-action-suspend");
        t.capture("settings-window", "idle-seg-t55", 55);
        t.capture("settings-window", "idle-seg-t400", 360);
        t.click("settings-window", "settings-idle-action-custom_command");
        t.capture("settings-window", "idle-command-editor", 250);
        t.control(["settings", "close"], '{"settingsWindowOpen":false}');
        t.advance("idle-close", 100);

        const l1At = t.after(15);
        t.control(["panel", "launcher"], '{"activePanel":"launcher"}');
        t.capture("launcher-overlay", "launcher-before-filter", 350);
        const l2At = t.after(15);
        t.text("launcher-overlay", "bro");
        t.capture("launcher-overlay", "launcher-after-filter", 200);
        t.key("launcher-overlay", "Escape");
        t.advance("l-close", 250);

        const [toastAt, blobAt] = [t.after(10), t.after(30)];
        t.capture("notification-toasts", "toast-16x9", 380);

        const lockRule = makeIdleRule("lock", "lock", 300);
        const dpmsRule = makeIdleRule("dpms", "screen_off", 600, {
          locked_timeout_seconds: 30,
          pre_action_fade_seconds: 0,
        });
        const toastItem = makeNotification(101, {
          app_name: "Screenshot",
          summary: "16:9 area captured",
          body: "Saved to ~/Pictures/shot.png",
          icon: makeBlobHandle("toast-screenshot-16x9", shot16x9.length),
          actions: [{ key: "open", label: "Open" }],
        });

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-interactive",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "wayland.workspaces": makeWorkspacesTopic([
                { id: 1, active: true },
                { id: 2 },
                { id: 3 },
              ]),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("jellypilot", {
                  identity: "JellyPilot",
                  playback_status: "paused",
                  capabilities: { can_seek: false },
                  metadata: {
                    title: "Unseekable Stream",
                    artists: ["Live Radio"],
                    album: "Broadcast",
                    length_us: 180_000_000,
                  },
                }),
              ]),
              "system.audio": makeAudioTopic(0.65),
              "session.idle": makeIdleTopic({ rules: [lockRule, dpmsRule] }),
              settings: makeSettings({
                bar: { style: "floating", gaps: 12, dock_enabled: false },
                theme: { backdrop_blur: true },
              }),
            },
            topicUpdates: [
              {
                atMs: wsSwitchAt,
                topic: "wayland.workspaces",
                revision: 2,
                data: makeWorkspacesTopic([{ id: 1 }, { id: 2 }, { id: 3, active: true }]),
              },
              {
                atMs: toastAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic([toastItem], [toastItem]),
              },
            ],
            commands: [
              { name: "media.refresh", payload: { player_id: "jellypilot" }, atMs: mediaRefreshAt },
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: l1At,
                result: launcherReply(1, [
                  ["editor", "Editor", "Code"],
                  ["browser", "Browser", "Web"],
                ]),
              },
              {
                name: "launcher.query",
                payload: { query: "bro", query_id: 2, limit: 48 },
                atMs: l2At,
                result: launcherReply(2, [["browser", "Browser", "Web"]]),
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { idle: { rules: [lockRule, { ...dpmsRule, action: "suspend" }] } },
                atMs: idlePatchAt,
              },
              blobCmd("notifications.fetch-blob", "toast-screenshot-16x9", shot16x9, blobAt),
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 16, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const [ws0, ws60, ws450] = ["bar-ws-t0", "bar-ws-t60", "bar-ws-t450"].map((id) =>
          cap("bar-dp-1", id),
        );
        expect(diffNode(ws0!, ws60!, "bar-workspaces")).toBeGreaterThan(20);
        expect(diffNode(ws60!, ws450!, "bar-workspaces")).toBeGreaterThan(20);

        const [mRest, mProg, mDis] = [
          "media-unseekable-rest",
          "media-unseekable-hover",
          "media-disabled-hover",
        ].map((id) => cap("panel-media", id));
        expect(diffNode(mRest!, mProg!, "media-progress")).toBe(0);
        expect(diffNode(mProg!, mDis!, "media-seek-back")).toBe(0);

        const [iRest, iHov, iPrs] = ["idle-rest", "idle-rule-hover", "idle-rule-pressed"].map(
          (id) => cap("settings-window", id),
        );
        const ruleR = treeNode(iRest!.tree, "settings-idle-rule-dpms");
        expect(diffNode(iRest!, iHov!, "settings-idle-rule-dpms")).toBeGreaterThan(50);
        assertRoundedHoverCorners(iRest!.image, iHov!.image, ruleR.boundsDevice!, "idle-rule-dpms");
        assertSameBounds(
          ruleR.boundsLogical!,
          treeNode(iHov!.tree, "settings-idle-rule-dpms").boundsLogical!,
          "idle hover",
        );
        assertSameBounds(
          ruleR.boundsLogical!,
          treeNode(iPrs!.tree, "settings-idle-rule-dpms").boundsLogical!,
          "idle pressed",
        );

        const [seg0, seg55, seg400] = ["idle-seg-t0", "idle-seg-t55", "idle-seg-t400"].map((id) =>
          cap("settings-window", id),
        );
        const sL = treeNode(seg0!.tree, "settings-idle-action-lock").boundsDevice!;
        const sR = treeNode(seg0!.tree, "settings-idle-action-custom_command").boundsDevice!;
        const segTrack: DeviceBounds = {
          x: sL.x,
          y: sL.y,
          width: sR.x + sR.width - sL.x,
          height: sL.height,
        };
        expect(diffRegionPixels(seg0!.image, seg55!.image, segTrack)).toBeGreaterThan(20);
        expect(diffRegionPixels(seg55!.image, seg400!.image, segTrack)).toBeGreaterThan(20);
        expectNodes(cap("settings-window", "idle-command-editor").tree, [
          "settings-idle-custom-command",
        ]);

        const launcherAfterFilter = cap("launcher-overlay", "launcher-after-filter");
        assertSameBounds(
          treeNode(cap("launcher-overlay", "launcher-before-filter").tree, "launcher-card")
            .boundsLogical!,
          treeNode(launcherAfterFilter.tree, "launcher-card").boundsLogical!,
          "launcher filter stability",
        );
        const filteredRow = treeNode(
          launcherAfterFilter.tree,
          "launcher-item-desktop-browser",
        ).boundsLogical!;
        const filteredHighlight = treeNode(
          launcherAfterFilter.tree,
          "launcher-highlight",
        ).boundsLogical!;
        expect(Math.abs(filteredHighlight.y - filteredRow.y)).toBeLessThanOrEqual(1);

        const toast = cap("notification-toasts", "toast-16x9");
        const ib = treeNode(toast.tree, "toast-icon-101").boundsDevice!;
        const midX = Math.round(ib.x + ib.width / 2);
        expect(pixel(toast.image, midX, Math.round(ib.y + 3))[2]).toBeGreaterThan(180);
        expect(pixel(toast.image, midX, Math.round(ib.y + ib.height - 4))[2]).toBeGreaterThan(180);
        expect(pixel(toast.image, Math.floor(ib.x), Math.floor(ib.y))[2]).toBeLessThan(150);
        assertRoundedBlurStrips(
          toast.frame.blurRegion,
          treeNode(toast.tree, "toast-shell-101").boundsLogical!,
          22,
          "toast blur",
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 7. Capture prefix: z-shell-preview-design-new-states (wallpaper-library, media-sink-expanded, media-idle, cal-empty, ime-menu-09e, launcher-empty)
  previewTest(
    "L4 New Interactive States: 22A Wallpaper Library, 14B Media Sink/Seek/Unknown-Duration/Idle, 09E Bar Popups, 13B/18B Empty & Clipboard Kbd",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-new-states-",
      );
      try {
        const catalogItems = makeWallpaperCatalog([
          "glacier-studio.png",
          "alpine-fog.png",
          "desert-noon.png",
          "pine-moon.png",
          "dusk-horizon.png",
          "canyon-sun.png",
          "fjord-wave.png",
          "minimal-tower.jpg",
          "slate-ridge.png",
          "aurora-north.png",
          "terracotta.jpg",
          "indigo-mist.png",
        ]);
        const discordAvatar = makeSolidPngBytes(128, 128, 0x3b, 0x6b, 0x63);
        const discordIcon = makeSolidPngBytes(48, 48, 0x58, 0x65, 0xf2);
        const niriShot = makeSolidPngBytes(320, 180, 0x74, 0xc0, 0xfc);
        const ghosttyIcon = makeSolidPngBytes(48, 48, 0x2b, 0x36, 0x54);

        const discordNotif = makeNotification(201, {
          app_name: "Discord",
          summary: "QuickFlash (#mobile, Text Channels)",
          body: "Unified look across both platforms.",
          icon: makeBlobHandle("notif-12b-discord-icon", discordIcon.length),
          attachment: makeBlobHandle("notif-12b-discord-avatar", discordAvatar.length, {
            width: 128,
            height: 128,
          }),
          actions: [{ key: "default", label: "" }],
        });
        const history12b = [
          discordNotif,
          makeNotification(202, {
            app_name: "niri",
            summary: "Screenshot captured",
            icon: makeBlobHandle("notif-12b-niri-shot", niriShot.length, {
              width: 320,
              height: 180,
            }),
            actions: [
              { key: "open", label: "Open" },
              { key: "copy", label: "Copy path" },
            ],
          }),
          makeNotification(203, {
            app_name: "Ghostty",
            summary: "Approval requested",
            icon: makeBlobHandle("notif-12b-ghostty-icon", ghosttyIcon.length),
          }),
          makeNotification(204, { app_name: "System", summary: "Update ready" }),
        ];

        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1280, 720)]);

        const appListAt = t.after(20);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.advance("settings-open", 250);
        const libListAt = t.after(20);
        t.click("settings-window", "settings-wp-browse");
        t.capture("settings-window", "wallpaper-library", 400);
        t.click("settings-window", "wp-library-filter");
        t.text("settings-window", "glacier");
        t.capture("settings-window", "wallpaper-library-filtered", 100);
        t.control(["settings", "close"], '{"settingsWindowOpen":false}');
        t.advance("settings-close", 100);

        const mediaRefreshAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.advance("media-open", 400);
        t.click("panel-media", "media-sink-toggle");
        t.capture("panel-media", "media-sink-expanded", 400);
        t.click("panel-media", "media-sink-toggle");
        t.advance("media-sinks-close", 250);
        const mediaSeekAt = t.after(20);
        t.click("panel-media", "media-progress");
        t.advance("media-seek", 60);
        const mediaUnknownAt = t.after(10);
        t.capture("panel-media", "media-unknown-duration", 120);
        const mediaIdleAt = t.after(20);
        t.capture("panel-media", "media-idle", 400);

        t.click("bar-dp-1", "bar-clock");
        t.capture("panel-calendar", "cal-empty", 400);
        const [notif12bAt, b1, b2, b3, b4] = [
          t.after(20),
          t.after(30),
          t.after(35),
          t.after(40),
          t.after(45),
        ];
        t.capture("panel-calendar", "cal-notif-media-12b", 450);
        t.click("bar-dp-1", "bar-clock");
        t.advance("calendar-closed", 250);
        const toast12bAt = t.after(20);
        t.capture("notification-toasts", "toast-notif-media-12b", 450);
        const clear12bAt = t.after(10);
        t.advance("clear-12b", 120);

        t.click("bar-dp-1", "bar-ime", "secondary");
        t.capture("ime-menu", "ime-menu-09e", 400);
        t.key("ime-menu", "Escape");
        const kimShowAt = t.after(20);
        t.capture("kimpanel-popup", "kimpanel-09e", 250);
        const kimHideAt = t.after(10);
        t.advance("kim-hide", 100);

        const l1At = t.after(20);
        t.control(["panel", "launcher"], '{"activePanel":"launcher"}');
        t.advance("l-open", 350);
        const l2At = t.after(15);
        t.text("launcher-overlay", "photoshp");
        t.capture("launcher-overlay", "launcher-empty", 200);

        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.advance("clip-open", 300);
        t.text("clipboard-overlay", "zzz");
        t.advance("clip-miss", 20);
        t.assert("clipboard-overlay", "clip-entry-101", { property: "exists", equals: false });
        for (let i = 0; i < 3; i++) t.key("clipboard-overlay", "Backspace");
        t.advance("clip-rec", 20);
        t.assert("clipboard-overlay", "clip-entry-101", { property: "exists", equals: true });
        t.text("clipboard-overlay", "d");
        t.advance("clip-filt", 20);
        t.assert("clipboard-overlay", "clip-entry-101", { property: "exists", equals: false });
        t.key("clipboard-overlay", "ArrowDown");
        t.key("clipboard-overlay", "Delete");
        const clipCopyAt = t.after(20);
        t.key("clipboard-overlay", "Enter");
        t.advance("clip-done", 350);
        t.settle();

        const wpEntry = {
          source_path: catalogItems[0]!.source_path,
          media: null,
          width: 2560,
          height: 1440,
          fit: "cover",
        };
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-new-states",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1280, 720)),
              "desktop.notifications": makeNotificationsTopic(),
              clipboard: makeClipboardTopic([
                makeClipboardEntry(101, "First entry"),
                makeClipboardEntry(102, "Second entry"),
                makeClipboardEntry(103, "Third entry"),
              ]),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("spotify", {
                  position_us: 112_000_000,
                  metadata: {
                    title: "Feather",
                    album: "Modal Soul",
                    artists: ["Nujabes", "Cise Starr & Akin"],
                    length_us: 175_000_000,
                  },
                }),
                makeMediaPlayer("zen", {
                  identity: "Zen",
                  playback_status: "paused",
                  position_us: 0,
                  metadata: { title: "Ambient", album: null, artists: ["Stream"], length_us: 0 },
                  capabilities: { can_go_next: false, can_go_previous: false, can_seek: false },
                }),
              ]),
              "system.audio": makeAudioTopic(0.68, {
                default_sink: "bluez.wh1000xm5",
                sinks: [
                  makeAudioSink(10, "bluez.wh1000xm5", "WH-1000XM5 (LDAC)", 0.68),
                  makeAudioSink(11, "alsa.speakers", "Ryzen HD Audio Speakers", 0.42),
                  makeAudioSink(12, "alsa.hdmi", "HDMI / DisplayPort Audio", 1.0),
                ],
                sources: [],
              }),
              "desktop.ime": makeImeTopic({
                active_im: {
                  unique_name: "pinyin",
                  label: "Pinyin · 拼音",
                  short_label: "拼",
                  icon_name: null,
                },
                group_ims: [
                  {
                    unique_name: "pinyin",
                    label: "Pinyin · 拼音",
                    short_label: "拼",
                    icon_name: null,
                  },
                  {
                    unique_name: "keyboard-us",
                    label: "Keyboard - English (US)",
                    short_label: "EN",
                    icon_name: null,
                  },
                ],
                properties: [
                  { key: "chttrans", label: "Simplified Chinese", icon_name: null, tip: null },
                  { key: "fullwidth", label: "Full-width punctuation", icon_name: null, tip: null },
                ],
              }),
              wallpaper: makeWallpaperTopic(catalogItems[0]!.source_path, catalogItems.length, {
                slideshow_seconds: 0,
                per_output: { "DP-1": wpEntry },
              }),
              settings: makeSettings({
                bar: { style: "floating", dock_enabled: false },
                theme: { backdrop_blur: true },
                ime: { mode: "kimpanel", candidate_layout: "horizontal", switch_osd: false },
                wallpaper: {
                  directories: ["~/Pictures/Wallpapers", "~/Sync/Walls"],
                  slideshow_seconds: 0,
                },
              }),
            },
            topicUpdates: [
              {
                atMs: mediaUnknownAt,
                topic: "desktop.media",
                revision: 2,
                data: makeMediaTopic([
                  makeMediaPlayer("spotify", {
                    position_us: 55_000_000,
                    metadata: {
                      title: "Live Broadcast",
                      artists: ["Radio"],
                      album: null,
                      length_us: null,
                      track_id: null,
                    },
                  }),
                ]),
              },
              {
                atMs: mediaIdleAt,
                topic: "desktop.media",
                revision: 3,
                data: makeMediaTopic([], null),
              },
              {
                atMs: notif12bAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic([], history12b),
              },
              {
                atMs: toast12bAt,
                topic: "desktop.notifications",
                revision: 3,
                data: makeNotificationsTopic([discordNotif], history12b),
              },
              {
                atMs: clear12bAt,
                topic: "desktop.notifications",
                revision: 4,
                data: makeNotificationsTopic(),
              },
              {
                atMs: kimShowAt,
                topic: "desktop.ime.panel",
                revision: 2,
                data: {
                  visible: true,
                  aux: "",
                  preedit: "zhong'wen",
                  caret: 9,
                  lookup_table: {
                    labels: ["1", "2", "3", "4"],
                    texts: ["中文", "钟文", "重文", "众文"],
                    attrs: ["", "", "", ""],
                    has_prev: false,
                    has_next: true,
                    cursor: 0,
                    layout: "horizontal",
                  },
                  spot_rect: { x: 240, y: 180, w: 12, h: 20, relative: false, scale: 1 },
                },
              },
              {
                atMs: kimHideAt,
                topic: "desktop.ime.panel",
                revision: 3,
                data: {
                  visible: false,
                  aux: "",
                  preedit: "",
                  caret: 0,
                  lookup_table: {
                    labels: [],
                    texts: [],
                    attrs: [],
                    has_prev: false,
                    has_next: false,
                    cursor: 0,
                    layout: "horizontal",
                  },
                  spot_rect: null,
                },
              },
            ],
            commands: [
              {
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: appListAt,
                result: { data: { total: catalogItems.length, items: catalogItems } },
              },
              emptyThemeList(appListAt),
              {
                name: "wallpaper.list",
                payload: {},
                atMs: libListAt,
                result: { data: { total: catalogItems.length, items: catalogItems } },
              },
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: mediaRefreshAt },
              {
                name: "media.set-position",
                payload: { player_id: "spotify", position_us: 87_500_000 },
                atMs: mediaSeekAt,
              },
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: l1At,
                result: launcherReply(1, [["editor", "Editor", "Code"]]),
              },
              {
                name: "launcher.query",
                payload: { query: "photoshp", query_id: 2, limit: 48 },
                atMs: l2At,
                result: launcherReply(2, []),
              },
              {
                name: "clipboard.copy",
                payload: { id: 103 },
                atMs: clipCopyAt,
                result: { data: { copied: 103 } },
              },
              blobCmd("notifications.fetch-blob", "notif-12b-discord-avatar", discordAvatar, b1),
              blobCmd("notifications.fetch-blob", "notif-12b-discord-icon", discordIcon, b2),
              blobCmd("notifications.fetch-blob", "notif-12b-niri-shot", niriShot, b3),
              blobCmd("notifications.fetch-blob", "notif-12b-ghostty-icon", ghosttyIcon, b4),
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 11, 3);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        expectNodes(cap("settings-window", "wallpaper-library").tree, [
          "wp-lib-item-wp-1",
          "wp-lib-item-wp-12",
        ]);
        expect(
          hasNode(cap("settings-window", "wallpaper-library-filtered").tree, "wp-lib-item-wp-2"),
        ).toBe(false);

        expectNodes(cap("panel-media", "media-sink-expanded").tree, [
          "media-sink-drawer",
          "media-sink-10",
        ]);
        const mUnk = cap("panel-media", "media-unknown-duration").tree;
        expect(treeNode(mUnk, "media-time-length").text).toBe("—");
        expect(treeNode(mUnk, "media-progress").role).toBe("progressIndicator");
        expect(hasNode(mUnk, "media-progress-thumb")).toBe(false);
        expectNodes(cap("panel-media", "media-idle").tree, ["media-idle-empty"]);
        const emptyCalendar = cap("panel-calendar", "cal-empty").tree;
        expectNodes(emptyCalendar, ["cal-notif-empty"]);
        expect(hasNode(emptyCalendar, "cal-notif-count")).toBe(false);
        expect(hasNode(emptyCalendar, "cal-clear-all")).toBe(false);

        const cal12b = cap("panel-calendar", "cal-notif-media-12b");
        expectNodes(cal12b.tree, ["cal-notif-count", "cal-clear-all"]);
        const av = treeNode(cal12b.tree, "cal-notif-avatar-201").boundsLogical!;
        expect([Math.round(av.width), Math.round(av.height)]).toEqual([36, 36]);
        expect(hasNode(cal12b.tree, "cal-notif-preview-201")).toBe(false);
        const niriPrev = treeNode(cal12b.tree, "cal-notif-preview-202").boundsDevice!;
        expect(Math.round(niriPrev.height)).toBe(104);
        expect(
          pixel(
            cal12b.image,
            Math.round(niriPrev.x + niriPrev.width / 2),
            Math.round(niriPrev.y + 8),
          )[2],
        ).toBeGreaterThan(180);

        const toast12b = cap("notification-toasts", "toast-notif-media-12b").tree;
        const tav = treeNode(toast12b, "toast-icon-201").boundsLogical!;
        expect([Math.round(tav.width), Math.round(tav.height)]).toEqual([40, 40]);
        expect(hasNode(toast12b, "toast-attachment-201")).toBe(false);

        expectNodes(cap("ime-menu", "ime-menu-09e").tree, ["ime-im-pinyin"]);
        const kim = cap("kimpanel-popup", "kimpanel-09e");
        assertRoundedBlurStrips(
          kim.frame.blurRegion,
          treeNode(kim.tree, "kimpanel-root").boundsLogical!,
          16,
          "kimpanel 09e blur",
        );
        expectNodes(cap("launcher-overlay", "launcher-empty").tree, ["launcher-empty"]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 8. Background Blur Capability + Native Rounded BlurRegion
  previewTest(
    "L4 Background Blur Capability & Native Rounded BlurRegion: opt-in toggle, 4-tier ladder, mid-flight alignment, scroll clipping & exit cutoff",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-blur-cap-",
      );
      try {
        const blurTopics = (backdropBlur: boolean) => ({
          "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1280, 720)),
          "wayland.workspaces": makeWorkspacesTopic([{ id: 1, active: true }, { id: 2 }]),
          "wayland.windows": {
            capability: "connected",
            windows: [makeWindow(10, "org.example.editor", "Glass", { activated: true })],
          },
          "desktop.apps": defaultApps,
          settings: makeSettings({
            bar: { style: "floating" },
            theme: { backdrop_blur: backdropBlur },
          }),
        });
        const sampleAlpha = (outDir: string, suffix: string) => {
          const [barC, dockC, qsC, setC] = [
            readCapture(outDir, "bar-dp-1", `bar-${suffix}`),
            readCapture(outDir, "dock-dp-1", `dock-${suffix}`),
            readCapture(outDir, "panel-quick-settings", `qs-${suffix}`),
            readCapture(outDir, "settings-window", `settings-${suffix}`),
          ];
          const [dB, bB, qB] = [
            treeNode(dockC.tree, "dock-root-DP-1").boundsDevice!,
            treeNode(barC.tree, "bar-clock").boundsDevice!,
            treeNode(qsC.tree, "panel-root-quick-settings").boundsDevice!,
          ];
          return {
            barC,
            qsC,
            setC,
            dock: pixel(dockC.image, Math.round(dB.x + dB.width / 2), Math.round(dB.y + 4))[3]!,
            bar: pixel(barC.image, Math.round(bB.x + bB.width / 2), Math.round(bB.y + 3))[3]!,
            qs: pixel(qsC.image, Math.round(qB.x + qB.width / 2), Math.round(qB.y + 5))[3]!,
            settings: pixel(setC.image, 10, 10)[3]!,
          };
        };

        const outLive = join(out, "live");
        const tl = createVirtualTimeline();
        const capAll = (s: string) => {
          tl.capture("bar-dp-1", `bar-${s}`);
          tl.capture("dock-dp-1", `dock-${s}`);
          tl.capture("panel-quick-settings", `qs-${s}`);
          tl.capture("settings-window", `settings-${s}`);
        };
        tl.boot([makeMonitor("DP-1", "DP-1", 1280, 720)]);
        tl.move("dock-dp-1", "dock-root-DP-1");
        const wpAt = tl.after(20);
        tl.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        tl.advance("set-open", 50);
        tl.click("bar-dp-1", "bar-quick-settings");
        tl.advance("qs-open", 420);
        capAll("solid");

        tl.step({ id: "enable-blur", op: "setBackgroundBlurSupported", supported: true });
        tl.advance("default-off", 150);
        capAll("default-off");

        tl.wheel("settings-window", "settings-appearance-pane", 300);
        tl.advance("scroll", 300);
        const [onPatchAt, onTopicAt] = [tl.after(15), tl.after(20)];
        tl.click("settings-window", "settings-backdrop-blur-toggle");
        tl.advance("glass", 180);
        capAll("glass");

        tl.step({ id: "disable-blur", op: "setBackgroundBlurSupported", supported: false });
        tl.advance("fallback", 150);
        capAll("fallback");

        tl.step({ id: "reenable-blur", op: "setBackgroundBlurSupported", supported: true });
        tl.advance("reenable", 60);
        const [offPatchAt, offTopicAt] = [tl.after(15), tl.after(20)];
        tl.click("settings-window", "settings-backdrop-blur-toggle");
        tl.advance("off", 180);
        capAll("toggled-off");

        const wheelCaps = [
          "pixels",
          "capture.transparent",
          "surface.multiple",
          "virtual-time",
          "input.wheel",
        ];
        const liveRun = writePreviewScenario(
          workspace,
          "z-shell-blur-live",
          {
            initialTopics: blurTopics(false),
            topicUpdates: [
              {
                atMs: onTopicAt,
                topic: "settings",
                revision: 2,
                data: makeSettings({ bar: { style: "floating" }, theme: { backdrop_blur: true } }),
              },
              {
                atMs: offTopicAt,
                topic: "settings",
                revision: 3,
                data: makeSettings({ bar: { style: "floating" }, theme: { backdrop_blur: false } }),
              },
            ],
            commands: [
              {
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpAt,
                result: { total: 0, items: [] },
              },
              emptyThemeList(wpAt),
              {
                socket: "host",
                name: "settings.patch",
                payload: { theme: { backdrop_blur: true } },
                atMs: onPatchAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { theme: { backdrop_blur: false } },
                atMs: offPatchAt,
              },
            ],
          },
          tl.steps,
          {
            fixtureName: "blur-live-fixture.json",
            scenarioName: "blur-live-scenario.json",
            requiredCapabilities: wheelCaps,
          },
        );
        expectCleanPreview(
          runPreview(published.dist, liveRun.fixture, liveRun.scenario, outLive),
          20,
          0,
        );

        const solid = sampleAlpha(outLive, "solid");
        expect([solid.dock, solid.bar, solid.qs, solid.settings]).toEqual([255, 255, 255, 255]);
        expect(solid.barC.frame.blurRegion).toBe("none");
        expect(treeNode(solid.setC.tree, "settings-blur-protocol").text).toBe(
          "None (solid fallback)",
        );

        const defOff = sampleAlpha(outLive, "default-off");
        expect(treeNode(defOff.setC.tree, "settings-blur-protocol").text).toBe(
          "ext_background_effect_v1 (region)",
        );
        expect([defOff.dock, defOff.bar, defOff.qs]).toEqual([255, 255, 255]);
        expect(defOff.qsC.frame.blurRegion).toBe("none");

        const glass = sampleAlpha(outLive, "glass");
        expect(glass.dock).toBeLessThan(glass.bar);
        expect(glass.bar).toBeLessThan(glass.qs);
        expect(glass.qs).toBeLessThan(glass.settings);
        expect(glass.settings).toBe(255);
        assertRoundedBlurStrips(
          glass.qsC.frame.blurRegion,
          glass.qsC.frame.windowGeometry!,
          22,
          "glass qs",
        );
        const fb = sampleAlpha(outLive, "fallback");
        const off = sampleAlpha(outLive, "toggled-off");
        expect([fb.dock, fb.bar, fb.qs, off.dock, off.bar, off.qs]).toEqual([
          255, 255, 255, 255, 255, 255,
        ]);
        expect(off.qsC.frame.blurRegion).toBe("none");

        const outNative = join(out, "native");
        const popups6 = Array.from({ length: 6 }, (_, i) =>
          makeNotification(501 + i, {
            app_name: "ChatApp",
            app_key: "desktop:chatapp",
            summary: `Notification ${i + 1}`,
            body: `Body message ${i + 1} with detail so expanded stack overflows vertically.`,
            actions: [{ key: "open", label: "Open" }],
          }),
        );
        const tn = createVirtualTimeline();
        tn.boot([makeMonitor("DP-1", "DP-1", 1440, 760)]);
        tn.capture("dock-dp-1", "dock-revealed");
        tn.click("bar-dp-1", "bar-quick-settings");
        tn.capture("panel-quick-settings", "qs-midflight", 55);
        tn.capture("panel-quick-settings", "qs-settled", 420);
        tn.key("panel-quick-settings", "Escape");
        tn.advance("qs-dismiss", 80);
        tn.capture("dock-dp-1", "dock-hidden", 650);

        const colPushAt = tn.after(10);
        tn.capture("notification-toasts", "toast-collapsed-settled", 450);
        const colClearAt = tn.after(10);
        tn.capture("notification-toasts", "toast-collapsed-exiting", 65);
        tn.advance("col-done", 260);

        const expPushAt = tn.after(10);
        tn.advance("exp-enter", 450);
        const pauseTrueAt = tn.after(15);
        tn.click("notification-toasts", "toast-group-toggle-501");
        tn.advance("exp-open", 450);
        tn.wheel("notification-toasts", "toast-expanded-scroll", 75);
        tn.capture("notification-toasts", "toast-expanded-scrolled", 80);
        const [expClearAt, pauseFalseAt] = [tn.after(10), tn.after(20)];
        tn.capture("notification-toasts", "toast-expanded-exiting", 65);
        tn.advance("exp-done", 260);

        const launcherBlurAt = tn.after(20);
        tn.control(["panel", "launcher"], '{"activePanel":"launcher"}');
        tn.capture("launcher-overlay", "launcher-blur-settled", 350);
        tn.key("launcher-overlay", "Escape");
        tn.capture("launcher-overlay", "launcher-blur-exiting", 40);
        tn.advance("launcher-blur-done", 260);

        const nativeRun = writePreviewScenario(
          workspace,
          "z-shell-native-blur",
          {
            initialTopics: {
              ...blurTopics(true),
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 760)),
              "desktop.notifications": makeNotificationsTopic(),
            },
            topicUpdates: [
              {
                atMs: colPushAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic(popups6, popups6),
              },
              {
                atMs: colClearAt,
                topic: "desktop.notifications",
                revision: 3,
                data: makeNotificationsTopic([], popups6),
              },
              {
                atMs: expPushAt,
                topic: "desktop.notifications",
                revision: 4,
                data: makeNotificationsTopic(popups6, popups6),
              },
              {
                atMs: expClearAt,
                topic: "desktop.notifications",
                revision: 5,
                data: makeNotificationsTopic([], popups6),
              },
            ],
            commands: [
              { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseTrueAt },
              { name: "notifications.set-paused", payload: { paused: false }, atMs: pauseFalseAt },
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: launcherBlurAt,
                result: launcherReply(1, [
                  [
                    "org.example.editor",
                    "Editor",
                    "Code editor and workspace",
                    {
                      pinned: true,
                      actions: [{ action_id: "new-window", title: "New Window" }],
                    },
                  ],
                  ["org.example.browser", "Browser", "Web browser", { pinned: true }],
                  [
                    "org.example.terminal",
                    "Alacritty",
                    "GPU-accelerated terminal",
                    { pinned: false },
                  ],
                ]),
              },
            ],
          },
          tn.steps,
          {
            fixtureName: "blur-native-fixture.json",
            scenarioName: "blur-native-scenario.json",
            requiredCapabilities: wheelCaps,
          },
        );
        expectCleanPreview(
          runPreview(published.dist, nativeRun.fixture, nativeRun.scenario, outNative, {
            profile: createBlurProfile(workspace),
          }),
          10,
          0,
        );

        const capN = (s: string, id: string) => readCapture(outNative, s, id);
        const [qsMid, qsSet] = [
          capN("panel-quick-settings", "qs-midflight"),
          capN("panel-quick-settings", "qs-settled"),
        ];
        const [midCard, setCard] = [
          treeNode(qsMid.tree, "panel-root-quick-settings").boundsLogical!,
          treeNode(qsSet.tree, "panel-root-quick-settings").boundsLogical!,
        ];
        expect(
          Math.abs(midCard.y - setCard.y) + Math.abs(midCard.width - setCard.width),
        ).toBeGreaterThan(1);
        assertRoundedBlurStrips(qsMid.frame.blurRegion, midCard, 22, "qs mid-flight");
        assertRoundedBlurStrips(qsSet.frame.blurRegion, setCard, 22, "qs settled", {
          maxTopInset: 14,
        });
        expect(
          blurRegionCoversPoint(
            qsSet.frame.blurRegion,
            setCard.x - 6,
            setCard.y + setCard.height / 2,
          ),
        ).toBe(false);

        const dockRev = capN("dock-dp-1", "dock-revealed");
        assertRoundedBlurStrips(
          dockRev.frame.blurRegion,
          treeNode(dockRev.tree, "dock-root-DP-1").boundsLogical!,
          22,
          "dock revealed",
          { maxTopInset: 14 },
        );
        expect(capN("dock-dp-1", "dock-hidden").frame.blurRegion).toBe("none");

        const colSet = capN("notification-toasts", "toast-collapsed-settled");
        const [colCard, colPeek] = [
          treeNode(colSet.tree, "toast-shell-501").boundsLogical!,
          treeNode(colSet.tree, "toast-deck-peek-501").boundsLogical!,
        ];
        expect(
          blurRegionCoversPoint(
            colSet.frame.blurRegion,
            colCard.x + colCard.width / 2,
            colCard.y + colCard.height / 2,
          ),
        ).toBe(true);
        expect(
          blurRegionIntersectsRect(colSet.frame.blurRegion, {
            x: colPeek.x,
            y: colPeek.y + 1,
            width: colPeek.width,
            height: Math.max(1, colPeek.height + 16),
          }),
        ).toBe(false);
        expect(capN("notification-toasts", "toast-collapsed-exiting").frame.blurRegion).toBe(
          "none",
        );

        const expScr = capN("notification-toasts", "toast-expanded-scrolled");
        const scrollB = treeNode(expScr.tree, "toast-expanded-scroll").boundsLogical!;
        const [c1, c2, c3] = [501, 502, 503].map(
          (id) => treeNode(expScr.tree, `toast-card-${id}`).boundsLogical!,
        );
        expect(c1!.y).toBeLessThan(scrollB.y);
        expect(
          blurRegionCoversPoint(
            expScr.frame.blurRegion,
            c1!.x + c1!.width / 2,
            Math.floor((scrollB.y + c1!.y + c1!.height) / 2),
          ),
        ).toBe(true);
        expect(
          blurRegionIntersectsRect(expScr.frame.blurRegion, {
            x: c1!.x,
            y: scrollB.y + scrollB.height + 1,
            width: c1!.width,
            height: 100,
          }),
        ).toBe(false);
        const gap = c3!.y - c2!.y - c2!.height;
        expect(gap).toBeCloseTo(10, 0); // 8px between shells, plus two 1px borders.
        expect(
          blurRegionIntersectsRect(expScr.frame.blurRegion, {
            x: c2!.x,
            y: c2!.y + c2!.height + 2,
            width: c2!.width,
            height: gap - 4,
          }),
        ).toBe(false);
        expect(
          blurRegionCoversPoint(
            expScr.frame.blurRegion,
            c2!.x + c2!.width / 2,
            c2!.y + c2!.height / 2,
          ),
        ).toBe(true);
        expect(
          blurRegionCoversPoint(
            expScr.frame.blurRegion,
            c3!.x + c3!.width / 2,
            c3!.y + c3!.height / 2,
          ),
        ).toBe(true);
        expect(
          blurRegionIntersectsRect(expScr.frame.blurRegion, {
            x: 0,
            y: c2!.y,
            width: Math.max(1, c2!.x - 2),
            height: c2!.height + c3!.height,
          }),
        ).toBe(false);
        expect(capN("notification-toasts", "toast-expanded-exiting").frame.blurRegion).toBe("none");

        const launcherBlur = capN("launcher-overlay", "launcher-blur-settled");
        const launcherBlurCard = treeNode(launcherBlur.tree, "launcher-card").boundsLogical!;
        const launcherBlurDev = treeNode(launcherBlur.tree, "launcher-card").boundsDevice!;
        const launcherFooterDev = treeNode(launcherBlur.tree, "launcher-footer").boundsDevice!;
        assertRoundedBlurStrips(
          launcherBlur.frame.blurRegion,
          launcherBlurCard,
          22,
          "launcher blur settled",
          { maxTopInset: 14 },
        );
        expect(
          blurRegionCoversPoint(
            launcherBlur.frame.blurRegion,
            launcherBlurCard.x - 16,
            launcherBlurCard.y + launcherBlurCard.height / 2,
          ),
        ).toBe(false);
        expect(
          pixel(
            launcherBlur.image,
            Math.round(launcherBlurDev.x + launcherBlurDev.width / 2),
            Math.round(launcherBlurDev.y + launcherBlurDev.height - 64),
          )[3]!,
        ).toBeLessThan(255);
        expect(
          pixel(
            launcherBlur.image,
            Math.round(launcherFooterDev.x + launcherFooterDev.width / 2),
            Math.round(launcherFooterDev.y + launcherFooterDev.height / 2),
          )[3]!,
        ).toBeLessThan(255);
        expect(capN("launcher-overlay", "launcher-blur-exiting").frame.blurRegion).toBe("none");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 9. Capture prefix: z-shell-preview-design-hover-atlas (all 25 PNGs + .tree.json siblings for HOVER_ATLAS_SPECS)
  previewTest(
    "L4 Hover Atlas: M3InteractiveCard Full-Card Hover vs Isolated Secondary Controls & Representative Hover States",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-hover-atlas-",
      );
      try {
        const catalogItems = makeWallpaperCatalog([
          "glacier-studio.png",
          "alpine-fog.png",
          "pine-moon.png",
        ]);
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);

        t.capture("bar-dp-1", "bar-rest");
        t.hover("bar-dp-1", "bar-clock", "bar-clock-hover");
        t.move("dock-dp-1", "dock-launcher");
        t.capture("dock-dp-1", "dock-rest", 420);
        t.hover("dock-dp-1", "dock-app-org.example.browser", "dock-app-hover", 180);

        t.click("bar-dp-1", "bar-clock");
        t.capture("panel-calendar", "cal-rest", 400);
        t.hover("panel-calendar", "cal-notif-default-1", "cal-card-hover");
        t.hover("panel-calendar", "cal-notif-dismiss-1", "cal-dismiss-hover");
        t.hover("panel-calendar", "cal-notif-leading-2", "cal-archived-hover");
        t.hover("panel-calendar", "cal-notif-dismiss-2", "cal-archived-dismiss");

        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.capture("clipboard-overlay", "clip-rest", 400);
        t.hover("clipboard-overlay", "clip-copy-101", "clip-body-hover");
        t.hover("clipboard-overlay", "clipboard-type-trigger", "clip-filter-hover");
        t.hover("clipboard-overlay", "clipboard-actions-toggle", "clip-actions-hover");

        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-rest", 450);
        t.hover("panel-quick-settings", "qs-tile-wifi", "qs-split-left-hover");
        t.hover("panel-quick-settings", "qs-open-wifi", "qs-split-right-hover");

        const mediaRefreshAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.capture("panel-media", "media-rest", 400);
        t.hover("panel-media", "media-sink-toggle", "media-sink-hover");
        t.hover("panel-media", "media-play-pause", "media-play-hover");
        t.hover("panel-media", "media-progress", "media-progress-hover");

        t.control(["settings", "idle"], '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}');
        t.capture("settings-window", "idle-rest", 400);
        t.hover("settings-window", "settings-idle-rule-dpms", "idle-rule-hover");
        t.hover("settings-window", "settings-idle-switch-dpms", "idle-switch-hover");

        const wpListAt = t.after(20);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.capture("settings-window", "settings-app-rest", 400);
        t.hover("settings-window", "settings-nav-bar", "settings-nav-hover");
        t.hover("settings-window", "settings-wp-wp-2", "settings-wp-hover");
        t.wheel("settings-window", "settings-appearance-pane", 300);
        t.capture("settings-window", "settings-seg-rest", 240);
        t.hover("settings-window", "settings-motion-expressive", "settings-seg-hover");

        const wpEntry = {
          source_path: catalogItems[0]!.source_path,
          media: null,
          width: 2560,
          height: 1440,
          fit: "cover",
        };
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-hover-atlas",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "wayland.workspaces": makeWorkspacesTopic([{ id: 1, active: true }, { id: 2 }]),
              "wayland.windows": {
                capability: "connected",
                windows: [
                  makeWindow(10, "org.example.editor", "z-shell — Editor", { activated: true }),
                ],
              },
              "desktop.apps": defaultApps,
              "desktop.notifications": makeNotificationsTopic(
                [],
                [
                  makeNotification(1, {
                    app_name: "Ghostty",
                    summary: "Build completed",
                    actions: [
                      { key: "default", label: "" },
                      { key: "open", label: "Open" },
                    ],
                  }),
                  makeNotification(2, { app_name: "System", summary: "Snapshot synced" }),
                ],
              ),
              clipboard: makeClipboardTopic([
                makeClipboardEntry(101, "https://github.com/ariakit/ariakit"),
                makeClipboardEntry(102, "Wallpaper", { pinned: true }),
              ]),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("jellypilot", {
                  identity: "JellyPilot",
                  playback_status: "paused",
                  capabilities: { can_seek: false },
                  metadata: {
                    title: "Unseekable Stream",
                    artists: ["Live Radio"],
                    album: "Broadcast",
                    length_us: 180_000_000,
                  },
                }),
              ]),
              "system.audio": makeAudioTopic(0.65, {
                sinks: [
                  makeAudioSink(1, "speakers", "Studio Speakers", 0.65),
                  makeAudioSink(2, "headphones", "WH-1000XM5", 0.45),
                ],
                sources: [],
              }),
              "system.network": makeNetworkTopic(),
              "session.idle": makeIdleTopic({
                rules: [
                  makeIdleRule("lock", "lock", 300),
                  makeIdleRule("dpms", "screen_off", 600, {
                    locked_timeout_seconds: 30,
                    pre_action_fade_seconds: 0,
                  }),
                ],
              }),
              wallpaper: makeWallpaperTopic(catalogItems[0]!.source_path, catalogItems.length, {
                slideshow_seconds: 0,
                per_output: { "DP-1": wpEntry },
              }),
              settings: makeSettings({
                bar: { style: "floating", gaps: 12 },
                wallpaper: { directories: ["~/Pictures/Wallpapers"], slideshow_seconds: 0 },
              }),
            },
            commands: [
              { name: "media.refresh", payload: { player_id: "jellypilot" }, atMs: mediaRefreshAt },
              {
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpListAt,
                result: { data: { total: catalogItems.length, items: catalogItems } },
              },
              emptyThemeList(wpListAt),
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 28, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const calR = cap("panel-calendar", "cal-rest");
        const calCard = treeNode(calR.tree, "cal-notif-1").boundsDevice!;
        assertCardHover(calR, cap("panel-calendar", "cal-card-hover"), "cal-notif-1", "cal");
        assertIsolatedHover(
          calR,
          cap("panel-calendar", "cal-dismiss-hover"),
          "cal-notif-dismiss-1",
          { x: calCard.x + 6, y: calCard.y + 10, width: 120, height: 32 },
          "cal-dismiss",
        );
        expect(diffNode(calR, cap("panel-calendar", "cal-archived-hover"), "cal-notif-2")).toBe(0);
        expect(
          diffNode(calR, cap("panel-calendar", "cal-archived-dismiss"), "cal-notif-dismiss-2"),
        ).toBeGreaterThan(20);

        const clipR = cap("clipboard-overlay", "clip-rest");
        const clipCard = treeNode(clipR.tree, "clip-entry-101").boundsDevice!;
        const clipBody = { x: clipCard.x + 6, y: clipCard.y + 8, width: 160, height: 22 };
        assertCardHover(
          clipR,
          cap("clipboard-overlay", "clip-body-hover"),
          "clip-entry-101",
          "clip",
        );
        assertIsolatedHover(
          clipR,
          cap("clipboard-overlay", "clip-filter-hover"),
          "clipboard-type-trigger",
          clipBody,
          "clip-filter",
        );
        assertIsolatedHover(
          clipR,
          cap("clipboard-overlay", "clip-actions-hover"),
          "clipboard-actions-toggle",
          clipBody,
          "clip-actions",
        );

        const idleR = cap("settings-window", "idle-rest");
        const idleCard = treeNode(idleR.tree, "settings-idle-rule-card-dpms").boundsDevice!;
        assertCardHover(
          idleR,
          cap("settings-window", "idle-rule-hover"),
          "settings-idle-rule-card-dpms",
          "idle",
        );
        assertIsolatedHover(
          idleR,
          cap("settings-window", "idle-switch-hover"),
          "settings-idle-switch-dpms",
          { x: idleCard.x + 6, y: idleCard.y + 10, width: 180, height: 24 },
          "idle-switch",
        );

        const qsR = cap("panel-quick-settings", "qs-rest");
        assertIsolatedHover(
          qsR,
          cap("panel-quick-settings", "qs-split-left-hover"),
          "qs-tile-wifi",
          treeNode(qsR.tree, "qs-open-wifi").boundsDevice!,
          "qs-left",
        );
        assertIsolatedHover(
          qsR,
          cap("panel-quick-settings", "qs-split-right-hover"),
          "qs-open-wifi",
          treeNode(qsR.tree, "qs-tile-wifi").boundsDevice!,
          "qs-right",
        );

        const mediaR = cap("panel-media", "media-rest");
        expect(
          diffNode(mediaR, cap("panel-media", "media-sink-hover"), "media-sink-toggle"),
        ).toBeGreaterThan(20);
        expect(
          diffNode(mediaR, cap("panel-media", "media-play-hover"), "media-play-pause"),
        ).toBeGreaterThan(20);
        expect(diffNode(mediaR, cap("panel-media", "media-progress-hover"), "media-progress")).toBe(
          0,
        );

        const appR = cap("settings-window", "settings-app-rest");
        expect(
          diffNode(appR, cap("settings-window", "settings-nav-hover"), "settings-nav-bar"),
        ).toBeGreaterThan(20);
        expect(
          diffNode(
            cap("settings-window", "settings-seg-rest"),
            cap("settings-window", "settings-seg-hover"),
            "settings-motion-expressive",
          ),
        ).toBeGreaterThan(20);
        expect(
          diffNode(appR, cap("settings-window", "settings-wp-hover"), "settings-wp-wp-2"),
        ).toBeGreaterThan(20);

        expect(
          diffNode(cap("bar-dp-1", "bar-rest"), cap("bar-dp-1", "bar-clock-hover"), "bar-clock"),
        ).toBeGreaterThan(20);
        const dockR = cap("dock-dp-1", "dock-rest");
        const dApp = treeNode(dockR.tree, "dock-app-org.example.browser").boundsDevice!;
        expect(
          diffRegionPixels(dockR.image, cap("dock-dp-1", "dock-app-hover").image, {
            x: Math.max(0, dApp.x - 10),
            y: Math.max(0, dApp.y - 12),
            width: dApp.width + 20,
            height: dApp.height + 20,
          }),
        ).toBeGreaterThan(20);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 10. Capture prefix: z-shell-preview-design-toast-stack (toast-stack-collapsed)
  previewTest(
    "L4 12C Top-Right Notification Stack: 3-App Grouped Stream & In-Place +N Collapse/Expand",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-toast-stack-",
      );
      try {
        const popups = [
          makeNotification(301, {
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "QuickFlash (#mobile)",
            actions: [{ key: "default", label: "" }],
          }),
          makeNotification(302, {
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "Design Review (#shell)",
          }),
          makeNotification(303, {
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "CI Bot (#builds)",
          }),
          makeNotification(304, {
            app_name: "niri",
            app_key: "desktop:niri",
            summary: "Screenshot captured",
            actions: [{ key: "open", label: "Open" }],
          }),
          makeNotification(305, {
            app_name: "Ghostty",
            app_key: "desktop:com.mitchellh.ghostty",
            summary: "Approval requested",
            actions: [{ key: "terminal", label: "Show terminal" }],
          }),
          makeNotification(306, {
            app_name: "System",
            app_key: "name:System",
            summary: "Backup finished",
          }),
        ];
        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);
        t.capture("notification-toasts", "toast-stack-collapsed", 450);
        const pauseTrueAt = t.after(20);
        t.click("notification-toasts", "toast-group-toggle-301");
        t.capture("notification-toasts", "toast-stack-expanded", 450);
        const pauseFalseAt = t.after(20);
        t.click("notification-toasts", "toast-group-toggle-301");
        t.capture("notification-toasts", "toast-stack-recollapsed", 450);
        const clearAt = t.after(15);
        t.advance("clear", 200);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-toast-stack",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "desktop.notifications": makeNotificationsTopic(popups, popups),
            },
            topicUpdates: [
              {
                atMs: clearAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic([], popups),
              },
            ],
            commands: [
              { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseTrueAt },
              { name: "notifications.set-paused", payload: { paused: false }, atMs: pauseFalseAt },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);

        const col = readCapture(out, "notification-toasts", "toast-stack-collapsed").tree;
        expectNodes(col, [
          "toast-card-301",
          "toast-deck-layer-1-301",
          "toast-deck-layer-2-301",
          "toast-card-304",
          "toast-card-305",
        ]);
        expect(treeNode(col, "toast-group-count-301").text).toBe("3");
        expect(hasNode(col, "toast-card-302") || hasNode(col, "toast-card-306")).toBe(false);

        const exp = readCapture(out, "notification-toasts", "toast-stack-expanded");
        expectNodes(exp.tree, [
          "toast-group-header-301",
          "toast-card-301",
          "toast-card-302",
          "toast-card-303",
          "toast-card-304",
          "toast-card-305",
        ]);
        expect(hasNode(exp.tree, "toast-card-306")).toBe(false);
        expect(exp.image.height).toBeGreaterThan(456);

        const recol = readCapture(out, "notification-toasts", "toast-stack-recollapsed").tree;
        expectNodes(recol, ["toast-deck-peek-301"]);
        expect(hasNode(recol, "toast-card-302")).toBe(false);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 11. Capture prefix: z-shell-preview-design-sysmon (sysmon-popover, sysmon-window-overview)
  previewTest(
    "L4 System Monitor (04C & 22J): Horizontal Trigger, Multi-Monitor, Mutual Exclusion, Subviews & Time-Range Curves",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-sysmon-");
      try {
        const t = createVirtualTimeline();
        t.boot([
          makeMonitor("DP-1", "DP-1", 1440, 900),
          makeMonitor("HDMI-A-1", "HDMI-A-1", 1280, 720, { x: 1440 }),
        ]);
        t.capture("bar-dp-1", "bar-sysmon-horizontal");

        t.click("bar-dp-1", "bar-sysmon");
        t.capture("panel-system-monitor", "sysmon-popover", 450);
        t.click("bar-dp-1", "bar-sysmon");
        t.advance("close-pop", 350);
        t.control(
          ["status"],
          '{"publicStatus":"ready","hostStatus":"ready","themeDark":true,"daemonVersion":"0.1.0-preview","monitors":["DP-1","HDMI-A-1"],"activePanel":null}',
        );

        t.click("bar-dp-1", "bar-sysmon");
        t.advance("reopen", 400);
        t.click("bar-hdmi-a-1", "bar-sysmon");
        t.capture("panel-system-monitor", "sysmon-popover-hdmi", 400);

        t.click("bar-dp-1", "bar-clock");
        t.advance("m-cal", 350);
        const mediaRefreshAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.advance("m-media", 350);
        t.click("bar-dp-1", "bar-quick-settings");
        t.advance("m-qs", 350);
        t.click("bar-dp-1", "bar-sysmon");
        t.advance("m-sysmon", 400);

        t.click("panel-system-monitor", "sysmon-popout");
        t.capture("system-monitor-window", "sysmon-window-overview", 450);
        for (const range of ["5m", "15m"] as const) {
          t.click("system-monitor-window", `sysmon-range-${range}`);
          t.capture("system-monitor-window", `sysmon-window-${range}`, 350);
        }
        for (const tab of ["cpu", "memory", "gpu", "storage"] as const) {
          t.click("system-monitor-window", `sysmon-nav-${tab}`);
          t.capture("system-monitor-window", `sysmon-window-${tab}`, 300);
        }
        t.click("system-monitor-window", "sysmon-window-close");
        t.advance("win-close", 120);
        t.click("bar-dp-1", "bar-sysmon");
        t.advance("reopen-pop", 350);
        t.click("panel-system-monitor", "sysmon-popout");
        t.capture("system-monitor-window", "sysmon-window-reopened", 400);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-sysmon",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(
                makeOutput(1, "DP-1", 1440, 900),
                makeOutput(2, "HDMI-A-1", 1280, 720, { x: 1440 }),
              ),
              "wayland.workspaces": makeWorkspacesTopic(
                [
                  { id: 1, groupId: 1, active: true },
                  { id: 2, groupId: 2, coordinates: [1], active: true },
                ],
                [
                  { group_id: 1, output_instance_ids: [1] },
                  { group_id: 2, output_instance_ids: [2] },
                ],
              ),
              "desktop.media": makeMediaTopic([makeMediaPlayer("spotify")]),
              "system.audio": makeAudioTopic(0.6),
              "system.power": makePowerTopic(),
              "system.telemetry": makeSampleTelemetrySnapshot(),
              settings: makeSettings({ bar: { style: "floating" } }),
            },
            commands: [
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: mediaRefreshAt },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 11, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const barC = cap("bar-dp-1", "bar-sysmon-horizontal").tree;
        expect(treeNode(barC, "bar-sysmon").boundsLogical!.height).toBeCloseTo(32, 0);
        expect([
          treeNode(barC, "bar-sysmon-cpu").text,
          treeNode(barC, "bar-sysmon-ram").text,
        ]).toEqual(["24%", "36%"]);

        const pop = cap("panel-system-monitor", "sysmon-popover");
        assertPopupChrome(pop, "panel-root-system-monitor", "sysmon-popover", { width: 396 });
        if (treeNode(pop.tree, "panel-system-monitor").scrollMetrics)
          expect(treeNode(pop.tree, "panel-system-monitor").scrollMetrics!.overflowY).toBe(false);
        expectNodes(pop.tree, [
          "sysmon-poll-pill",
          "sysmon-popout",
          "sysmon-tile-gpu",
          "sysmon-tile-thermal",
          "sysmon-tile-network",
          "sysmon-tile-disk",
        ]);
        expect(
          treeNode(
            cap("panel-system-monitor", "sysmon-popover-hdmi").tree,
            "panel-root-system-monitor",
          ).boundsLogical!.width,
        ).toBeCloseTo(396, 1);

        const win = cap("system-monitor-window", "sysmon-window-overview");
        expect([win.image.width, win.image.height]).toEqual([820, 600]);
        expect([pixel(win.image, 0, 0)[3], pixel(win.image, 819, 599)[3]]).toEqual([255, 255]);
        assertMinHitTargets(win.tree, "sysmon-window");
        const readings = win.tree.nodes.filter((node) => node.kind === "text");
        for (const reading of ["24%", "36%", "18%", "52°C", "46°C"]) {
          expect(readings.filter((node) => node.text?.includes(reading))).toHaveLength(1);
        }
        if (treeNode(win.tree, "sysmon-content-scroll").scrollMetrics)
          expect(treeNode(win.tree, "sysmon-content-scroll").scrollMetrics!.overflowY).toBe(false);
        const [win5m, win15m] = [
          cap("system-monitor-window", "sysmon-window-5m"),
          cap("system-monitor-window", "sysmon-window-15m"),
        ];
        expect(diffNode(win, win5m, "sysmon-win-cpu-chart")).toBeGreaterThan(40);
        expect(diffNode(win5m, win15m, "sysmon-win-cpu-chart")).toBeGreaterThan(40);
        expect(treeNode(win.tree, "sysmon-win-net-chart-scale-max").text).toBe("5 MB/s");

        for (const tab of ["cpu", "memory", "gpu", "storage"] as const)
          expectNodes(cap("system-monitor-window", `sysmon-window-${tab}`).tree, [
            `sysmon-${tab}-pane`,
          ]);
        expect(
          treeNode(
            cap("system-monitor-window", "sysmon-window-storage").tree,
            "sysmon-detail-disk-chart-scale-max",
          ).text,
        ).toBe("50 MB/s");
        expectNodes(cap("system-monitor-window", "sysmon-window-reopened").tree, [
          "sysmon-overview-pane",
        ]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 12. Capture prefix: z-shell-preview-design-tray-keepawake (bar-layout-22b, idle-keep-awake-22cb, tray-rules-22b2, tray-overflow-09e)
  previewTest(
    "L4 Bar Q4 Order, 01 Keep Awake, 09E Tray Overflow, 22B/22B-2 Tray Rules & 22C/22C-B Keep Awake",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-tray-keepawake-",
      );
      try {
        const monitor = makeMonitor("DP-1", "DP-1", 1440, 900);
        const trayDropbox = makeTrayItem("dropbox-99", {
          app_id: "dropbox",
          title: "Dropbox",
          item_is_menu: true,
          menu: {
            revision: 1,
            root: makeTrayMenuNode(0, null, { children: [makeTrayMenuNode(1, "Pause syncing")] }),
          },
        });
        const trayDiscord = makeTrayItem("discord-1", { app_id: "discord", title: "Discord" });
        const trayHidden = makeTrayItem("slack-hidden", {
          app_id: "slack-hidden",
          title: "Hidden App",
          icon_name: null,
          status: "Passive",
        });
        const trayTransient = makeTrayItem(":1.88/org/ayatana/NotificationItem/transient", {
          app_id: null,
          title: "",
          icon_name: null,
        });

        const t = createVirtualTimeline();
        t.boot([monitor]);
        t.capture("bar-dp-1", "bar-docked-tray");

        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-keep-awake", 450);
        t.key("panel-quick-settings", "Escape");
        t.advance("qs-dis", 250);

        t.click("bar-dp-1", "bar-network");
        t.capture("panel-quick-settings", "qs-network-direct", 450);
        t.click("bar-dp-1", "bar-audio");
        t.capture("panel-quick-settings", "qs-sound-inplace", 450);
        t.click("panel-quick-settings", "qs-back");
        t.capture("panel-quick-settings", "qs-back-main", 450);
        t.key("panel-quick-settings", "Escape");
        t.advance("qs-dis2", 250);

        t.click("bar-dp-1", "bar-tray-overflow-toggle");
        t.capture("tray-overflow", "tray-overflow-09e", 400);
        t.click("tray-overflow", "tray-overflow-item-dropbox-99");
        t.capture("tray-menu", "tray-overflow-menu-handoff", 400);
        t.key("tray-menu", "Escape");
        t.advance("ov-dis", 250);

        t.click("bar-dp-1", "bar-tray-overflow-toggle", "secondary");
        t.capture("settings-window", "tray-rules-22b2", 400);
        t.click("settings-window", "tray-rule-reset-dropbox");
        const resetOneAt = t.after(15);
        t.advance("reset-one", 20);
        t.click("settings-window", "tray-rules-reset-all");
        const resetAllAt = t.after(15);
        t.advance("reset-all", 20);
        t.click("settings-window", "settings-tray-rules-back");
        t.capture("settings-window", "bar-layout-22b", 350);
        t.click("settings-window", "settings-nav-idle");
        t.capture("settings-window", "idle-keep-awake-22cb", 350);
        t.click("settings-window", "settings-window-close");
        t.advance("win-close", 200);

        t.click("bar-dp-1", "bar-tray-overflow-toggle");
        t.advance("ov-reopen", 350);
        const dropAt = t.after(15);
        t.advance("ov-empty", 300);
        t.monitors([monitor], "after-overflow-empty");

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-tray-keepawake",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "wayland.workspaces": makeWorkspacesTopic([
                { id: 1, name: "design" },
                { id: 2, name: "main", active: true },
              ]),
              settings: makeSettings({
                bar: {
                  style: "docked",
                  gaps: 0,
                  dock_enabled: false,
                  workspace_numbers: false,
                  tray: {
                    default_action: "show",
                    rules: { dropbox: "collapse", "slack-hidden": "hide" },
                  },
                },
              }),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("spotify", {
                  position_us: 30_000_000,
                  metadata: { title: "Flow", length_us: 180_000_000 },
                }),
              ]),
              "system.network": makeNetworkTopic({
                activeSsid: null,
                activeApId: null,
                vpn_profiles: [],
                ethernet: [
                  {
                    id: "/org/freedesktop/NetworkManager/Devices/2",
                    interface: "enp18s0",
                    carrier: true,
                    speed_mbps: 2500,
                    ipv4: "192.168.1.42/24",
                    available_profiles: [{ id: "wired-uuid", name: "Wired 1" }],
                    active_connection: {
                      id: "/org/freedesktop/NetworkManager/ActiveConnection/1",
                      profile_id: "wired-uuid",
                      name: "Wired 1",
                      state: "activated",
                    },
                  },
                ],
              }),
              "system.telemetry": makeSampleTelemetrySnapshot(),
              "desktop.tray": {
                available: true,
                items: [trayDiscord, trayDropbox, trayHidden, trayTransient],
              },
              "session.idle": makeIdleTopic({
                caffeine: true,
                caffeine_scope: "sleep",
                caffeine_duration_seconds: 3600,
                caffeine_expires_at_ms: Date.UTC(2023, 10, 15, 0, 0, 0),
                rules: [makeIdleRule("lock", "lock", 300)],
              }),
            },
            topicUpdates: [
              {
                atMs: dropAt,
                topic: "desktop.tray",
                revision: 2,
                data: { available: true, items: [trayDiscord, trayHidden, trayTransient] },
              },
            ],
            commands: [
              {
                socket: "host",
                name: "settings.patch",
                payload: { bar: { tray: { rules: { dropbox: null } } } },
                atMs: resetOneAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { bar: { tray: null } },
                atMs: resetAllAt,
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 10, 0);
        expect(previewSurfaces(out, "after-overflow-empty")).not.toContain("tray-overflow");

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const barCap = cap("bar-dp-1", "bar-docked-tray").tree;
        expect(treeNode(barCap, "ws-2").text).toBe("main");
        const [mB, sB, tB] = ["bar-media", "bar-sysmon", "bar-tray"].map(
          (id) => treeNode(barCap, id).boundsLogical!,
        );
        expect(sB!.x - (mB!.x + mB!.width)).toBeCloseTo(6, 1);
        expect(tB!.x - (sB!.x + sB!.width)).toBeCloseTo(6, 1);
        expect(tB!.x + tB!.width).toBeLessThan(treeNode(barCap, "bar-system").boundsLogical!.x);
        expectNodes(barCap, ["bar-keep-awake"]);
        expect(
          hasNode(barCap, "tray-item-dropbox-99") || hasNode(barCap, "tray-item-slack-hidden"),
        ).toBe(false);

        const qsKa = cap("panel-quick-settings", "qs-keep-awake").tree;
        expectNodes(qsKa, ["qs-tile-caffeine"]);
        expect(hasNode(qsKa, "qs-open-caffeine")).toBe(false);
        expectNodes(cap("panel-quick-settings", "qs-network-direct").tree, ["net-eth-enp18s0"]);
        expectNodes(cap("panel-quick-settings", "qs-sound-inplace").tree, ["qs-page-sound"]);
        expectNodes(cap("panel-quick-settings", "qs-back-main").tree, ["qs-main"]);

        const ovCap = cap("tray-overflow", "tray-overflow-09e");
        expect(Math.round(treeNode(ovCap.tree, "tray-overflow-card").boundsLogical!.width)).toBe(
          50,
        );
        expect(pixel(ovCap.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expectNodes(cap("tray-menu", "tray-overflow-menu-handoff").tree, ["tray-menu-item-1"]);

        const rules = cap("settings-window", "tray-rules-22b2").tree;
        expectNodes(rules, ["tray-rule-row-dropbox", "tray-rule-row-transient"]);
        expect(rules.nodes.some((n) => n.text === "Session-only (no stable ID)")).toBe(true);
        expectNodes(cap("settings-window", "bar-layout-22b").tree, ["settings-bar-tray-card"]);
        expect(
          treeNode(
            cap("settings-window", "idle-keep-awake-22cb").tree,
            "settings-keep-awake-status",
          ).text ?? "",
        ).toContain("left");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  // 13. Capture prefix: z-shell-preview-design-store-12c (plugins-store-22i, plugin-detail-22k)
  previewTest(
    "L4 22I/22K Plugin Store (PNG Blobs + Pending Apply) & 12C App-Key Identity + Atomic Dismiss Preservation",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-store-12c-",
      );
      try {
        const [greenPng, bluePng, shotPng] = [
          makeSolidPngBytes(24, 24, 0x22, 0xc5, 0x5e),
          makeSolidPngBytes(24, 24, 0x3b, 0x82, 0xf6),
          makeSolidPngBytes(120, 72, 0xea, 0xb3, 0x08),
        ];
        const [chat1, chat2, buildA, buildB, mailApp] = [
          makeNotification(701, {
            app_name: "Chat",
            app_key: "desktop:chat",
            summary: "Message 1",
          }),
          makeNotification(702, {
            app_name: "Chat",
            app_key: "desktop:chat",
            summary: "Message 2",
          }),
          makeNotification(703, {
            app_name: "Build Bot",
            app_key: "desktop:build-a",
            summary: "Repo A green",
          }),
          makeNotification(704, {
            app_name: "Build Bot",
            app_key: "desktop:build-b",
            summary: "Repo B failed",
          }),
          makeNotification(705, {
            app_name: "Mail",
            app_key: "desktop:mail",
            summary: "4th app retained",
          }),
        ];
        const replaced1 = { ...chat1, revision: 2, summary: "Message 1 replaced mid-dismiss" };

        const t = createVirtualTimeline();
        t.boot([makeMonitor("DP-1", "DP-1", 1440, 900)]);
        t.capture("notification-toasts", "toasts-12c-identity", 450);

        const [dismissAt, pauseTrueAt, replacedAt] = [t.after(15), t.after(16), t.after(25)];
        t.click("notification-toasts", "toast-dismiss-701");
        t.capture("notification-toasts", "toasts-12c-replaced", 400);

        const [clearAt, pauseFalseAt] = [t.after(10), t.after(20)];
        t.advance("clear", 250);

        const wpAt = t.after(15);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.advance("app", 250);
        const [subPluginsAt, cat1At, cat2At, wIcon1At] = [
          t.after(10),
          t.after(12),
          t.after(20),
          t.after(30),
        ];
        t.click("settings-window", "settings-nav-plugins");
        t.advance("installed", 300);

        const [wIcon2At, pIconAt] = [t.after(10), t.after(15)];
        t.click("settings-window", "plugins-mode-discover");
        t.capture("settings-window", "plugins-store-22i", 300);

        const [detailAt, auditAt, wIcon3At, shotAt] = [
          t.after(15),
          t.after(20),
          t.after(25),
          t.after(35),
        ];
        t.click("settings-window", "plugin-card-action-acme/weather");
        t.capture("settings-window", "plugin-detail-22k", 350);

        t.click("settings-window", "plugin-detail-approve");
        t.capture("settings-window", "plugin-approve-modal", 300);
        t.click("settings-window", "plugin-approval-cancel");
        t.advance("approve-close", 120);
        const unsubAt = t.after(10);
        t.click("settings-window", "settings-window-close");
        t.advance("close", 250);

        const pendingWeather = {
          ...(makeSamplePluginsTopicSnapshot().plugins[0] as Record<string, unknown>),
          approved: false,
          enabled: false,
        };
        const storePlugins = makeSamplePluginsTopicSnapshot({
          plugins: [pendingWeather],
          counts: { total: 1, enabled: 0, approved: 0, pending_approval: 1, revoked: 0 },
        });
        const emptyHost = {
          commands: [],
          imagePrefixes: [],
          unixSockets: [],
          namedSockets: [],
          shellSurfaces: false,
          controlChannel: false,
        };
        const emptyBus = {
          topicsRead: [],
          topicsPublish: [],
          commandsRegister: [],
          inhibitors: false,
        };
        const weatherBus = {
          topicsRead: ["desktop.notifications"],
          topicsPublish: [],
          commandsRegister: ["weather.refresh"],
          inhibitors: false,
        };
        const makeCat = (
          id: string,
          name: string,
          summary: string,
          category: string,
          ver: string,
          icon: ReturnType<typeof makeBlobHandle>,
          installed: unknown,
        ) => ({
          id,
          preferred_source_id: "official",
          name,
          summary,
          category,
          latest_version: ver,
          icon,
          has_icon: true,
          update_available: installed !== null,
          installed,
          sources: [
            {
              source_id: "official",
              source_name: "Official Registry",
              priority: 100,
              latest_version: ver,
              yanked: false,
              advisories: [],
            },
          ],
        });
        const weatherIcon = makeBlobHandle("plugin-weather-icon", greenPng.length);
        const catItems = [
          makeCat(
            "acme/weather",
            "Weather Strip",
            "Menu bar weather forecast pill and daily outlook",
            "widgets",
            "1.3.0",
            weatherIcon,
            pendingWeather,
          ),
          makeCat(
            "acme/pomodoro",
            "Focus Timer",
            "Minimal Pomodoro countdown bar widget",
            "productivity",
            "0.4.0",
            makeBlobHandle("plugin-pomo-icon", bluePng.length),
            null,
          ),
        ];

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-design-store-12c",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "desktop.notifications": makeNotificationsTopic(
                [chat1, chat2, buildA, buildB, mailApp],
                [chat1, chat2, buildA, buildB, mailApp],
              ),
            },
            publicTopicSubscriptions: [
              { topic: "plugins", id: 31, atMs: subPluginsAt, data: storePlugins },
            ],
            publicTopicUnsubscribes: [{ topic: "plugins", id: 36, atMs: unsubAt }],
            topicUpdates: [
              {
                atMs: replacedAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic(
                  [replaced1, buildA, buildB, mailApp],
                  [replaced1, buildA, buildB, mailApp],
                ),
              },
              {
                atMs: clearAt,
                topic: "desktop.notifications",
                revision: 3,
                data: makeNotificationsTopic([], [replaced1, buildA, buildB, mailApp]),
              },
            ],
            commands: [
              {
                id: 26,
                name: "notifications.dismiss-popups",
                payload: {
                  items: [
                    { id: 701, revision: 1 },
                    { id: 702, revision: 1 },
                  ],
                },
                atMs: dismissAt,
                result: { data: { dismissed_ids: [702], skipped: 1 } },
              },
              {
                id: 27,
                name: "notifications.set-paused",
                payload: { paused: true },
                atMs: pauseTrueAt,
              },
              {
                id: 28,
                name: "notifications.set-paused",
                payload: { paused: false },
                atMs: pauseFalseAt,
              },
              {
                id: 29,
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpAt,
                result: { data: { items: [], total: 0 } },
              },
              { ...emptyThemeList(wpAt), id: 30 },
              {
                id: 32,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: cat1At,
                result: { data: { total: 2, offset: 0, limit: 30, items: catItems } },
              },
              {
                id: 33,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: cat2At,
                result: { data: { total: 2, offset: 0, limit: 30, items: catItems } },
              },
              {
                id: 34,
                name: "plugins.catalog.detail",
                payload: { id: "acme/weather" },
                atMs: detailAt,
                result: {
                  data: {
                    id: "acme/weather",
                    preferred_source_id: "official",
                    name: "Weather Strip",
                    summary: "Menu bar weather forecast pill and daily outlook",
                    category: "widgets",
                    latest_version: "1.3.0",
                    installed: pendingWeather,
                    installed_capabilities: { host: emptyHost, bus: weatherBus },
                    offerings: [
                      {
                        source_id: "official",
                        source_name: "Official Registry",
                        priority: 100,
                        source_identity: "https://plugins.z-shell.dev/catalog-v1.json",
                        latest_version: "1.3.0",
                        yanked: false,
                        advisories: [],
                        author: "Acme Org",
                        summary: "Menu bar weather forecast pill and daily outlook",
                        tags: ["bar", "weather"],
                        homepage: "https://plugins.z-shell.dev/acme/weather",
                        icon: weatherIcon,
                        screenshots: [
                          {
                            media: makeBlobHandle("plugin-weather-shot", shotPng.length),
                            caption: "Bar widget preview",
                          },
                        ],
                        releases: [
                          {
                            version: "1.3.0",
                            plugin_api: 1,
                            shared_runtime_abi: "z-shell-plugin-v1",
                            min_shell_version: null,
                            content_digest: "sha256:ccc333ddd444",
                          },
                        ],
                      },
                    ],
                  },
                },
              },
              {
                id: 35,
                name: "plugins.audit",
                payload: { id: "acme/weather" },
                atMs: auditAt,
                result: {
                  data: {
                    plugin: pendingWeather,
                    diff: {
                      added: { host: emptyHost, bus: weatherBus },
                      removed: { host: emptyHost, bus: emptyBus },
                    },
                    net_added_host_capabilities: emptyHost,
                    current_content_digest: "sha256:aaa111bbb222",
                    digest_matches: true,
                    requested_capabilities: { host: emptyHost, bus: weatherBus },
                  },
                },
              },
              blobCmd("plugins.catalog.fetch-blob", "plugin-weather-icon", greenPng, wIcon1At, 3),
              blobCmd("plugins.catalog.fetch-blob", "plugin-weather-icon", greenPng, wIcon2At, 4),
              blobCmd("plugins.catalog.fetch-blob", "plugin-pomo-icon", bluePng, pIconAt, 5),
              blobCmd("plugins.catalog.fetch-blob", "plugin-weather-icon", greenPng, wIcon3At, 6),
              blobCmd("plugins.catalog.fetch-blob", "plugin-weather-shot", shotPng, shotAt, 7),
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 5, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const idCap = cap("notification-toasts", "toasts-12c-identity").tree;
        expectNodes(idCap, [
          "toast-card-701",
          "toast-deck-peek-701",
          "toast-card-703",
          "toast-card-704",
        ]);
        expect(hasNode(idCap, "toast-card-705")).toBe(false);

        const repCap = cap("notification-toasts", "toasts-12c-replaced").tree;
        expect(repCap.nodes.some((n) => n.text === "Message 1 replaced mid-dismiss")).toBe(true);
        expect(hasNode(repCap, "toast-card-702")).toBe(false);

        const store = cap("settings-window", "plugins-store-22i").tree;
        expectNodes(store, [
          "plugins-runtime-banner",
          "plugin-card-acme/weather",
          "plugin-card-acme/pomodoro",
        ]);
        expect(store.nodes.some((n) => (n.text ?? "").includes("bun run build:shell"))).toBe(true);

        const detail = cap("settings-window", "plugin-detail-22k");
        expect(
          centerPixel(detail.image, treeNode(detail.tree, "plugin-detail-icon").boundsDevice),
        ).toEqual([0x22, 0xc5, 0x5e, 255]);
        expect(
          centerPixel(
            detail.image,
            treeNode(detail.tree, "plugin-detail-screenshot-img").boundsDevice,
          ),
        ).toEqual([0xea, 0xb3, 0x08, 255]);
        expectNodes(cap("settings-window", "plugin-approve-modal").tree, [
          "plugin-approval-dialog",
        ]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );
});
