import { beforeAll, describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import type { PublishedApplication } from "@hewel/zgui-build";
import {
  buildShellPreviewFixture,
  makeSamplePluginsTopicSnapshot,
  makeSampleSettingsSnapshot,
  makeSampleTelemetrySnapshot,
  makeSolidPngBytes,
  makeTwoActiveNicTelemetrySnapshot,
} from "./fixture-builder.ts";
import {
  assertRoundedBlurStrips,
  assertSameBounds,
  blurRegionCoversPoint,
  blurRegionIntersectsRect,
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  diffRegionPixels,
  expectCleanPreview,
  maxColAlpha,
  maxRowAlpha,
  pixel,
  pixelChannelDiff,
  previewAvailable,
  previewSurfaces,
  previewTest,
  readCapture,
  runPreview,
  shellDir,
  treeNode,
  type DeviceBounds,
} from "./preview-harness.ts";

let published: PublishedApplication;

describe("apps/shell design geometry & pixel lint", () => {
  beforeAll(async () => {
    if (!previewAvailable) return;
    published = await buildPublishedShell();
  });

  previewTest(
    "Design geometry & pixel lint: hit targets, shadow bleed, corner transparency, dock alignment, hover stability, and width tiers",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-");
      const interactiveRoles = new Set([
        "button",
        "switch",
        "slider",
        "menuItem",
        "menuItemCheckBox",
        "menuItemRadio",
        "tab",
      ]);
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const compactMonitor = {
          id: "HDMI-A-1",
          name: "HDMI-A-1",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [compactMonitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar",
          op: "capture",
          surface: "bar-hdmi-a-1",
          captureId: "bar",
        });
        timeline.step({
          id: "capture-dock",
          op: "capture",
          surface: "dock-hdmi-a-1",
          captureId: "dock",
        });
        timeline.step({
          id: "hover-dock-app",
          op: "pointer.move",
          target: { surface: "dock-hdmi-a-1", testId: "dock-app-org.example.editor" },
        });
        timeline.advance("dock-hover-settle", 250);
        timeline.step({
          id: "capture-dock-hover",
          op: "capture",
          surface: "dock-hdmi-a-1",
          captureId: "dock-hover",
        });

        timeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-settle", 450);
        timeline.step({
          id: "capture-qs",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs",
        });

        timeline.step({
          id: "open-qs-battery",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-battery-row" },
          button: "primary",
        });
        timeline.advance("qs-battery-settle", 400);
        timeline.step({
          id: "capture-qs-battery",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-battery",
        });

        timeline.step({
          id: "open-calendar",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("cal-settle", 450);
        timeline.step({
          id: "capture-cal",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal",
        });

        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-settle", 250);
        timeline.step({
          id: "capture-media",
          op: "capture",
          surface: "panel-media",
          captureId: "media",
        });

        const wallpaperListAtMs = timeline.after(20);
        timeline.step({
          id: "open-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        timeline.advance("settings-settle", 250);
        timeline.step({
          id: "capture-settings",
          op: "capture",
          surface: "settings-window",
          captureId: "settings",
        });

        timeline.step({
          id: "open-settings-bar",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-nav-bar" },
          button: "primary",
        });
        timeline.advance("settings-bar-settle", 250);
        timeline.step({
          id: "capture-settings-bar",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-bar",
        });

        timeline.step({
          id: "open-settings-idle",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-nav-idle" },
          button: "primary",
        });
        timeline.advance("settings-idle-settle", 250);
        timeline.step({
          id: "capture-settings-idle",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-idle",
        });

        timeline.step({
          id: "open-settings-power",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-nav-power" },
          button: "primary",
        });
        timeline.advance("settings-power-settle", 250);
        timeline.step({
          id: "capture-settings-power",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-power",
        });
        timeline.step({
          id: "close-settings",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["settings", "close"], reply: { text: '{"settingsWindowOpen":false}' } },
        });
        timeline.advance("settings-close-settle", 100);

        timeline.step({
          id: "open-power-dialog",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["power", "poweroff"],
            reply: { text: '{"pendingPowerAction":"poweroff"}' },
          },
        });
        timeline.advance("power-settle", 450);
        timeline.step({
          id: "capture-power",
          op: "capture",
          surface: "power-dialog",
          captureId: "power",
        });

        const launcherQueryAtMs = timeline.after(20);
        timeline.step({
          id: "open-launcher",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "launcher"], reply: { text: '{"activePanel":"launcher"}' } },
        });
        timeline.advance("launcher-settle", 350);
        timeline.step({
          id: "capture-launcher",
          op: "capture",
          surface: "launcher-overlay",
          captureId: "launcher",
        });

        timeline.step({
          id: "open-overview",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-overview" },
          button: "primary",
        });
        timeline.advance("overview-settle", 450);
        timeline.step({
          id: "capture-overview",
          op: "capture",
          surface: "overview-overlay",
          captureId: "overview",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-geometry-lint",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "HDMI-A-1",
                      description: "Compact Laptop",
                      make: "Test",
                      model: "1280x720",
                      x: 0,
                      y: 0,
                      width: 1280,
                      height: 720,
                      mode_width: 1280,
                      mode_height: 720,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "design",
                      id_str: "1",
                      coordinates: [1],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "main",
                      id_str: "2",
                      coordinates: [2],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 3,
                      group_id: 1,
                      name: "chat",
                      id_str: "3",
                      coordinates: [3],
                      active: false,
                      urgent: true,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 4,
                      group_id: 1,
                      name: "4",
                      id_str: "4",
                      coordinates: [4],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "wayland.windows": {
                  capability: "connected",
                  windows: [
                    {
                      window_id: 10,
                      app_id: "org.example.editor",
                      title:
                        "VeryLongProjectName — crates/z-shell-theme/src/palette.rs — Extremely Verbose Editor Window Title That Must Truncate",
                      activated: true,
                      minimized: false,
                      maximized: false,
                      fullscreen: false,
                      output_instance_ids: [1],
                    },
                    {
                      window_id: 11,
                      app_id: "org.example.browser",
                      title: "Paper — z-shell",
                      activated: false,
                      minimized: false,
                      maximized: false,
                      fullscreen: false,
                      output_instance_ids: [1],
                    },
                  ],
                },
                "desktop.apps": {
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
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  active: [],
                  history: [
                    {
                      id: 1,
                      app_name: "System",
                      summary: "Update ready",
                      body: "Concentric badge cap check",
                      app_icon: "",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                  ],
                },
                "desktop.ime": {
                  available: true,
                  mode: "indicator_only",
                  active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                  group_ims: [{ unique_name: "keyboard-us", label: "English", short_label: "EN" }],
                  properties: [],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 60_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title:
                          "An Exceptionally Long Ambient Track Title Designed To Test Bar Collision Constraints",
                        artists: ["Synthetic Orchestra Featuring Extra Guests"],
                        album: "Geometry Verification",
                        length_us: 240_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  availability: "ready",
                  default_sink: "alsa_output.0",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "alsa_output.0",
                      description: "Speakers",
                      volume: 0.65,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                  source_outputs: [],
                },
                "system.power": {
                  available: true,
                  on_ac: false,
                  battery: {
                    percentage: 82,
                    state: "discharging",
                    time_to_empty_seconds: 19320,
                    time_to_full_seconds: null,
                    energy_rate_watts: 11.4,
                    capacity_percent: 96,
                    charge_cycles: 142,
                  },
                  profiles: {
                    available: true,
                    active_profile: "balanced",
                    profiles: ["performance", "balanced", "power-saver"],
                  },
                },
                "session.idle": {
                  service_status: { status: "running" },
                  caffeine: false,
                  inhibited: false,
                  active_inhibitors: [],
                  rules: [
                    {
                      name: "lock",
                      timeout_seconds: 300,
                      locked_timeout_seconds: null,
                      action: "lock",
                      resume_command: null,
                      pre_action_fade_seconds: 2,
                      enabled: true,
                    },
                    {
                      name: "dpms",
                      timeout_seconds: 600,
                      locked_timeout_seconds: 30,
                      action: "screen_off",
                      resume_command: null,
                      pre_action_fade_seconds: 2,
                      enabled: true,
                    },
                  ],
                },
                settings: {
                  ...makeSampleSettingsSnapshot(),
                  bar: { ...makeSampleSettingsSnapshot().bar, style: "floating" },
                  theme: { ...makeSampleSettingsSnapshot().theme, backdrop_blur: true },
                },
              },
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
                {
                  id: 27,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: wallpaperListAtMs,
                  result: { total: 0, items: [] },
                },
                {
                  id: 28,
                  name: "launcher.query",
                  payload: { query: "", query_id: 1, limit: 18 },
                  atMs: launcherQueryAtMs,
                  result: {
                    data: {
                      query_id: 1,
                      items: [
                        {
                          provider_id: "desktop",
                          item_id: "org.example.editor",
                          title: "Editor",
                          icon: null,
                        },
                        {
                          provider_id: "desktop",
                          item_id: "org.example.browser",
                          title: "Browser",
                          icon: null,
                        },
                      ],
                    },
                  },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-geometry-lint",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 14, 0);
        const bar = readCapture(out, "bar-hdmi-a-1", "bar");
        const dock = readCapture(out, "dock-hdmi-a-1", "dock");
        const dockHover = readCapture(out, "dock-hdmi-a-1", "dock-hover");
        const qs = readCapture(out, "panel-quick-settings", "qs");
        const qsBattery = readCapture(out, "panel-quick-settings", "qs-battery");
        const cal = readCapture(out, "panel-calendar", "cal");
        const media = readCapture(out, "panel-media", "media");
        const settings = readCapture(out, "settings-window", "settings");
        const settingsBar = readCapture(out, "settings-window", "settings-bar");
        const settingsIdle = readCapture(out, "settings-window", "settings-idle");
        const settingsPower = readCapture(out, "settings-window", "settings-power");
        const power = readCapture(out, "power-dialog", "power");
        const launcher = readCapture(out, "launcher-overlay", "launcher");
        const overview = readCapture(out, "overview-overlay", "overview");

        // WCAG 2.2 SC 2.5.8: every visible interactive control must meet >= 24x24px hit area.
        for (const [label, tree] of [
          ["bar", bar.tree],
          ["dock", dock.tree],
          ["quick-settings", qs.tree],
          ["quick-settings-battery", qsBattery.tree],
          ["calendar", cal.tree],
          ["media", media.tree],
          ["settings", settings.tree],
          ["settings-bar", settingsBar.tree],
          ["settings-idle", settingsIdle.tree],
          ["settings-power", settingsPower.tree],
          ["power-dialog", power.tree],
          ["launcher", launcher.tree],
          ["overview", overview.tree],
        ] as const) {
          const controls = tree.nodes.filter(
            (node) => node.role && interactiveRoles.has(node.role) && node.boundsLogical,
          );
          expect(controls.length, label).toBeGreaterThan(0);
          for (const node of controls) {
            const bounds = node.boundsLogical!;
            expect(
              bounds.width,
              `${label} ${node.testId ?? node.role} width`,
            ).toBeGreaterThanOrEqual(24);
            expect(
              bounds.height,
              `${label} ${node.testId ?? node.role} height`,
            ).toBeGreaterThanOrEqual(24);
          }
        }

        // Shadow-Clipping Guard: transparent LayerSurface bleed edges must fade to near-zero alpha.
        expect(maxRowAlpha(bar.image, 0), "bar top edge shadow clipping").toBeLessThanOrEqual(8);
        expect(
          maxRowAlpha(bar.image, bar.image.height - 1),
          "bar bottom edge shadow clipping",
        ).toBeLessThanOrEqual(8);
        expect(maxRowAlpha(dock.image, 0), "dock top edge shadow clipping").toBeLessThanOrEqual(8);

        // Rounded Surface Corner & geometryInsets Outer Shadow Guard:
        // PopupSurface reserves POPOVER_SHADOW_INSETS (20/28/38/28) around visual windowGeometry G,
        // renders --shadow-level-2 cleanly in the bleed gutter fading to alpha <= 8 at all 4 buffer edges,
        // and keeps blurRegion strictly inside G.
        for (const [label, capture, rootTestId] of [
          ["quick-settings", qs, "panel-root-quick-settings"],
          ["quick-settings-battery", qsBattery, "panel-root-quick-settings"],
          ["calendar", cal, "panel-root-calendar"],
          ["media", media, "panel-root-media"],
        ] as const) {
          const w = capture.image.width - 1;
          const h = capture.image.height - 1;
          expect(pixel(capture.image, 0, 0), `${label} top-left corner transparent`).toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(capture.image, w, 0), `${label} top-right corner transparent`).toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(capture.image, 0, h), `${label} bottom-left corner transparent`).toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(capture.image, w, h), `${label} bottom-right corner transparent`).toEqual([
            0, 0, 0, 0,
          ]);
          expect(
            maxRowAlpha(capture.image, 0),
            `${label} top shadow edge <= 8`,
          ).toBeLessThanOrEqual(8);
          expect(
            maxRowAlpha(capture.image, h),
            `${label} bottom shadow edge <= 8`,
          ).toBeLessThanOrEqual(8);
          expect(
            maxColAlpha(capture.image, 0),
            `${label} left shadow edge <= 8`,
          ).toBeLessThanOrEqual(8);
          expect(
            maxColAlpha(capture.image, w),
            `${label} right shadow edge <= 8`,
          ).toBeLessThanOrEqual(8);

          const geom = capture.frame.windowGeometry;
          expect(geom, `${label} records xdg windowGeometry`).toBeDefined();
          expect(geom!.x, `${label} windowGeometry.x = left inset 28`).toBe(28);
          expect(geom!.y, `${label} windowGeometry.y = top inset 20`).toBe(20);
          expect(geom!.width, `${label} windowGeometry.width = 396`).toBe(396);
          expect(capture.image.width, `${label} surface buffer width = 396 + 56`).toBe(396 + 56);
          expect(capture.image.height, `${label} surface buffer height = visual height + 58`).toBe(
            geom!.height + 58,
          );

          const cardBounds = treeNode(capture.tree, rootTestId).boundsLogical!;
          expect(Math.round(cardBounds.x), `${label} visual card x`).toBe(28);
          expect(Math.round(cardBounds.y), `${label} visual card y`).toBe(20);
          // Bottom bleed gutter right below visual card renders visible drop shadow alpha.
          const shadowSample = pixel(
            capture.image,
            Math.round(geom!.x + geom!.width / 2),
            Math.round(geom!.y + geom!.height + 6),
          );
          expect(
            shadowSample[3],
            `${label} outer shadow visible in bottom bleed gutter`,
          ).toBeGreaterThan(15);

          // Declarative ext_background_effect_v1 blurRegion: <=45 strictly interior strips inside visual card G.
          assertRoundedBlurStrips(capture.frame.blurRegion, geom!, 22, `${label} blurRegion`);
        }

        // Floating Bar, Floating Dock, and always-solid Settings blurRegion contracts (#86).
        expect(
          Array.isArray(bar.frame.blurRegion),
          "floating bar publishes rounded blurRegion strips",
        ).toBe(true);
        expect(
          (bar.frame.blurRegion as readonly unknown[]).length,
          "floating bar blurRegion <= 256",
        ).toBeLessThanOrEqual(256);
        assertRoundedBlurStrips(
          dock.frame.blurRegion,
          treeNode(dock.tree, "dock-root-HDMI-A-1").boundsLogical!,
          22,
          "floating dock blurRegion",
        );
        expect(
          settings.frame.blurRegion,
          "Settings Window (Level 3) remains always-solid blurRegion='none'",
        ).toBe("none");
        expect(
          treeNode(settings.tree, "settings-blur-protocol").text,
          "AppearancePane truthfully shows blur protocol when none is advertised",
        ).toBe("None (solid fallback)");

        // Opaque Toplevel Edge Guard: Settings WindowSurface delegates outer corners/borders to the compositor.
        {
          const w = settings.image.width - 1;
          const h = settings.image.height - 1;
          expect(pixel(settings.image, 0, 0)[3], "settings-window top-left opaque").toBe(255);
          expect(pixel(settings.image, w, 0)[3], "settings-window top-right opaque").toBe(255);
          expect(pixel(settings.image, 0, h)[3], "settings-window bottom-left opaque").toBe(255);
          expect(pixel(settings.image, w, h)[3], "settings-window bottom-right opaque").toBe(255);
        }

        // Dock Vertical Alignment & Concentric R=22px Corner Arc:
        // launcher tile and every app tile share vertical center; pixel (8, 8) inside the 60px capsule
        // is opaque inside R=22px (distance 19.8px <= 22px) whereas a 999px semicircle (R=30px) would leave (8, 8) transparent.
        const centerY = (bounds: DeviceBounds) => bounds.y + bounds.height / 2;
        const dockCapsule = treeNode(dock.tree, "dock-root-HDMI-A-1").boundsLogical!;
        const dockCapsuleDev = treeNode(dock.tree, "dock-root-HDMI-A-1").boundsDevice!;
        const dockLauncher = treeNode(dock.tree, "dock-launcher").boundsLogical!;
        expect(
          Math.abs(centerY(dockLauncher) - centerY(dockCapsule)),
          "dock-launcher centered in capsule",
        ).toBeLessThanOrEqual(1);
        expect(
          pixel(dock.image, Math.round(dockCapsuleDev.x + 8), Math.round(dockCapsuleDev.y + 8))[3],
          "dock concentric R=22px corner filled at (8,8)",
        ).toBeGreaterThanOrEqual(200);
        for (const appId of ["org.example.editor", "org.example.browser"]) {
          const appBounds = treeNode(dock.tree, `dock-app-${appId}`).boundsLogical!;
          expect(
            Math.abs(centerY(appBounds) - centerY(dockLauncher)),
            `dock-app-${appId} aligned with launcher`,
          ).toBeLessThanOrEqual(1);
        }

        // Hover Hit-Target Stability: hovering a dock button must never move its own hit box.
        const dockAppBefore = treeNode(dock.tree, "dock-app-org.example.editor").boundsLogical!;
        const dockAppAfterHover = treeNode(
          dockHover.tree,
          "dock-app-org.example.editor",
        ).boundsLogical!;
        expect(
          Math.abs(dockAppAfterHover.x - dockAppBefore.x),
          "hovered dock hit-target x stable",
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(dockAppAfterHover.y - dockAppBefore.y),
          "hovered dock hit-target y stable",
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(dockAppAfterHover.width - dockAppBefore.width),
          "hovered dock hit-target width stable",
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(dockAppAfterHover.height - dockAppBefore.height),
          "hovered dock hit-target height stable",
        ).toBeLessThanOrEqual(0.5);

        // Launcher card width (652px), composite search bar framing, and centered Esc keycap.
        expect(Math.round(treeNode(launcher.tree, "launcher-card").boundsLogical!.width)).toBe(652);
        const launcherSearchBar = treeNode(launcher.tree, "launcher-search-bar").boundsLogical!;
        const launcherSearchField = treeNode(launcher.tree, "launcher-search").boundsLogical!;
        const launcherEscBadge = treeNode(launcher.tree, "launcher-esc-badge").boundsLogical!;
        const launcherEscText = treeNode(launcher.tree, "launcher-esc-text").boundsLogical!;
        expect(launcherSearchField.x).toBeGreaterThan(launcherSearchBar.x + 20);
        expect(
          Math.abs(centerY(launcherEscBadge) - centerY(launcherSearchBar)),
          "launcher Esc badge centered in search bar",
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(centerY(launcherEscText) - centerY(launcherEscBadge)),
          "launcher Esc text centered in badge",
        ).toBeLessThanOrEqual(1);

        // Overview card width (684px) and interactive workspaces + windows.
        expect(Math.round(treeNode(overview.tree, "overview-card").boundsLogical!.width)).toBe(684);
        expect(treeNode(overview.tree, "overview-ws-2").boundsLogical).toBeDefined();

        // M3 Expressive Slider pixel anatomy on wide Settings slider (Outer & popover gaps = 14px -> 22%):
        // active fill + 4px transparent gap + 4px vertical handle + 4px transparent gap + inactive track + 4x4px stop dot.
        {
          const gapSlider = settingsBar.tree.nodes.find(
            (node) => node.role === "slider" && node.name === "Outer & popover gaps",
          );
          expect(gapSlider?.boundsDevice, "settings-bar Outer & popover gaps slider").toBeDefined();
          const bounds = gapSlider!.boundsDevice!;
          const midY = Math.round(bounds.y + bounds.height / 2);
          const bgSample = pixel(
            settingsBar.image,
            Math.round(bounds.x + 20),
            Math.round(bounds.y + 1),
          );
          const filledSample = pixel(settingsBar.image, Math.round(bounds.x + 20), midY);
          const unfilledSample = pixel(
            settingsBar.image,
            Math.round(bounds.x + bounds.width - 24),
            midY,
          );
          expect(filledSample).not.toEqual(unfilledSample);
          expect(filledSample).not.toEqual(bgSample);

          // Scan the horizontal centerline across the slider for the active -> gap -> vertical handle -> gap -> inactive transition.
          const sameColor = (a: readonly number[], b: readonly number[]) =>
            Math.abs(a[0]! - b[0]!) <= 6 &&
            Math.abs(a[1]! - b[1]!) <= 6 &&
            Math.abs(a[2]! - b[2]!) <= 6;
          let leftGapStart = -1;
          let handleStart = -1;
          let handleEnd = -1;
          let rightGapEnd = -1;
          for (
            let x = Math.round(bounds.x + 20);
            x < Math.round(bounds.x + bounds.width - 20);
            x++
          ) {
            const px = pixel(settingsBar.image, x, midY);
            if (leftGapStart < 0 && sameColor(px, bgSample)) {
              leftGapStart = x;
            } else if (leftGapStart >= 0 && handleStart < 0 && sameColor(px, filledSample)) {
              handleStart = x;
            } else if (handleStart >= 0 && handleEnd < 0 && sameColor(px, bgSample)) {
              handleEnd = x;
            } else if (handleEnd >= 0 && rightGapEnd < 0 && sameColor(px, unfilledSample)) {
              rightGapEnd = x;
              break;
            }
          }
          expect(leftGapStart, "expressive slider left 4px gap detected").toBeGreaterThan(
            bounds.x + 20,
          );
          expect(
            handleStart - leftGapStart,
            "expressive slider left gap width ~4px",
          ).toBeGreaterThanOrEqual(3);
          expect(
            handleEnd - handleStart,
            "expressive slider vertical handle width ~4px",
          ).toBeGreaterThanOrEqual(3);
          expect(
            handleEnd - handleStart,
            "expressive slider vertical handle not wide circle",
          ).toBeLessThanOrEqual(6);
          expect(
            rightGapEnd - handleEnd,
            "expressive slider right gap width ~4px",
          ).toBeGreaterThanOrEqual(3);
          // Trailing 4x4px primary stop dot sits inset ~3px from the right edge of the track.
          const stopDotPixels = [3, 4, 5, 6].some((inset) =>
            sameColor(
              pixel(settingsBar.image, Math.round(bounds.x + bounds.width - inset), midY),
              filledSample,
            ),
          );
          expect(stopDotPixels, "expressive slider trailing 4px primary stop dot").toBe(true);
        }

        // M3Switch desktop geometry (44x24px) in Bar & layout settings, and 34px desktop M3Button height in Power Dialog.
        {
          const switchNodes = settingsBar.tree.nodes.filter(
            (node) =>
              node.role === "switch" &&
              node.boundsLogical &&
              Math.round(node.boundsLogical.width) === 44 &&
              Math.round(node.boundsLogical.height) === 24,
          );
          expect(switchNodes.length, "settings-bar 44x24px M3Switch controls").toBe(6);
          const cancelBounds = treeNode(power.tree, "power-dialog-cancel").boundsLogical!;
          const confirmBounds = treeNode(power.tree, "power-dialog-confirm").boundsLogical!;
          expect(Math.round(cancelBounds.height), "power-dialog Cancel M3Button height").toBe(34);
          expect(Math.round(confirmBounds.height), "power-dialog Confirm M3Button height").toBe(34);
        }
        expect(launcherSearchField.y).toBeGreaterThanOrEqual(launcherSearchBar.y);
        expect(launcherSearchField.y + launcherSearchField.height).toBeLessThanOrEqual(
          launcherSearchBar.y + launcherSearchBar.height,
        );

        // Top bar anti-collision at 1280px with long window title and long media label.
        const activeWin = treeNode(bar.tree, "bar-active-window").boundsLogical!;
        const clock = treeNode(bar.tree, "bar-clock").boundsLogical!;
        const mediaBar = treeNode(bar.tree, "bar-media").boundsLogical!;
        expect(activeWin.x + activeWin.width).toBeLessThanOrEqual(clock.x);
        expect(clock.x + clock.width).toBeLessThanOrEqual(mediaBar.x);

        // Precision sliders in Quick Settings share identical horizontal track bounds (Vertical Lane Alignment).
        const sliders = qs.tree.nodes.filter(
          (node) => node.role === "slider" && node.boundsLogical,
        );
        expect(sliders.length).toBeGreaterThanOrEqual(2);
        const firstSlider = sliders[0]!.boundsLogical!;
        for (const slider of sliders.slice(1)) {
          expect(slider.boundsLogical!.x).toBe(firstSlider.x);
          expect(slider.boundsLogical!.width).toBe(firstSlider.width);
        }

        // Settled surface width tiers and Zero-Scroll auto-height match DESIGN.md (visual windowGeometry excluding shadow bleed).
        expect(
          Math.round(treeNode(qs.tree, "panel-root-quick-settings").boundsLogical!.width),
        ).toBe(396);
        expect(qs.frame.windowGeometry!.height).toBeLessThanOrEqual(760);
        expect(
          Math.round(treeNode(qsBattery.tree, "panel-root-quick-settings").boundsLogical!.width),
        ).toBe(396);
        expect(treeNode(qsBattery.tree, "qs-page-battery").boundsLogical).toBeDefined();
        expect(qsBattery.frame.windowGeometry!.height).toBeLessThanOrEqual(760);
        expect(Math.round(treeNode(cal.tree, "panel-root-calendar").boundsLogical!.width)).toBe(
          396,
        );
        expect(cal.frame.windowGeometry!.height).toBeLessThanOrEqual(760);
        expect(Math.round(treeNode(media.tree, "panel-root-media").boundsLogical!.width)).toBe(396);
        expect(media.frame.windowGeometry!.height).toBeLessThanOrEqual(420);
        expect(Math.round(treeNode(power.tree, "power-dialog-card").boundsLogical!.width)).toBe(
          360,
        );

        // Settings WindowSurface (820x600 flush toplevel -> 216px left sidebar + 604px content pane).
        for (const [label, cap] of [
          ["appearance", settings],
          ["bar", settingsBar],
          ["idle", settingsIdle],
          ["power", settingsPower],
        ] as const) {
          expect([cap.image.width, cap.image.height], label).toEqual([820, 600]);
        }
        expect(Math.round(treeNode(settings.tree, "settings-sidebar").boundsLogical!.width)).toBe(
          216,
        );
        expect(
          Math.round(treeNode(settings.tree, "settings-content-pane").boundsLogical!.width),
        ).toBe(604);
        expect(treeNode(settingsBar.tree, "settings-bar-pane").boundsLogical).toBeDefined();
        expect(treeNode(settingsIdle.tree, "settings-idle-pane").boundsLogical).toBeDefined();
        expect(treeNode(settingsPower.tree, "settings-power-pane").boundsLogical).toBeDefined();

        // Zero-Scroll Popover & Bar Settings Rule verified via upstream zgui-js scrollMetrics (commit 33c0fab+).
        for (const [label, capture, testId] of [
          ["quick-settings", qs, "qs-main"],
          ["calendar", cal, "panel-calendar"],
          ["calendar-list", cal, "cal-notif-scroll"],
          ["bar-settings-content", settingsBar, "settings-content-pane"],
        ] as const) {
          const node = treeNode(capture.tree, testId);
          if (node.scrollMetrics) {
            expect(node.scrollMetrics.overflowY, `${label} overflowY`).toBe(false);
          }
        }
        const settingsBarPane = treeNode(settingsBar.tree, "settings-bar-pane").boundsLogical!;
        expect(
          settingsBarPane.y + settingsBarPane.height,
          "settings-bar-pane fits 600px window height",
        ).toBeLessThanOrEqual(600);
        const primaryBadge = settingsBar.tree.nodes.find(
          (node) => node.text === "Primary · Bar visible",
        );
        expect(primaryBadge?.boundsLogical, "settings-bar bottom monitor badge").toBeDefined();
        expect(
          primaryBadge!.boundsLogical!.y + primaryBadge!.boundsLogical!.height,
        ).toBeLessThanOrEqual(600);

        // Media Player Single Hero CTA Guard: active source chip uses calm primary-container (not solid primary),
        // leaving the Play/Pause pill as the sole solid primary fill.
        {
          const chip = treeNode(media.tree, "media-player-spotify").boundsDevice!;
          const playBtn = treeNode(media.tree, "media-play-pause").boundsDevice!;
          const chipEdge = pixel(
            media.image,
            Math.round(chip.x + 5),
            Math.round(chip.y + chip.height / 2),
          );
          const playEdge = pixel(
            media.image,
            Math.round(playBtn.x + 12),
            Math.round(playBtn.y + playBtn.height / 2),
          );
          expect(playEdge, "media play/pause uses solid primary fill").toEqual([
            0x7c, 0xd4, 0xff, 255,
          ]);
          expect(
            chipEdge,
            "media active source chip must not compete with solid primary play/pause",
          ).not.toEqual(playEdge);
        }

        // Control Center Avatar Fallback Visibility Guard: when avatar is null, fallback person glyph paints above rosette vector.
        {
          const fallback = treeNode(qs.tree, "qs-avatar-fallback").boundsDevice!;
          const bgSample = pixel(qs.image, Math.round(fallback.x - 4), Math.round(fallback.y - 4));
          let nonBgPixels = 0;
          for (
            let y = Math.round(fallback.y);
            y < Math.round(fallback.y + fallback.height);
            y += 2
          ) {
            for (
              let x = Math.round(fallback.x);
              x < Math.round(fallback.x + fallback.width);
              x += 2
            ) {
              const px = pixel(qs.image, x, y);
              if (px[0] !== bgSample[0] || px[1] !== bgSample[1] || px[2] !== bgSample[2])
                nonBgPixels++;
            }
          }
          expect(
            nonBgPixels,
            "qs avatar fallback person icon must be visibly painted above rosette backdrop",
          ).toBeGreaterThan(6);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Docked Top Bar (38px), Polkit 23 Auth Prompt (360px), and Reduced Motion surface checks",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-docked-");
      const interactiveRoles = new Set([
        "button",
        "switch",
        "slider",
        "menuItem",
        "menuItemCheckBox",
        "menuItemRadio",
        "tab",
      ]);
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-docked",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-docked",
        });

        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-reduced-settle", 120);
        timeline.step({
          id: "capture-media-reduced",
          op: "capture",
          surface: "panel-media",
          captureId: "media-reduced",
        });
        timeline.advance("media-reduced-hold", 180);
        timeline.step({
          id: "capture-media-reduced-t180",
          op: "capture",
          surface: "panel-media",
          captureId: "media-reduced-t180",
        });

        const polkitAtMs = timeline.after(15);
        timeline.advance("polkit-prompt", 30);
        timeline.advance("polkit-settle", 120);
        timeline.step({
          id: "capture-polkit",
          op: "capture",
          surface: "polkit-dialog",
          captureId: "polkit-23",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-docked-polkit-reduced",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Docked Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "design",
                      id_str: "1",
                      coordinates: [1],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "main",
                      id_str: "2",
                      coordinates: [2],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "docked",
                    gaps: 0,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "reduced",
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  active: [],
                  history: [
                    {
                      id: 1,
                      app_name: "System",
                      summary: "Update ready",
                      body: "Concentric badge cap check",
                      app_icon: "",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                  ],
                },
                "desktop.ime": {
                  available: true,
                  mode: "indicator_only",
                  active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                  group_ims: [{ unique_name: "keyboard-us", label: "English", short_label: "EN" }],
                  properties: [],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 90_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Reduced Motion Track",
                        artists: ["z-shell"],
                        album: "Calm",
                        length_us: 180_000_000,
                      },
                    },
                  ],
                },
              },
              topicUpdates: [
                {
                  atMs: polkitAtMs,
                  topic: "session.polkit",
                  revision: 2,
                  data: {
                    enabled: true,
                    registered: true,
                    locked_suppressed: false,
                    last_error: null,
                    active: {
                      request_id: 7,
                      action_id: "org.freedesktop.systemd1.manage-units",
                      message: "Authentication is required to restart system services.",
                      icon_name: "system-lock-screen",
                      prompt: "Password",
                      echo_on: false,
                      selected_uid: 1000,
                      identities: [{ uid: 1000, username: "hewel" }],
                      details: { unit: "NetworkManager.service" },
                      info_message: null,
                      error_message: null,
                      authenticating: false,
                    },
                  },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-docked-polkit-reduced",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 4, 0);
        const barDocked = readCapture(out, "bar-dp-1", "bar-docked");
        const mediaReduced = readCapture(out, "panel-media", "media-reduced");
        const mediaReducedT180 = readCapture(out, "panel-media", "media-reduced-t180");
        const polkit = readCapture(out, "polkit-dialog", "polkit-23");

        // Docked top bar is flush 38px without floating shadow bleed and always solid (blurRegion="none").
        expect([barDocked.image.width, barDocked.image.height]).toEqual([1440, 38]);
        expect(
          barDocked.frame.blurRegion,
          "Docked Top Bar (Level 1C) stays solid blurRegion='none'",
        ).toBe("none");
        expect(
          treeNode(barDocked.tree, "ws-2").text,
          "default workspace_numbers=true shows index",
        ).toBe("2");
        {
          const dockedWsBounds = treeNode(barDocked.tree, "bar-workspaces").boundsDevice!;
          expect(
            pixel(
              barDocked.image,
              Math.round(dockedWsBounds.x + 1),
              Math.round(dockedWsBounds.y + 4),
            ),
            "Docked bar-workspaces well differs from bar surface",
          ).not.toEqual(pixel(barDocked.image, 4, 4));
        }

        // Reduced motion Media panel settles immediately at 396px width with transparent rounded corners
        // and renders a flat horizontal progress track (no vertical sine wave deflection above/below centerline).
        expect(
          Math.round(treeNode(mediaReduced.tree, "panel-root-media").boundsLogical!.width),
        ).toBe(396);
        expect(pixel(mediaReduced.image, 0, 0)).toEqual([0, 0, 0, 0]);
        {
          const track = treeNode(mediaReduced.tree, "media-progress").boundsDevice!;
          const centerY = Math.round(track.y + track.height / 2);
          const bgSample = pixel(
            mediaReduced.image,
            Math.round(track.x + 8),
            Math.round(track.y + 2),
          );
          // Across the played half (15%..40% of track), y-5 and y+5 must match background (flat line, zero wave).
          for (const frac of [0.18, 0.24, 0.3, 0.36]) {
            const sx = Math.round(track.x + track.width * frac);
            expect(
              pixel(mediaReduced.image, sx, centerY - 6),
              `reduced media flat above at ${frac}`,
            ).toEqual(bgSample);
            expect(
              pixel(mediaReduced.image, sx, centerY + 6),
              `reduced media flat below at ${frac}`,
            ).toEqual(bgSample);
          }
          expect(
            treeNode(mediaReduced.tree, "media-cover-fallback").boundsDevice,
            "static musicNote cover fallback rendered",
          ).toBeDefined();
          expect(
            diffRegionPixels(
              mediaReduced.image,
              mediaReducedT180.image,
              treeNode(mediaReduced.tree, "media-player-eq-spotify").boundsDevice!,
            ),
            "reduced media player pill eq remains static over 180ms",
          ).toBe(0);
          expect(
            diffRegionPixels(
              mediaReduced.image,
              mediaReducedT180.image,
              treeNode(mediaReduced.tree, "media-cover-fallback").boundsDevice!,
            ),
            "reduced media cover fallback remains static over 180ms",
          ).toBe(0);
        }

        // Polkit 23 card width (360px), 34px M3Button actions, and >= 24px interactive hit targets.
        expect(Math.round(treeNode(polkit.tree, "polkit-card").boundsLogical!.width)).toBe(360);
        expect(Math.round(treeNode(polkit.tree, "polkit-cancel").boundsLogical!.height)).toBe(34);
        expect(Math.round(treeNode(polkit.tree, "polkit-submit").boundsLogical!.height)).toBe(34);
        expect(treeNode(polkit.tree, "polkit-input").boundsLogical).toBeDefined();
        expect(treeNode(polkit.tree, "polkit-action-id").text).toBe(
          "org.freedesktop.systemd1.manage-units",
        );

        for (const [label, tree] of [
          ["bar-docked", barDocked.tree],
          ["media-reduced", mediaReduced.tree],
          ["polkit-23", polkit.tree],
        ] as const) {
          const controls = tree.nodes.filter(
            (node) => node.role && interactiveRoles.has(node.role) && node.boundsLogical,
          );
          expect(controls.length, label).toBeGreaterThan(0);
          for (const node of controls) {
            const bounds = node.boundsLogical!;
            expect(
              bounds.width,
              `${label} ${node.testId ?? node.role} width`,
            ).toBeGreaterThanOrEqual(24);
            expect(
              bounds.height,
              `${label} ${node.testId ?? node.role} height`,
            ).toBeGreaterThanOrEqual(24);
          }
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Vertical Left Bar (09B) geometry and bottom-left Control Center anchoring",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-vertical-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 250);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-left-bar",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-left",
        });
        timeline.step({
          id: "open-left-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("left-qs-settle", 450);
        timeline.step({
          id: "capture-left-qs",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-left",
        });
        const dockedAtMs = timeline.after(10);
        timeline.advance("docked-apply", 80);
        timeline.step({
          id: "open-left-cal",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("left-cal-settle", 450);
        timeline.step({
          id: "capture-left-bar-docked-active",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-left-docked-active",
        });
        timeline.step({
          id: "open-left-tray-menu",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "tray-item-razer" },
          button: "secondary",
        });
        timeline.advance("tray-menu-settle", 450);
        timeline.step({
          id: "capture-tray-menu",
          op: "capture",
          surface: "tray-menu",
          captureId: "tray-menu-long",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-vertical-left-bar",
              initialTopics: {
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [1, 2, 3, 4].map((n) => ({
                    workspace_id: n,
                    group_id: 1,
                    name: String(n),
                    id_str: null,
                    coordinates: [0, n - 1],
                    active: n === 1,
                    urgent: false,
                    hidden: false,
                    capabilities: ["activate"],
                  })),
                },
                "desktop.tray": {
                  available: true,
                  items: [
                    {
                      id: "razer",
                      title: "Polychromatic",
                      status: "Active",
                      category: "Hardware",
                      item_is_menu: false,
                      icon: null,
                      menu: {
                        revision: 1,
                        root: {
                          id: 0,
                          label: null,
                          visible: true,
                          enabled: true,
                          separator: false,
                          toggle_type: null,
                          toggle_state: null,
                          children: [
                            {
                              id: 1,
                              label: "Razer Viper V3 Pro (Wireless)",
                              visible: true,
                              enabled: true,
                              separator: false,
                              toggle_type: null,
                              toggle_state: null,
                              children: [
                                {
                                  id: 2,
                                  label: "Poll Rate",
                                  visible: true,
                                  enabled: true,
                                  separator: false,
                                  toggle_type: null,
                                  toggle_state: null,
                                  children: [
                                    {
                                      id: 3,
                                      label: "125 Hz (8 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 0,
                                      children: [],
                                    },
                                    {
                                      id: 4,
                                      label: "500 Hz (2 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 0,
                                      children: [],
                                    },
                                    {
                                      id: 5,
                                      label: "1000 Hz (1 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 1,
                                      children: [],
                                    },
                                    {
                                      id: 6,
                                      label: "2000 Hz (0.5 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 0,
                                      children: [],
                                    },
                                    {
                                      id: 7,
                                      label: "4000 Hz (0.25 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 0,
                                      children: [],
                                    },
                                    {
                                      id: 8,
                                      label: "8000 Hz (0.125 msec latency)",
                                      visible: true,
                                      enabled: true,
                                      separator: false,
                                      toggle_type: "radio",
                                      toggle_state: 0,
                                      children: [],
                                    },
                                  ],
                                },
                                {
                                  id: 9,
                                  label: "Sleep mode after",
                                  visible: true,
                                  enabled: true,
                                  separator: false,
                                  toggle_type: null,
                                  toggle_state: null,
                                  children: [],
                                },
                                {
                                  id: 10,
                                  label: "Battery saver threshold",
                                  visible: true,
                                  enabled: true,
                                  separator: false,
                                  toggle_type: null,
                                  toggle_state: null,
                                  children: [],
                                },
                              ],
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  active: [],
                  history: [
                    {
                      id: 1,
                      app_name: "System",
                      summary: "One",
                      body: "Msg 1",
                      app_icon: "",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                    {
                      id: 2,
                      app_name: "System",
                      summary: "Two",
                      body: "Msg 2",
                      app_icon: "",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                  ],
                },
                "desktop.ime": {
                  available: true,
                  mode: "indicator_only",
                  active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                  group_ims: [{ unique_name: "keyboard-us", label: "English", short_label: "EN" }],
                  properties: [],
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "left",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: true,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                    backdrop_blur: true,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
              },
              topicUpdates: [
                {
                  atMs: dockedAtMs,
                  topic: "settings",
                  revision: 2,
                  data: {
                    general: { offline_mode: false, log_level: "info" },
                    bar: {
                      position: "left",
                      style: "docked",
                      gaps: 0,
                      edge_overrides: { top: null, right: null, bottom: null, left: null },
                      launcher_enabled: true,
                      dock_enabled: false,
                      clock_24h: true,
                      clock_seconds: false,
                      workspace_numbers: false,
                    },
                    theme: {
                      mode: "dark",
                      variant: "tonal",
                      seed_color: null,
                      motion_scheme: "standard",
                      backend: "builtin",
                      gtk_linking: false,
                      backdrop_blur: true,
                    },
                    ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                    polkit: { enabled: true },
                    wallpaper: {
                      directories: [],
                      fit: "cover",
                      sync_theme: true,
                      slideshow_seconds: 300,
                    },
                    pre_action_fade_seconds: 0,
                    configured_plugins: [],
                  },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-vertical-left-bar",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 4, 0);
        const barLeft = readCapture(out, "bar-dp-1", "bar-left");
        const qsLeft = readCapture(out, "panel-quick-settings", "qs-left");
        const barLeftDockedActive = readCapture(out, "bar-dp-1", "bar-left-docked-active");
        const trayMenuLong = readCapture(out, "tray-menu", "tray-menu-long");

        // Long nested tray menu auto-sizes width (beyond old 220px cap) and height (beyond old 340px cap)
        // with geometryInsets outer shadow bleed, all 4 corners transparent, and bottom row inside visual windowGeometry.
        const trayGeom = trayMenuLong.frame.windowGeometry!;
        expect(trayGeom, "tray-menu records windowGeometry").toBeDefined();
        expect(trayGeom.width, "tray-menu widens for long nested labels").toBeGreaterThanOrEqual(
          270,
        );
        expect(trayGeom.width, "tray-menu bounded within compact 360px tier").toBeLessThanOrEqual(
          360,
        );
        expect(trayGeom.height, "tray-menu expands past old 340px clip").toBeGreaterThan(360);
        {
          const w = trayMenuLong.image.width - 1;
          const h = trayMenuLong.image.height - 1;
          expect(pixel(trayMenuLong.image, 0, 0), "tray-menu top-left transparent").toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(trayMenuLong.image, w, 0), "tray-menu top-right transparent").toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(trayMenuLong.image, 0, h), "tray-menu bottom-left transparent").toEqual([
            0, 0, 0, 0,
          ]);
          expect(pixel(trayMenuLong.image, w, h), "tray-menu bottom-right transparent").toEqual([
            0, 0, 0, 0,
          ]);
          expect(
            maxRowAlpha(trayMenuLong.image, 0),
            "tray-menu top shadow edge <= 8",
          ).toBeLessThanOrEqual(8);
          expect(
            maxRowAlpha(trayMenuLong.image, h),
            "tray-menu bottom shadow edge <= 8",
          ).toBeLessThanOrEqual(8);
          expect(
            maxColAlpha(trayMenuLong.image, 0),
            "tray-menu left shadow edge <= 8",
          ).toBeLessThanOrEqual(8);
          expect(
            maxColAlpha(trayMenuLong.image, w),
            "tray-menu right shadow edge <= 8",
          ).toBeLessThanOrEqual(8);
          const lastItem = treeNode(trayMenuLong.tree, "tray-menu-item-10").boundsLogical!;
          expect(
            lastItem.y + lastItem.height,
            "last tray menu item fully inside visual card",
          ).toBeLessThanOrEqual(trayGeom.y + trayGeom.height - 6);
          assertRoundedBlurStrips(
            trayMenuLong.frame.blurRegion,
            trayGeom,
            16,
            "tray-menu blurRegion",
          );
        }

        // Floating left bar is 76px wide (40px pill + shadow bleed) with transparent corner and rounded blurRegion.
        expect([barLeft.image.width, barLeft.image.height]).toEqual([76, 896]);
        expect(pixel(barLeft.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expect(
          Array.isArray(barLeft.frame.blurRegion),
          "floating vertical bar publishes rounded blurRegion strips",
        ).toBe(true);
        expect(
          (barLeft.frame.blurRegion as readonly unknown[]).length,
          "vertical bar blurRegion <= 256",
        ).toBeLessThanOrEqual(256);
        expect(
          barLeftDockedActive.frame.blurRegion,
          "docked vertical bar stays solid blurRegion='none'",
        ).toBe("none");
        // Control Center opens cleanly at 396px width anchored from the bottom-left status island.
        expect(
          Math.round(treeNode(qsLeft.tree, "panel-root-quick-settings").boundsLogical!.width),
        ).toBe(396);
        expect(pixel(qsLeft.image, 0, 0)).toEqual([0, 0, 0, 0]);

        // Nested Pill Inner Containment Guard (Vertical Floating & Vertical Docked Active):
        // Nested notification badge and IME pills must stay strictly inset >=2.5px from all 4 edges
        // of their parent capsule (never overlapping or clipping the active highlight border).
        for (const [label, cap] of [
          ["bar-left", barLeft],
          ["bar-left-docked-active", barLeftDockedActive],
        ] as const) {
          const clock = treeNode(cap.tree, "bar-clock").boundsLogical!;
          const badge = treeNode(cap.tree, "bar-notifications-badge").boundsLogical!;
          expect(badge.x - clock.x, `${label} badge left clearance`).toBeGreaterThanOrEqual(2.5);
          expect(
            clock.x + clock.width - (badge.x + badge.width),
            `${label} badge right clearance`,
          ).toBeGreaterThanOrEqual(2.5);
          expect(badge.y - clock.y, `${label} badge top clearance`).toBeGreaterThanOrEqual(2.5);
          expect(
            clock.y + clock.height - (badge.y + badge.height),
            `${label} badge bottom clearance`,
          ).toBeGreaterThanOrEqual(2.5);

          const sys = treeNode(cap.tree, "bar-system").boundsLogical!;
          const ime = treeNode(cap.tree, "bar-ime").boundsLogical!;
          expect(ime.x - sys.x, `${label} ime left clearance`).toBeGreaterThanOrEqual(2.5);
          expect(
            sys.x + sys.width - (ime.x + ime.width),
            `${label} ime right clearance`,
          ).toBeGreaterThanOrEqual(2.5);
        }

        // Active Docked Clock Pill tonal separation: inner badge fill differs from active clock fill.
        {
          const clockDev = treeNode(barLeftDockedActive.tree, "bar-clock").boundsDevice!;
          const badgeDev = treeNode(
            barLeftDockedActive.tree,
            "bar-notifications-badge",
          ).boundsDevice!;
          const clockFill = pixel(
            barLeftDockedActive.image,
            Math.round(clockDev.x + 4),
            Math.round(clockDev.y + 4),
          );
          const badgeFill = pixel(
            barLeftDockedActive.image,
            Math.round(badgeDev.x + 2),
            Math.round(badgeDev.y + badgeDev.height / 2),
          );
          expect(
            badgeFill,
            "active docked clock badge tonally separated from parent primary-container",
          ).not.toEqual(clockFill);
        }

        // Square active workspace capsule & child-control containment across vertical Floating and Docked bars.
        for (const [label, cap] of [
          ["bar-left", barLeft],
          ["bar-left-docked-active", barLeftDockedActive],
        ] as const) {
          const ws1 = treeNode(cap.tree, "ws-1").boundsLogical!;
          expect(Math.round(ws1.width), `${label} active workspace square width == height`).toBe(
            Math.round(ws1.height),
          );
          const wsTrack = treeNode(cap.tree, "bar-workspaces").boundsLogical!;
          const ov = treeNode(cap.tree, "bar-overview").boundsLogical!;
          expect(ov.x, `${label} bar-overview left contained`).toBeGreaterThanOrEqual(wsTrack.x);
          expect(ov.x + ov.width, `${label} bar-overview right contained`).toBeLessThanOrEqual(
            wsTrack.x + wsTrack.width,
          );
        }

        // Textless active workspace renders a centered surface cutout dot matching inactive dot size (6px/8px).
        {
          const cutout1 = treeNode(barLeftDockedActive.tree, "ws-cutout-1").boundsLogical!;
          const dot2 = treeNode(barLeftDockedActive.tree, "ws-dot-2").boundsLogical!;
          expect(Math.round(cutout1.width)).toBe(6);
          expect(Math.round(cutout1.height)).toBe(6);
          expect(Math.round(dot2.width)).toBe(6);
          expect(Math.round(dot2.height)).toBe(6);
          const ws1Dev = treeNode(barLeftDockedActive.tree, "ws-1").boundsDevice!;
          expect(
            pixel(
              barLeftDockedActive.image,
              Math.round(ws1Dev.x + ws1Dev.width / 2),
              Math.round(ws1Dev.y + ws1Dev.height / 2),
            ),
            "textless active workspace center renders hollow cutout",
          ).toEqual([0x27, 0x2a, 0x2f, 255]);
          expect(
            pixel(
              barLeftDockedActive.image,
              Math.round(ws1Dev.x + 3),
              Math.round(ws1Dev.y + ws1Dev.height / 2),
            ),
            "textless active workspace outer ring renders primary fill",
          ).toEqual([0x7c, 0xd4, 0xff, 255]);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Light Mode Showcase (dark: false): light HCT palette, soft elevation shadows, light scrim, and geometry parity",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-light-");
      const interactiveRoles = new Set([
        "button",
        "switch",
        "slider",
        "menuItem",
        "menuItemCheckBox",
        "menuItemRadio",
        "tab",
      ]);
      const lightScheme = {
        surface: "#F9F9FF",
        surface_dim: "#D9DAE0",
        surface_bright: "#F9F9FF",
        surface_container_lowest: "#FFFFFF",
        surface_container_low: "#F3F3FA",
        surface_container: "#EDEDF4",
        surface_container_high: "#E7E8EE",
        surface_container_highest: "#E1E2E9",
        on_surface: "#191C20",
        on_surface_variant: "#43474E",
        inverse_surface: "#2E3036",
        inverse_on_surface: "#F0F0F7",
        outline: "#74777F",
        outline_variant: "#C3C6CF",
        scrim: "#000000",
        primary: "#3C6090",
        on_primary: "#FFFFFF",
        primary_container: "#D4E3FF",
        on_primary_container: "#224876",
        secondary: "#545F71",
        on_secondary: "#FFFFFF",
        secondary_container: "#D8E3F8",
        on_secondary_container: "#3D4758",
        tertiary: "#6D5677",
        on_tertiary: "#FFFFFF",
        tertiary_container: "#F6D9FF",
        on_tertiary_container: "#543F5E",
        error: "#BA1A1A",
        on_error: "#FFFFFF",
        error_container: "#FFDAD6",
        on_error_container: "#93000A",
      } as const;
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "HDMI-A-1",
          name: "HDMI-A-1",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 250);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-light",
          op: "capture",
          surface: "bar-hdmi-a-1",
          captureId: "bar-light",
        });
        timeline.step({
          id: "capture-dock-light",
          op: "capture",
          surface: "dock-hdmi-a-1",
          captureId: "dock-light",
        });

        timeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-settle", 450);
        timeline.step({
          id: "capture-qs-light",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-light",
        });

        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-settle", 250);
        timeline.step({
          id: "capture-media-light",
          op: "capture",
          surface: "panel-media",
          captureId: "media-light",
        });

        const wallpaperListAtMs = timeline.after(20);
        timeline.step({
          id: "open-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        timeline.advance("settings-settle", 250);
        timeline.step({
          id: "capture-settings-light",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-light",
        });

        timeline.step({
          id: "open-power",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["power", "poweroff"],
            reply: { text: '{"pendingPowerAction":"poweroff"}' },
          },
        });
        timeline.advance("power-settle", 450);
        timeline.step({
          id: "capture-power-light",
          op: "capture",
          surface: "power-dialog",
          captureId: "power-light",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-light-mode-showcase",
              initialTopics: {
                theme: {
                  mode: "light",
                  variant: "tonal",
                  dark: false,
                  seed: "#1976D2",
                  scheme: lightScheme,
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: true,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "light",
                    variant: "tonal",
                    seed_color: "#1976D2",
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "HDMI-A-1",
                      description: "Light Showcase Display",
                      make: "Test",
                      model: "1280x720",
                      x: 0,
                      y: 0,
                      width: 1280,
                      height: 720,
                      mode_width: 1280,
                      mode_height: 720,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "design",
                      id_str: "1",
                      coordinates: [1],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "main",
                      id_str: "2",
                      coordinates: [2],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 3,
                      group_id: 1,
                      name: "chat",
                      id_str: "3",
                      coordinates: [3],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "wayland.windows": {
                  capability: "connected",
                  windows: [
                    {
                      window_id: 10,
                      app_id: "org.example.editor",
                      title: "z-shell — Light Mode Showcase",
                      activated: true,
                      minimized: false,
                      maximized: false,
                      fullscreen: false,
                      output_instance_ids: [1],
                    },
                    {
                      window_id: 11,
                      app_id: "org.example.browser",
                      title: "Paper — M3 Light Components",
                      activated: false,
                      minimized: false,
                      maximized: false,
                      fullscreen: false,
                      output_instance_ids: [1],
                    },
                  ],
                },
                "desktop.apps": {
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
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  active: [],
                  history: [
                    {
                      id: 1,
                      app_name: "System",
                      summary: "Update ready",
                      body: "Concentric badge cap check",
                      app_icon: "",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                  ],
                },
                "desktop.ime": {
                  available: true,
                  mode: "indicator_only",
                  active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                  group_ims: [{ unique_name: "keyboard-us", label: "English", short_label: "EN" }],
                  properties: [],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 60_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Daylight Study",
                        artists: ["z-shell"],
                        album: "Light Mode Showcase",
                        length_us: 240_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  availability: "ready",
                  default_sink: "alsa_output.0",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "alsa_output.0",
                      description: "Speakers",
                      volume: 0.65,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                  source_outputs: [],
                },
                "system.power": {
                  available: true,
                  on_ac: false,
                  battery: {
                    percentage: 82,
                    state: "discharging",
                    time_to_empty_seconds: 19320,
                    time_to_full_seconds: null,
                    energy_rate_watts: 11.4,
                    capacity_percent: 96,
                    charge_cycles: 142,
                  },
                  profiles: {
                    available: true,
                    active_profile: "balanced",
                    profiles: ["performance", "balanced", "power-saver"],
                  },
                },
                "system.brightness": {
                  available: true,
                  devices: [
                    {
                      id: "intel_backlight",
                      name: "intel_backlight",
                      current: 76,
                      max: 100,
                      percentage: 76,
                    },
                  ],
                },
              },
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
                {
                  id: 27,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: wallpaperListAtMs,
                  result: { total: 0, items: [] },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-light-mode-showcase",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 6, 0);
        const barLight = readCapture(out, "bar-hdmi-a-1", "bar-light");
        const dockLight = readCapture(out, "dock-hdmi-a-1", "dock-light");
        const qsLight = readCapture(out, "panel-quick-settings", "qs-light");
        const mediaLight = readCapture(out, "panel-media", "media-light");
        const settingsLight = readCapture(out, "settings-window", "settings-light");
        const powerLight = readCapture(out, "power-dialog", "power-light");

        // Light Mode surface pixels must be genuinely high-luminance (matching #EDEDF4 / #F9F9FF).
        const qsLightCard = treeNode(qsLight.tree, "panel-root-quick-settings").boundsDevice!;
        const qsBg = pixel(
          qsLight.image,
          Math.round(qsLightCard.x + 12),
          Math.round(qsLightCard.y + 12),
        );
        expect(
          qsBg[0]! + qsBg[1]! + qsBg[2]!,
          "qs-light surface-container bright RGB",
        ).toBeGreaterThan(680);
        const settingsCorner = pixel(settingsLight.image, 0, 0);
        expect(settingsCorner[3], "settings-light opaque toplevel").toBe(255);
        expect(
          settingsCorner[0]! + settingsCorner[1]! + settingsCorner[2]!,
          "settings-light sidebar bright RGB",
        ).toBeGreaterThan(700);

        // Light Mode scrim stays airy (<= 28% alpha, ~71/255) rather than heavy dark 55% (~140/255).
        const lightScrim = pixel(powerLight.image, 4, 4);
        expect(lightScrim[3], "power-light airy scrim alpha <= 76").toBeLessThanOrEqual(76);
        expect(lightScrim[3], "power-light scrim visible > 40").toBeGreaterThan(40);

        // Soft light shadows still bleed cleanly to zero at LayerSurface edges; popovers keep transparent corners.
        expect(
          maxRowAlpha(barLight.image, 0),
          "bar-light top edge shadow clipping",
        ).toBeLessThanOrEqual(8);
        expect(
          maxRowAlpha(dockLight.image, 0),
          "dock-light top edge shadow clipping",
        ).toBeLessThanOrEqual(8);
        expect(pixel(qsLight.image, 0, 0), "qs-light corner transparent").toEqual([0, 0, 0, 0]);
        expect(pixel(mediaLight.image, 0, 0), "media-light corner transparent").toEqual([
          0, 0, 0, 0,
        ]);

        // Concentric Dock (R=22px) in Light Mode + Asymmetric Optical Cap Padding on Floating Bar capsules:
        // Clock right cap holds 24px (R=12px) notification badge -> p_right == p_vertical == 4px while left text keeps >=10px.
        // System left cap holds 24px (R=12px) IME pill -> p_left == p_vertical == 4px.
        {
          const dockLightCapsule = treeNode(dockLight.tree, "dock-root-HDMI-A-1").boundsDevice!;
          expect(
            pixel(
              dockLight.image,
              Math.round(dockLightCapsule.x + 8),
              Math.round(dockLightCapsule.y + 8),
            )[3],
            "dock-light concentric R=22px corner filled at (8,8)",
          ).toBeGreaterThanOrEqual(200);

          const clockBounds = treeNode(barLight.tree, "bar-clock").boundsLogical!;
          const clockText = treeNode(barLight.tree, "bar-clock-text").boundsLogical!;
          const badgeBounds = treeNode(barLight.tree, "bar-notifications-badge").boundsLogical!;
          const badgeVerticalInset = badgeBounds.y - clockBounds.y;
          const badgeRightInset =
            clockBounds.x + clockBounds.width - (badgeBounds.x + badgeBounds.width);
          const clockLeftInset = clockText.x - clockBounds.x;
          expect(
            Math.abs(badgeRightInset - badgeVerticalInset),
            "bar-clock asymmetric right cap inset == vertical inset",
          ).toBeLessThanOrEqual(1.5);
          expect(clockLeftInset, "bar-clock text left padding >= 10px").toBeGreaterThanOrEqual(10);

          const systemBounds = treeNode(barLight.tree, "bar-system").boundsLogical!;
          const imeBounds = treeNode(barLight.tree, "bar-ime").boundsLogical!;
          const imeVerticalInset = imeBounds.y - systemBounds.y;
          const imeLeftInset = imeBounds.x - systemBounds.x;
          expect(
            Math.abs(imeLeftInset - imeVerticalInset),
            "bar-system asymmetric left IME cap inset == vertical inset",
          ).toBeLessThanOrEqual(1.5);
        }

        for (const [label, tree] of [
          ["bar-light", barLight.tree],
          ["dock-light", dockLight.tree],
          ["qs-light", qsLight.tree],
          ["media-light", mediaLight.tree],
          ["settings-light", settingsLight.tree],
          ["power-light", powerLight.tree],
        ] as const) {
          const controls = tree.nodes.filter(
            (node) => node.role && interactiveRoles.has(node.role) && node.boundsLogical,
          );
          expect(controls.length, label).toBeGreaterThan(0);
          for (const node of controls) {
            expect(
              node.boundsLogical!.width,
              `${label} ${node.testId ?? node.role} width`,
            ).toBeGreaterThanOrEqual(24);
            expect(
              node.boundsLogical!.height,
              `${label} ${node.testId ?? node.role} height`,
            ).toBeGreaterThanOrEqual(24);
          }
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Chaos & Edge Fixtures: 17+ notifications scroll isolation, empty-label default action, vertical concentric circles (17 + 中), and Ethernet+Wi-Fi neutral state",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-chaos-");
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const tallStripPng = makeSolidPngBytes(24, 192, 0x3b, 0x82, 0xf6);
        const history = Array.from({ length: 17 }, (_, index) => ({
          id: index + 1,
          app_name: index === 0 ? "Ghostty" : index % 2 === 0 ? "Screenshot" : "System",
          summary: index === 0 ? "Antigravity CLI is ready" : `Notification item #${index + 1}`,
          body:
            index === 0 ? "Click card to focus terminal" : `Body text for chaos item ${index + 1}`,
          app_icon: "",
          icon:
            index === 1
              ? {
                  kind: "blob_handle",
                  token: "chaos-tall-strip",
                  mime: "image/png",
                  byte_len: tallStripPng.length,
                  dimensions: { width: 82, height: 643 },
                }
              : null,
          attachment: null,
          actions:
            index === 0
              ? [{ key: "default", label: "" }]
              : index === 1
                ? [
                    { key: "open", label: "Open" },
                    { key: "copy", label: "Copy" },
                  ]
                : [],
          urgency: 1,
        }));

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 250);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-chaos",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-chaos",
        });
        timeline.step({
          id: "open-cal-chaos",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        const tallBlobAtMs = timeline.after(15);
        timeline.advance("cal-chaos-settle", 450);
        timeline.step({
          id: "capture-cal-chaos",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-chaos",
        });
        timeline.step({
          id: "open-qs-chaos",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-chaos-settle", 450);
        timeline.step({
          id: "capture-qs-chaos",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-chaos",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-chaos-edge-fixtures",
              initialTopics: {
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  active: [],
                  history,
                },
                "desktop.ime": {
                  available: true,
                  mode: "indicator_only",
                  active_im: { unique_name: "rime", label: "Rime", short_label: "中" },
                  group_ims: [{ unique_name: "rime", label: "Rime", short_label: "中" }],
                  properties: [],
                },
                "system.network": {
                  available: true,
                  connectivity: "full",
                  ethernet: [
                    {
                      id: "eth0",
                      interface: "enp4s0",
                      state: "activated",
                      carrier: true,
                      active_connection: "Wired",
                    },
                  ],
                  wifi: {
                    enabled: true,
                    hardware_enabled: true,
                    scanning: false,
                    devices: [
                      {
                        id: "wlan0",
                        interface: "wlan0",
                        active_ap_id: null,
                        active_connection: null,
                        access_points: [],
                      },
                    ],
                    profiles: [],
                  },
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "left",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
              },
              commands: [
                {
                  socket: "host",
                  name: "notifications.fetch-blob",
                  payload: { token: "chaos-tall-strip" },
                  atMs: tallBlobAtMs,
                  result: { data: { bytes: tallStripPng } },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-chaos-edge-fixtures",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 3, 0);
        const barChaos = readCapture(out, "bar-dp-1", "bar-chaos");
        const calChaos = readCapture(out, "panel-calendar", "cal-chaos");
        const qsChaos = readCapture(out, "panel-quick-settings", "qs-chaos");

        // 1. Vertical Bar 2-digit badge ("17") is a 28x28 concentric circle and Chinese IME ("中") is a 30x30 concentric circle.
        const badge = treeNode(barChaos.tree, "bar-notifications-badge").boundsLogical!;
        expect(Math.round(badge.width), "vertical 2-digit badge width == 28").toBe(28);
        expect(Math.round(badge.height), "vertical 2-digit badge height == 28").toBe(28);
        const ime = treeNode(barChaos.tree, "bar-ime").boundsLogical!;
        expect(Math.round(ime.width), "vertical CJK IME width == 30").toBe(30);
        expect(Math.round(ime.height), "vertical CJK IME height == 30").toBe(30);

        // 2. Calendar 17+ notifications: Clock & Calendar header stay fixed outside <scroll>, list scrolls independently inside panel padding.
        const calRoot = treeNode(calChaos.tree, "panel-calendar").boundsLogical!;
        const calClock = treeNode(calChaos.tree, "cal-clock-hm").boundsLogical!;
        const calMonth = treeNode(calChaos.tree, "cal-month-title").boundsLogical!;
        const calList = treeNode(calChaos.tree, "cal-notif-scroll");
        const calListBounds = calList.boundsLogical!;
        expect(
          calListBounds.y,
          "notifications scroll starts below fixed clock+calendar header",
        ).toBeGreaterThan(calMonth.y + calMonth.height);
        expect(calClock.y, "clock remains anchored at top above scroll list").toBeLessThan(
          calListBounds.y,
        );
        expect(
          calListBounds.x - calRoot.x,
          "scroll container inset from left rounded edge",
        ).toBeGreaterThanOrEqual(12);
        expect(
          calRoot.x + calRoot.width - (calListBounds.x + calListBounds.width),
          "scroll container inset from right rounded edge",
        ).toBeGreaterThanOrEqual(12);
        if (calList.scrollMetrics) {
          expect(
            calList.scrollMetrics.overflowY,
            "17 notifications overflow inside isolated list scroll",
          ).toBe(true);
        }

        // 3. Empty-label "default" action (Ghostty) renders NO blank pill button while binding default card click button;
        //    open notification #2 preserves labelled action buttons; archived history (#3, actions: []) omits both while keeping dismiss interactive.
        //    Tall portrait notification screenshot (82x643) routes to bounded contain preview without overflowing card bottom.
        expect(
          calChaos.tree.nodes.some((node) => node.testId === "cal-notif-action-1-default"),
          "no blank default pill button",
        ).toBe(false);
        expect(
          treeNode(calChaos.tree, "cal-notif-default-1").boundsLogical,
          "default action bound to open notification card body",
        ).toBeDefined();
        expect(
          treeNode(calChaos.tree, "cal-notif-action-2-open").boundsLogical,
          "labelled action buttons preserved on open notification",
        ).toBeDefined();
        expect(
          calChaos.tree.nodes.some((node) => node.testId === "cal-notif-default-3"),
          "archived history omits clickable default card trigger",
        ).toBe(false);
        expect(
          calChaos.tree.nodes.some((node) => node.testId?.startsWith("cal-notif-action-3-")),
          "archived history omits dead action buttons",
        ).toBe(false);
        expect(
          treeNode(calChaos.tree, "cal-notif-dismiss-3").boundsLogical,
          "archived history keeps dismiss interactive",
        ).toBeDefined();
        {
          const card2 = treeNode(calChaos.tree, "cal-notif-2").boundsLogical!;
          const preview2 = treeNode(calChaos.tree, "cal-notif-preview-2").boundsLogical!;
          expect(
            preview2.height,
            "tall notification preview contained to <= 140px",
          ).toBeLessThanOrEqual(140);
          expect(
            preview2.y + preview2.height,
            "tall notification preview stays strictly inside card bottom",
          ).toBeLessThanOrEqual(card2.y + card2.height);
        }

        // 4. Control Center opened via vertical bar-network: Wi-Fi enabled+disconnected while Ethernet online stays neutral
        //    visually (surface-container-high, never active primary-container), while keeping enabled standby copy.
        const wifiTile = treeNode(qsChaos.tree, "qs-tile-wifi");
        expect(wifiTile.state?.enabled, "enabled-but-disconnected Wi-Fi remains interactive").toBe(
          true,
        );
        expect(
          wifiTile.text,
          "Wi-Fi standby copy reflects enabled radio while Ethernet is active",
        ).toContain("Ethernet · Standby");
        const wifiFill = pixel(
          qsChaos.image,
          Math.round(wifiTile.boundsDevice!.x + 6),
          Math.round(wifiTile.boundsDevice!.y + 6),
        );
        expect(
          wifiFill,
          "disconnected Wi-Fi tile stays neutral surface-container-high (not active primary-container)",
        ).toEqual([0x27, 0x2a, 0x2f, 255]);
        expect(treeNode(qsChaos.tree, "qs-avatar-fallback").boundsLogical).toBeDefined();
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Interactive Invariants, In-Flight Motion Keyframes & 16:9 Screenshot Toast Icon",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-interactive-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const screenshot16x9 = makeSolidPngBytes(64, 36, 0x22, 0xd3, 0xee);

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // --- 1. In-flight workspace sliding capsule (ws-1 -> ws-3) ---
        timeline.step({
          id: "capture-bar-ws-t0",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-ws-t0",
        });
        const wsSwitchAtMs = timeline.after(10);
        timeline.advance("ws-switch-deliver", 10);
        timeline.advance("ws-mid-flight", 60);
        timeline.step({
          id: "capture-bar-ws-t60",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-ws-t60",
        });
        timeline.advance("ws-settle", 400);
        timeline.step({
          id: "capture-bar-ws-t450",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-ws-t450",
        });

        // --- 2. Unseekable MediaPanel (progressIndicator zero-diff + disabled zero-diff + Play/Pause hover feedback) ---
        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-settle", 350);
        timeline.step({
          id: "capture-media-rest",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unseekable-rest",
        });
        timeline.step({
          id: "hover-unseekable-progress",
          op: "pointer.move",
          target: { surface: "panel-media", testId: "media-progress" },
        });
        timeline.advance("media-progress-hover-settle", 150);
        timeline.step({
          id: "capture-media-progress-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unseekable-hover",
        });
        timeline.step({
          id: "hover-disabled-seek",
          op: "pointer.move",
          surface: "panel-media",
          position: { x: 55, y: 244 },
        });
        timeline.advance("media-disabled-hover-settle", 150);
        timeline.step({
          id: "capture-media-disabled-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-disabled-hover",
        });
        timeline.step({
          id: "hover-play-pause",
          op: "pointer.move",
          target: { surface: "panel-media", testId: "media-play-pause" },
        });
        timeline.advance("media-play-hover-settle", 150);
        timeline.step({
          id: "capture-media-play-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-play-hover",
        });

        // --- 3. QuickSettings tile + seekable slider hover ---
        timeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-settle", 450);
        timeline.step({
          id: "capture-qs-rest",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-rest",
        });
        timeline.step({
          id: "hover-qs-tile",
          op: "pointer.move",
          target: { surface: "panel-quick-settings", testId: "qs-tile-caffeine" },
        });
        timeline.advance("qs-tile-hover-settle", 150);
        timeline.step({
          id: "capture-qs-tile-hover",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-tile-hover",
        });
        timeline.step({
          id: "hover-qs-slider",
          op: "pointer.move",
          target: { surface: "panel-quick-settings", role: "slider", name: "Volume" },
        });
        timeline.advance("qs-slider-hover-settle", 150);
        timeline.step({
          id: "capture-qs-slider-hover",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-slider-hover",
        });

        // --- 4. IdlePane rule row hover (anti-sharp-box + zero hit-target shift across rest/hover/pressed) + M3SegmentedControl mid-flight ---
        timeline.step({
          id: "open-settings-idle",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "idle"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}' },
          },
        });
        timeline.advance("idle-open-settle", 350);
        timeline.step({
          id: "capture-idle-rest",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-rest",
        });
        timeline.step({
          id: "hover-idle-rule",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
        });
        timeline.advance("idle-hover-settle", 150);
        timeline.step({
          id: "capture-idle-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-rule-hover",
        });
        timeline.step({
          id: "press-idle-rule",
          op: "pointer.down",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
          button: "primary",
        });
        timeline.advance("idle-press-settle", 80);
        timeline.step({
          id: "capture-idle-pressed",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-rule-pressed",
        });
        timeline.step({
          id: "release-idle-rule",
          op: "pointer.up",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
          button: "primary",
        });
        timeline.advance("idle-select-settle", 250);

        // Segmented control mid-flight spring check: switch lock/screen_off -> suspend.
        timeline.step({
          id: "capture-idle-seg-t0",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-seg-t0",
        });
        const idleSuspendPatchAtMs = timeline.after(15);
        timeline.step({
          id: "click-idle-action-suspend",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-idle-action-suspend" },
          button: "primary",
        });
        timeline.advance("idle-seg-mid", 55);
        timeline.step({
          id: "capture-idle-seg-t55",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-seg-t55",
        });
        timeline.advance("idle-seg-settle", 360);
        timeline.step({
          id: "capture-idle-seg-t400",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-seg-t400",
        });
        timeline.step({
          id: "click-idle-action-command",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-idle-action-custom_command" },
          button: "primary",
        });
        timeline.advance("idle-command-settle", 250);
        timeline.step({
          id: "capture-idle-command-editor",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-command-editor",
        });
        timeline.step({
          id: "close-settings-idle",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["settings", "close"], reply: { text: '{"settingsWindowOpen":false}' } },
        });
        timeline.advance("idle-settings-close-settle", 100);

        // --- 5. Launcher search filter layout stability ---
        const launcherInitialAtMs = timeline.after(15);
        timeline.step({
          id: "open-launcher",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "launcher"], reply: { text: '{"activePanel":"launcher"}' } },
        });
        timeline.advance("launcher-open-settle", 350);
        timeline.step({
          id: "capture-launcher-before",
          op: "capture",
          surface: "launcher-overlay",
          captureId: "launcher-before-filter",
        });
        const launcherFilterAtMs = timeline.after(15);
        timeline.step({
          id: "filter-launcher-text",
          op: "text.commit",
          surface: "launcher-overlay",
          text: "bro",
        });
        timeline.advance("launcher-filter-settle", 200);
        timeline.step({
          id: "capture-launcher-after",
          op: "capture",
          surface: "launcher-overlay",
          captureId: "launcher-after-filter",
        });
        timeline.step({
          id: "close-launcher",
          op: "key.press",
          surface: "launcher-overlay",
          key: "Escape",
        });
        timeline.advance("launcher-close-settle", 250);

        // --- 6. 16:9 Screenshot Notification Toast Icon (object-fit: cover + rounded corner clip) ---
        const toastPushAtMs = timeline.after(10);
        const toastBlobAtMs = timeline.after(30);
        timeline.advance("toast-deliver-and-settle", 380);
        timeline.step({
          id: "capture-toast-16x9",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-16x9",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-interactive-invariants",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Interactive Test Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "1",
                      id_str: "1",
                      coordinates: [1],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "2",
                      id_str: "2",
                      coordinates: [2],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 3,
                      group_id: 1,
                      name: "3",
                      id_str: "3",
                      coordinates: [3],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "jellypilot",
                  any_playing: false,
                  cover: null,
                  players: [
                    {
                      id: "jellypilot",
                      identity: "JellyPilot",
                      playback_status: "paused",
                      position_us: 60_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: false,
                      },
                      metadata: {
                        title: "Unseekable Stream",
                        artists: ["Live Radio"],
                        album: "Broadcast",
                        length_us: 180_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  available: true,
                  default_sink: "speakers",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "speakers",
                      description: "Speakers",
                      volume: 0.65,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                },
                "session.idle": {
                  available: true,
                  caffeine: false,
                  service_status: { status: "running" },
                  rules: [
                    {
                      name: "lock",
                      enabled: true,
                      timeout_seconds: 300,
                      locked_timeout_seconds: null,
                      action: "lock",
                      resume_command: null,
                      pre_action_fade_seconds: 2,
                    },
                    {
                      name: "dpms",
                      enabled: true,
                      timeout_seconds: 600,
                      locked_timeout_seconds: 30,
                      action: "screen_off",
                      resume_command: null,
                      pre_action_fade_seconds: 0,
                    },
                  ],
                  active_inhibitors: [],
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "floating",
                    gaps: 12,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                    backdrop_blur: true,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
              },
              topicUpdates: [
                {
                  atMs: wsSwitchAtMs,
                  topic: "wayland.workspaces",
                  revision: 2,
                  data: {
                    capability: "connected",
                    groups: [{ group_id: 1, output_instance_ids: [1] }],
                    workspaces: [
                      {
                        workspace_id: 1,
                        group_id: 1,
                        name: "1",
                        id_str: "1",
                        coordinates: [1],
                        active: false,
                        urgent: false,
                        hidden: false,
                        capabilities: ["activate"],
                      },
                      {
                        workspace_id: 2,
                        group_id: 1,
                        name: "2",
                        id_str: "2",
                        coordinates: [2],
                        active: false,
                        urgent: false,
                        hidden: false,
                        capabilities: ["activate"],
                      },
                      {
                        workspace_id: 3,
                        group_id: 1,
                        name: "3",
                        id_str: "3",
                        coordinates: [3],
                        active: true,
                        urgent: false,
                        hidden: false,
                        capabilities: ["activate"],
                      },
                    ],
                  },
                },
                {
                  atMs: toastPushAtMs,
                  topic: "desktop.notifications",
                  revision: 2,
                  data: {
                    available: true,
                    dnd: false,
                    popups: [
                      {
                        id: 101,
                        revision: 1,
                        app_name: "Screenshot",
                        summary: "16:9 area captured",
                        body: "Saved to ~/Pictures/shot.png",
                        icon: {
                          kind: "blob_handle",
                          token: "toast-screenshot-16x9",
                          mime: "image/png",
                          byte_len: screenshot16x9.length,
                        },
                        attachment: null,
                        actions: [{ key: "open", label: "Open" }],
                        urgency: 1,
                      },
                    ],
                    history: [
                      {
                        id: 101,
                        revision: 1,
                        app_name: "Screenshot",
                        summary: "16:9 area captured",
                        body: "Saved to ~/Pictures/shot.png",
                        icon: {
                          kind: "blob_handle",
                          token: "toast-screenshot-16x9",
                          mime: "image/png",
                          byte_len: screenshot16x9.length,
                        },
                        attachment: null,
                        actions: [{ key: "open", label: "Open" }],
                        urgency: 1,
                      },
                    ],
                  },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "jellypilot" },
                  atMs: mediaRefreshAtMs,
                },
                {
                  id: 27,
                  name: "launcher.query",
                  payload: { query: "", query_id: 1, limit: 18 },
                  atMs: launcherInitialAtMs,
                  result: {
                    data: {
                      query_id: 1,
                      items: [
                        {
                          provider_id: "desktop",
                          item_id: "editor",
                          title: "Editor",
                          subtitle: "Code",
                          icon: null,
                        },
                        {
                          provider_id: "desktop",
                          item_id: "browser",
                          title: "Browser",
                          subtitle: "Web",
                          icon: null,
                        },
                      ],
                    },
                  },
                },
                {
                  id: 28,
                  name: "launcher.query",
                  payload: { query: "bro", query_id: 2, limit: 18 },
                  atMs: launcherFilterAtMs,
                  result: {
                    data: {
                      query_id: 2,
                      items: [
                        {
                          provider_id: "desktop",
                          item_id: "browser",
                          title: "Browser",
                          subtitle: "Web",
                          icon: null,
                        },
                      ],
                    },
                  },
                },
                {
                  socket: "host",
                  id: 3,
                  name: "settings.patch",
                  payload: {
                    idle: {
                      rules: [
                        {
                          name: "lock",
                          enabled: true,
                          timeout_seconds: 300,
                          locked_timeout_seconds: null,
                          action: "lock",
                          resume_command: null,
                          pre_action_fade_seconds: 2,
                        },
                        {
                          name: "dpms",
                          enabled: true,
                          timeout_seconds: 600,
                          locked_timeout_seconds: 30,
                          action: "suspend",
                          resume_command: null,
                          pre_action_fade_seconds: 0,
                        },
                      ],
                    },
                  },
                  atMs: idleSuspendPatchAtMs,
                },
                {
                  socket: "host",
                  id: 4,
                  name: "notifications.fetch-blob",
                  payload: { token: "toast-screenshot-16x9" },
                  atMs: toastBlobAtMs,
                  result: { data: { bytes: screenshot16x9 } },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-interactive-invariants",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 20, 0);

        const assertAntiSharpBoxCorners = (
          beforeImg: ReturnType<typeof readCapture>["image"],
          afterImg: ReturnType<typeof readCapture>["image"],
          bounds: DeviceBounds,
          label: string,
        ) => {
          const x0 = Math.floor(bounds.x);
          const y0 = Math.floor(bounds.y);
          const x1 = Math.ceil(bounds.x + bounds.width) - 1;
          const y1 = Math.ceil(bounds.y + bounds.height) - 1;
          for (const [cornerName, cx, cy] of [
            ["top-left", x0, y0],
            ["top-right", x1, y0],
            ["bottom-left", x0, y1],
            ["bottom-right", x1, y1],
          ] as const) {
            expect(
              pixelChannelDiff(pixel(beforeImg, cx, cy), pixel(afterImg, cx, cy)),
              `${label} anti-sharp-box ${cornerName} (${cx},${cy})`,
            ).toBe(0);
          }
        };

        // --- Verify 1: Workspace sliding capsule mid-flight keyframe ---
        const barWsT0 = readCapture(out, "bar-dp-1", "bar-ws-t0");
        const barWsT60 = readCapture(out, "bar-dp-1", "bar-ws-t60");
        const barWsT450 = readCapture(out, "bar-dp-1", "bar-ws-t450");
        const wsTrackBounds = treeNode(barWsT0.tree, "bar-workspaces").boundsDevice!;
        expect(
          diffRegionPixels(barWsT0.image, barWsT60.image, wsTrackBounds),
          "workspace spring moved by t=60ms",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(barWsT60.image, barWsT450.image, wsTrackBounds),
          "workspace spring still moving between t=60ms and t=450ms",
        ).toBeGreaterThan(20);
        const ws3Settled = treeNode(barWsT450.tree, "ws-3").boundsDevice!;
        expect(
          pixel(
            barWsT450.image,
            Math.round(ws3Settled.x + 4),
            Math.round(ws3Settled.y + ws3Settled.height / 2),
          ),
          "ws-3 settled under primary sliding capsule",
        ).toEqual([0x7c, 0xd4, 0xff, 255]);

        // --- Verify 2: Invariant A (Non-interactive progressIndicator & disabled button -> zero pixel diff) ---
        const mediaRest = readCapture(out, "panel-media", "media-unseekable-rest");
        const mediaProgressHover = readCapture(out, "panel-media", "media-unseekable-hover");
        const mediaDisabledHover = readCapture(out, "panel-media", "media-disabled-hover");
        const mediaPlayHover = readCapture(out, "panel-media", "media-play-hover");
        const progressBounds = treeNode(mediaRest.tree, "media-progress").boundsDevice!;
        expect(
          diffRegionPixels(mediaRest.image, mediaProgressHover.image, progressBounds),
          "Invariant A: non-scrubbable progressIndicator hover produces 0 changed pixels",
        ).toBe(0);
        const disabledSeekBounds = treeNode(mediaRest.tree, "media-seek-back").boundsDevice!;
        expect(
          diffRegionPixels(mediaProgressHover.image, mediaDisabledHover.image, disabledSeekBounds),
          "Invariant A: :disabled button hover produces 0 changed pixels",
        ).toBe(0);

        // Invariants B, C, D on Media Play/Pause button.
        const playRestNode = treeNode(mediaRest.tree, "media-play-pause");
        const playHoverNode = treeNode(mediaPlayHover.tree, "media-play-pause");
        expect(
          diffRegionPixels(
            mediaDisabledHover.image,
            mediaPlayHover.image,
            playRestNode.boundsDevice!,
          ),
          "Invariant B: media-play-pause hover feedback",
        ).toBeGreaterThan(20);
        assertAntiSharpBoxCorners(
          mediaDisabledHover.image,
          mediaPlayHover.image,
          playRestNode.boundsDevice!,
          "media-play-pause",
        );
        assertSameBounds(
          playRestNode.boundsLogical!,
          playHoverNode.boundsLogical!,
          "media-play-pause rest vs hover",
        );

        // --- Verify 3: QuickSettings tile + slider hover invariants ---
        const qsRest = readCapture(out, "panel-quick-settings", "qs-rest");
        const qsTileHover = readCapture(out, "panel-quick-settings", "qs-tile-hover");
        const qsSliderHover = readCapture(out, "panel-quick-settings", "qs-slider-hover");
        const qsTileRestNode = treeNode(qsRest.tree, "qs-tile-caffeine");
        const qsTileHoverNode = treeNode(qsTileHover.tree, "qs-tile-caffeine");
        expect(
          diffRegionPixels(qsRest.image, qsTileHover.image, qsTileRestNode.boundsDevice!),
          "Invariant B: qs-tile-caffeine hover feedback",
        ).toBeGreaterThan(20);
        assertAntiSharpBoxCorners(
          qsRest.image,
          qsTileHover.image,
          qsTileRestNode.boundsDevice!,
          "qs-tile-caffeine",
        );
        assertSameBounds(
          qsTileRestNode.boundsLogical!,
          qsTileHoverNode.boundsLogical!,
          "qs-tile-caffeine rest vs hover",
        );
        const volSliderRest = qsRest.tree.nodes.find(
          (node) => node.role === "slider" && node.boundsDevice,
        );
        const volSliderHover = qsSliderHover.tree.nodes.find(
          (node) => node.role === "slider" && node.boundsDevice,
        );
        expect(volSliderRest, "Volume slider present").toBeDefined();
        expect(
          diffRegionPixels(qsTileHover.image, qsSliderHover.image, volSliderRest!.boundsDevice!),
          "Invariant B: seekable slider thumb hover feedback",
        ).toBeGreaterThan(0);
        assertSameBounds(
          volSliderRest!.boundsLogical!,
          volSliderHover!.boundsLogical!,
          "Volume slider rest vs hover",
        );

        // --- Verify 4: IdlePane rule row hover (B: diff > 0, C: anti-sharp-box corners == 0, D: rest/hover/pressed zero shift) ---
        const idleRest = readCapture(out, "settings-window", "idle-rest");
        const idleHover = readCapture(out, "settings-window", "idle-rule-hover");
        const idlePressed = readCapture(out, "settings-window", "idle-rule-pressed");
        const ruleRestNode = treeNode(idleRest.tree, "settings-idle-rule-dpms");
        const ruleHoverNode = treeNode(idleHover.tree, "settings-idle-rule-dpms");
        const rulePressedNode = treeNode(idlePressed.tree, "settings-idle-rule-dpms");
        expect(
          diffRegionPixels(idleRest.image, idleHover.image, ruleRestNode.boundsDevice!),
          "Invariant B: Idle rule row hover feedback",
        ).toBeGreaterThan(50);
        assertAntiSharpBoxCorners(
          idleRest.image,
          idleHover.image,
          ruleRestNode.boundsDevice!,
          "settings-idle-rule-dpms",
        );
        assertSameBounds(
          ruleRestNode.boundsLogical!,
          ruleHoverNode.boundsLogical!,
          "settings-idle-rule-dpms rest vs hover",
        );
        assertSameBounds(
          ruleRestNode.boundsLogical!,
          rulePressedNode.boundsLogical!,
          "settings-idle-rule-dpms rest vs pressed",
        );

        // --- Verify 5: IdlePane M3SegmentedControl mid-flight spring keyframe ---
        const idleSegT0 = readCapture(out, "settings-window", "idle-seg-t0");
        const idleSegT55 = readCapture(out, "settings-window", "idle-seg-t55");
        const idleSegT400 = readCapture(out, "settings-window", "idle-seg-t400");
        const segLeft = treeNode(idleSegT0.tree, "settings-idle-action-lock").boundsDevice!;
        const segRight = treeNode(
          idleSegT0.tree,
          "settings-idle-action-custom_command",
        ).boundsDevice!;
        const segTrackBounds: DeviceBounds = {
          x: segLeft.x,
          y: segLeft.y,
          width: segRight.x + segRight.width - segLeft.x,
          height: segLeft.height,
        };
        expect(
          diffRegionPixels(idleSegT0.image, idleSegT55.image, segTrackBounds),
          "M3SegmentedControl spring moved by t=55ms",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(idleSegT55.image, idleSegT400.image, segTrackBounds),
          "M3SegmentedControl spring still moving between t=55ms and t=400ms",
        ).toBeGreaterThan(20);
        const idleCommandEditor = readCapture(out, "settings-window", "idle-command-editor");
        expect(
          treeNode(idleCommandEditor.tree, "settings-idle-custom-command").boundsLogical,
          "24 · Idle Command mode mounts Action command TextField",
        ).toBeDefined();

        // --- Verify 6: Launcher search filter stability ---
        const launcherBefore = readCapture(out, "launcher-overlay", "launcher-before-filter");
        const launcherAfter = readCapture(out, "launcher-overlay", "launcher-after-filter");
        assertSameBounds(
          treeNode(launcherBefore.tree, "launcher-card").boundsLogical!,
          treeNode(launcherAfter.tree, "launcher-card").boundsLogical!,
          "launcher-card geometry stable across search filter",
        );

        // --- Verify 7: 16:9 Screenshot Toast Icon (object-fit: cover + rounded corner clipping) ---
        const toast16x9 = readCapture(out, "notification-toasts", "toast-16x9");
        const iconBox = treeNode(toast16x9.tree, "toast-icon-101").boundsDevice!;
        const midX = Math.round(iconBox.x + iconBox.width / 2);
        const topMid = pixel(toast16x9.image, midX, Math.round(iconBox.y + 3));
        const bottomMid = pixel(toast16x9.image, midX, Math.round(iconBox.y + iconBox.height - 4));
        expect(
          topMid[2],
          "16:9 toast icon top-mid filled by cover image (no letterbox bar)",
        ).toBeGreaterThan(180);
        expect(
          bottomMid[2],
          "16:9 toast icon bottom-mid filled by cover image (no letterbox bar)",
        ).toBeGreaterThan(180);
        for (const [cornerName, cx, cy] of [
          ["top-left", Math.floor(iconBox.x), Math.floor(iconBox.y)],
          ["top-right", Math.ceil(iconBox.x + iconBox.width) - 1, Math.floor(iconBox.y)],
          ["bottom-left", Math.floor(iconBox.x), Math.ceil(iconBox.y + iconBox.height) - 1],
          [
            "bottom-right",
            Math.ceil(iconBox.x + iconBox.width) - 1,
            Math.ceil(iconBox.y + iconBox.height) - 1,
          ],
        ] as const) {
          const cornerPx = pixel(toast16x9.image, cx, cy);
          expect(
            cornerPx[2],
            `16:9 toast icon ${cornerName} rounded-clipped (not pure cyan)`,
          ).toBeLessThan(150);
        }
        assertRoundedBlurStrips(
          toast16x9.frame.blurRegion,
          treeNode(toast16x9.tree, "toast-card-101").boundsLogical!,
          22,
          "notification toast blurRegion",
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 New Interactive States: 22A Wallpaper Library, 14B Media Sink & Idle, 09E Bar Popups, 13B/18B Empty States",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-new-states-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          scale: 1,
        };
        const catalogNames = [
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
        ];
        const catalogItems = catalogNames.map((file, idx) => ({
          id: `wp-${idx + 1}`,
          name: file,
          source_path: `/home/hewel/Pictures/Wallpapers/${file}`,
          width: 2560,
          height: 1440,
          thumbnail: null,
        }));
        const discordAvatarBytes = makeSolidPngBytes(128, 128, 0x3b, 0x6b, 0x63);
        const discordIconBytes = makeSolidPngBytes(48, 48, 0x58, 0x65, 0xf2);
        const niriShotBytes = makeSolidPngBytes(320, 180, 0x74, 0xc0, 0xfc);
        const ghosttyIconBytes = makeSolidPngBytes(48, 48, 0x2b, 0x36, 0x54);
        const discordIconRef = {
          kind: "blob_handle",
          token: "notif-12b-discord-icon",
          mime: "image/png",
          byte_len: discordIconBytes.length,
        };
        const discordAvatarRef = {
          kind: "blob_handle",
          token: "notif-12b-discord-avatar",
          mime: "image/png",
          byte_len: discordAvatarBytes.length,
          dimensions: { width: 128, height: 128 },
        };
        const niriShotRef = {
          kind: "blob_handle",
          token: "notif-12b-niri-shot",
          mime: "image/png",
          byte_len: niriShotBytes.length,
          dimensions: { width: 320, height: 180 },
        };
        const ghosttyIconRef = {
          kind: "blob_handle",
          token: "notif-12b-ghostty-icon",
          mime: "image/png",
          byte_len: ghosttyIconBytes.length,
        };
        const discordNotif12b = {
          id: 201,
          revision: 1,
          app_name: "Discord",
          summary: "QuickFlash (#mobile, Text Channels)",
          body: "I guess for me, I am really not a fan of how iOS looks and would much rather have one unified look across both platforms.",
          icon: discordIconRef,
          attachment: discordAvatarRef,
          actions: [{ key: "default", label: "" }],
          urgency: 1,
        };
        const history12b = [
          discordNotif12b,
          {
            id: 202,
            revision: 1,
            app_name: "niri",
            summary: "Screenshot captured",
            body: "You can paste the image from the clipboard.",
            icon: niriShotRef,
            attachment: null,
            actions: [
              { key: "open", label: "Open" },
              { key: "copy", label: "Copy path" },
            ],
            urgency: 1,
          },
          {
            id: 203,
            revision: 1,
            app_name: "Ghostty",
            summary: "Approval requested",
            body: "Antigravity CLI is ready for input",
            icon: ghosttyIconRef,
            attachment: null,
            actions: [],
            urgency: 1,
          },
          {
            id: 204,
            revision: 1,
            app_name: "System",
            summary: "Update ready",
            body: "Fallback bell only when no XDG icon or image",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
        ];

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // 1. 22A · Settings — Wallpaper Library drill-down + filename filter
        const appearanceListAtMs = timeline.after(20);
        timeline.step({
          id: "open-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        timeline.advance("settings-open-settle", 250);
        const libraryListAtMs = timeline.after(20);
        timeline.step({
          id: "open-wp-library",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-wp-browse" },
          button: "primary",
        });
        timeline.advance("wp-library-settle", 400);
        timeline.step({
          id: "capture-wp-library",
          op: "capture",
          surface: "settings-window",
          captureId: "wallpaper-library",
        });
        timeline.step({
          id: "focus-wp-filter",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "wp-library-filter" },
          button: "primary",
        });
        timeline.step({
          id: "type-wp-filter",
          op: "text.commit",
          surface: "settings-window",
          text: "glacier",
        });
        timeline.advance("wp-filter-settle", 100);
        timeline.step({
          id: "capture-wp-filtered",
          op: "capture",
          surface: "settings-window",
          captureId: "wallpaper-library-filtered",
        });
        timeline.step({
          id: "close-settings",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["settings", "close"], reply: { text: '{"settingsWindowOpen":false}' } },
        });
        timeline.advance("settings-close-settle", 100);

        // 2. 14B · Media Player — Output Sink Picker Expanded & Idle State
        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-open-settle", 400);
        timeline.step({
          id: "expand-media-sinks",
          op: "pointer.click",
          target: { surface: "panel-media", testId: "media-sink-toggle" },
          button: "primary",
        });
        timeline.advance("media-sinks-settle", 400);
        timeline.step({
          id: "capture-media-sink",
          op: "capture",
          surface: "panel-media",
          captureId: "media-sink-expanded",
        });
        timeline.step({
          id: "collapse-media-sinks",
          op: "pointer.click",
          target: { surface: "panel-media", testId: "media-sink-toggle" },
          button: "primary",
        });
        const mediaIdleAtMs = timeline.after(20);
        timeline.advance("media-idle-settle", 400);
        timeline.step({
          id: "capture-media-idle",
          op: "capture",
          surface: "panel-media",
          captureId: "media-idle",
        });

        // 3. 13B · Calendar Empty Notifications & 12B · Notification Media & Avatar Layouts (Toast + History)
        timeline.step({
          id: "open-cal-empty",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("cal-empty-settle", 400);
        timeline.step({
          id: "capture-cal-empty",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-empty",
        });
        const notifMedia12bAtMs = timeline.after(20);
        const notifMedia12bBlob1AtMs = timeline.after(30);
        const notifMedia12bBlob2AtMs = timeline.after(35);
        const notifMedia12bBlob3AtMs = timeline.after(40);
        const notifMedia12bBlob4AtMs = timeline.after(45);
        timeline.advance("notif-media-12b-settle", 450);
        timeline.step({
          id: "capture-cal-notif-media-12b",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-notif-media-12b",
        });
        const notifToast12bAtMs = timeline.after(20);
        const notifToast12bBlob1AtMs = timeline.after(30);
        const notifToast12bBlob2AtMs = timeline.after(35);
        timeline.advance("notif-toast-12b-settle", 450);
        timeline.step({
          id: "capture-toast-notif-media-12b",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-notif-media-12b",
        });
        const notifClear12bAtMs = timeline.after(10);
        timeline.advance("notif-clear-12b-settle", 120);

        // 4. 09E · Bar Popups (IME Switcher & Kimpanel)
        timeline.step({
          id: "open-ime-menu",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-ime" },
          button: "secondary",
        });
        timeline.advance("ime-menu-settle", 400);
        timeline.step({
          id: "capture-ime-menu",
          op: "capture",
          surface: "ime-menu",
          captureId: "ime-menu-09e",
        });
        timeline.step({
          id: "dismiss-ime-menu",
          op: "key.press",
          surface: "ime-menu",
          key: "Escape",
        });
        const kimpanelShowAtMs = timeline.after(20);
        timeline.advance("kimpanel-settle", 250);
        timeline.step({
          id: "capture-kimpanel",
          op: "capture",
          surface: "kimpanel-popup",
          captureId: "kimpanel-09e",
        });
        const kimpanelHideAtMs = timeline.after(10);
        timeline.advance("kimpanel-hide-settle", 100);

        // 5. 18B · Launcher Empty Search State
        const launcherInitialAtMs = timeline.after(20);
        timeline.step({
          id: "open-launcher",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "launcher"], reply: { text: '{"activePanel":"launcher"}' } },
        });
        timeline.advance("launcher-open-settle", 350);
        const launcherEmptyAtMs = timeline.after(15);
        timeline.step({
          id: "type-launcher-miss",
          op: "text.commit",
          surface: "launcher-overlay",
          text: "photoshp",
        });
        timeline.advance("launcher-empty-settle", 200);
        timeline.step({
          id: "capture-launcher-empty",
          op: "capture",
          surface: "launcher-overlay",
          captureId: "launcher-empty",
        });
        // 6. Clipboard overlay auto-focuses search on open: direct typing -> empty recovery -> filtered ArrowDown + safe Delete + Enter copy
        timeline.step({
          id: "open-clipboard-kbd",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "clipboard"], reply: { text: '{"activePanel":"clipboard"}' } },
        });
        timeline.advance("clipboard-kbd-open", 300);
        timeline.step({
          id: "clip-type-miss",
          op: "text.commit",
          surface: "clipboard-overlay",
          text: "zzz",
        });
        timeline.advance("clipboard-miss-settle", 20);
        timeline.step({
          id: "clip-miss-hides-first",
          op: "assert",
          target: { surface: "clipboard-overlay", testId: "clip-entry-101" },
          check: { property: "exists", equals: false },
        });
        timeline.step({
          id: "clip-bs-1",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "Backspace",
        });
        timeline.step({
          id: "clip-bs-2",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "Backspace",
        });
        timeline.step({
          id: "clip-bs-3",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "Backspace",
        });
        timeline.advance("clipboard-recover-settle", 20);
        timeline.step({
          id: "clip-recover-shows-first",
          op: "assert",
          target: { surface: "clipboard-overlay", testId: "clip-entry-101" },
          check: { property: "exists", equals: true },
        });
        timeline.step({
          id: "clip-type-filter",
          op: "text.commit",
          surface: "clipboard-overlay",
          text: "d",
        });
        timeline.advance("clipboard-filter-settle", 20);
        timeline.step({
          id: "clip-filter-hides-first",
          op: "assert",
          target: { surface: "clipboard-overlay", testId: "clip-entry-101" },
          check: { property: "exists", equals: false },
        });
        timeline.step({
          id: "clip-arrow-down-once",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "ArrowDown",
        });
        timeline.step({
          id: "clip-delete-in-search",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "Delete",
        });
        const clipCopyAtMs = timeline.after(20);
        timeline.step({
          id: "clip-enter-copy",
          op: "key.press",
          surface: "clipboard-overlay",
          key: "Enter",
        });
        timeline.advance("clipboard-kbd-settle", 350);
        timeline.step({ id: "finish", op: "settle" });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-new-states",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "DisplayPort 1",
                      make: "LG",
                      model: "27GN950",
                      x: 0,
                      y: 0,
                      width: 1280,
                      height: 720,
                      mode_width: 1280,
                      mode_height: 720,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: 597,
                      physical_height_mm: 336,
                    },
                  ],
                },
                "desktop.notifications": { available: true, dnd: false, popups: [], history: [] },
                clipboard: {
                  persistence: { mode: "encrypted" },
                  transport: { status: "ready" },
                  locked: "unlocked",
                  entry_count: 3,
                  entries: [
                    {
                      id: 101,
                      kind: "text",
                      mime: "text/plain",
                      preview: "First entry",
                      pinned: false,
                      byte_len: 11,
                      dimensions: null,
                      media: null,
                    },
                    {
                      id: 102,
                      kind: "text",
                      mime: "text/plain",
                      preview: "Second entry",
                      pinned: false,
                      byte_len: 12,
                      dimensions: null,
                      media: null,
                    },
                    {
                      id: 103,
                      kind: "text",
                      mime: "text/plain",
                      preview: "Third entry",
                      pinned: false,
                      byte_len: 11,
                      dimensions: null,
                      media: null,
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 112_000_000,
                      metadata: {
                        title: "Feather",
                        album: "Modal Soul",
                        artists: ["Nujabes", "Cise Starr & Akin"],
                        track_id: "t1",
                        length_us: 175_000_000,
                      },
                      capabilities: {
                        can_control: true,
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                    },
                    {
                      id: "zen",
                      identity: "Zen",
                      playback_status: "paused",
                      position_us: 0,
                      metadata: {
                        title: "Ambient",
                        album: null,
                        artists: ["Stream"],
                        track_id: "t2",
                        length_us: 0,
                      },
                      capabilities: {
                        can_control: true,
                        can_play: true,
                        can_pause: true,
                        can_go_next: false,
                        can_go_previous: false,
                        can_seek: false,
                      },
                    },
                  ],
                },
                "system.audio": {
                  available: true,
                  default_sink: "bluez.wh1000xm5",
                  default_source: null,
                  sinks: [
                    {
                      index: 10,
                      name: "bluez.wh1000xm5",
                      description: "WH-1000XM5 (LDAC)",
                      volume: 0.68,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 11,
                      name: "alsa.speakers",
                      description: "Ryzen HD Audio Speakers",
                      volume: 0.42,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 12,
                      name: "alsa.hdmi",
                      description: "HDMI / DisplayPort Audio",
                      volume: 1.0,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                },
                "desktop.ime": {
                  available: true,
                  mode: "kimpanel",
                  candidate_layout: "horizontal",
                  switch_osd: false,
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
                    {
                      key: "fullwidth",
                      label: "Full-width punctuation",
                      icon_name: null,
                      tip: null,
                    },
                  ],
                },
                "desktop.ime.panel": {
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
                wallpaper: {
                  available: true,
                  fit: "cover",
                  sync_theme: true,
                  slideshow_seconds: 0,
                  catalog_count: catalogItems.length,
                  current: {
                    source_path: catalogItems[0]!.source_path,
                    media: null,
                    width: 2560,
                    height: 1440,
                    fit: "cover",
                  },
                  per_output: {
                    "DP-1": {
                      source_path: catalogItems[0]!.source_path,
                      media: null,
                      width: 2560,
                      height: 1440,
                      fit: "cover",
                    },
                  },
                  last_error: null,
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                    backdrop_blur: true,
                  },
                  ime: { mode: "kimpanel", candidate_layout: "horizontal", switch_osd: false },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: ["~/Pictures/Wallpapers", "~/Sync/Walls"],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 0,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
              },
              topicUpdates: [
                {
                  atMs: mediaIdleAtMs,
                  topic: "desktop.media",
                  revision: 2,
                  data: {
                    available: true,
                    selected_player_id: null,
                    any_playing: false,
                    cover: null,
                    players: [],
                  },
                },
                {
                  atMs: notifMedia12bAtMs,
                  topic: "desktop.notifications",
                  revision: 2,
                  data: { available: true, dnd: false, popups: [], history: history12b },
                },
                {
                  atMs: notifToast12bAtMs,
                  topic: "desktop.notifications",
                  revision: 3,
                  data: {
                    available: true,
                    dnd: false,
                    popups: [discordNotif12b],
                    history: history12b,
                  },
                },
                {
                  atMs: notifClear12bAtMs,
                  topic: "desktop.notifications",
                  revision: 4,
                  data: { available: true, dnd: false, popups: [], history: [] },
                },
                {
                  atMs: kimpanelShowAtMs,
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
                  atMs: kimpanelHideAtMs,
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
                  id: 26,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: appearanceListAtMs,
                  result: { data: { total: catalogItems.length, items: catalogItems } },
                },
                {
                  id: 27,
                  name: "wallpaper.list",
                  payload: {},
                  atMs: libraryListAtMs,
                  result: { data: { total: catalogItems.length, items: catalogItems } },
                },
                {
                  id: 28,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
                {
                  id: 29,
                  name: "launcher.query",
                  payload: { query: "", query_id: 1, limit: 18 },
                  atMs: launcherInitialAtMs,
                  result: {
                    data: {
                      query_id: 1,
                      items: [
                        {
                          provider_id: "desktop",
                          item_id: "editor",
                          title: "Editor",
                          subtitle: "Code",
                          icon: null,
                        },
                      ],
                    },
                  },
                },
                {
                  id: 30,
                  name: "launcher.query",
                  payload: { query: "photoshp", query_id: 2, limit: 18 },
                  atMs: launcherEmptyAtMs,
                  result: { data: { query_id: 2, items: [] } },
                },
                {
                  id: 31,
                  name: "clipboard.copy",
                  payload: { id: 103 },
                  atMs: clipCopyAtMs,
                  result: { data: { copied: 103 } },
                },
                {
                  socket: "host",
                  id: 3,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-discord-avatar" },
                  atMs: notifMedia12bBlob1AtMs,
                  result: { data: { bytes: discordAvatarBytes } },
                },
                {
                  socket: "host",
                  id: 4,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-discord-icon" },
                  atMs: notifMedia12bBlob2AtMs,
                  result: { data: { bytes: discordIconBytes } },
                },
                {
                  socket: "host",
                  id: 5,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-niri-shot" },
                  atMs: notifMedia12bBlob3AtMs,
                  result: { data: { bytes: niriShotBytes } },
                },
                {
                  socket: "host",
                  id: 6,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-ghostty-icon" },
                  atMs: notifMedia12bBlob4AtMs,
                  result: { data: { bytes: ghosttyIconBytes } },
                },
                {
                  socket: "host",
                  id: 7,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-discord-avatar" },
                  atMs: notifToast12bBlob1AtMs,
                  result: { data: { bytes: discordAvatarBytes } },
                },
                {
                  socket: "host",
                  id: 8,
                  name: "notifications.fetch-blob",
                  payload: { token: "notif-12b-discord-icon" },
                  atMs: notifToast12bBlob2AtMs,
                  result: { data: { bytes: discordIconBytes } },
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-new-states",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 10, 3);

        // Verify 22A · Wallpaper Library
        const wpLib = readCapture(out, "settings-window", "wallpaper-library");
        expect(treeNode(wpLib.tree, "settings-wallpaper-library").boundsLogical).toBeDefined();
        expect(treeNode(wpLib.tree, "wp-lib-item-wp-1").boundsLogical).toBeDefined();
        expect(treeNode(wpLib.tree, "wp-lib-item-wp-12").boundsLogical).toBeDefined();
        expect(treeNode(wpLib.tree, "wp-library-clear").boundsLogical).toBeDefined();
        expect(wpLib.tree.nodes.some((node) => node.text === "DP-1")).toBe(true);
        const wpFiltered = readCapture(out, "settings-window", "wallpaper-library-filtered");
        expect(treeNode(wpFiltered.tree, "wp-lib-item-wp-1").boundsLogical).toBeDefined();
        expect(wpFiltered.tree.nodes.some((node) => node.testId === "wp-lib-item-wp-2")).toBe(
          false,
        );

        // Verify 14B · Media Sink Picker & Idle State
        const mediaSink = readCapture(out, "panel-media", "media-sink-expanded");
        expect(treeNode(mediaSink.tree, "media-sink-drawer").boundsLogical).toBeDefined();
        expect(treeNode(mediaSink.tree, "media-sink-10").boundsLogical).toBeDefined();
        expect(treeNode(mediaSink.tree, "media-sink-11").boundsLogical).toBeDefined();
        expect(treeNode(mediaSink.tree, "media-sound-settings").boundsLogical).toBeDefined();
        const mediaIdle = readCapture(out, "panel-media", "media-idle");
        expect(treeNode(mediaIdle.tree, "media-idle-empty").boundsLogical).toBeDefined();
        expect(treeNode(mediaIdle.tree, "media-sink-toggle").boundsLogical).toBeDefined();

        // Verify 13B · Calendar Empty Notifications & 12B · Notification Media & Avatar Layouts
        const calEmpty = readCapture(out, "panel-calendar", "cal-empty");
        expect(treeNode(calEmpty.tree, "cal-notif-empty").boundsLogical).toBeDefined();
        expect(calEmpty.tree.nodes.some((node) => node.text === "All caught up")).toBe(true);

        const calMedia12b = readCapture(out, "panel-calendar", "cal-notif-media-12b");
        // Form A (Discord 128x128 square avatar + XDG app icon): avatar in leading 36x36 slot + 16x16 circular badge, no bottom preview.
        const discordAvatar = treeNode(calMedia12b.tree, "cal-notif-avatar-201").boundsLogical!;
        expect([Math.round(discordAvatar.width), Math.round(discordAvatar.height)]).toEqual([
          36, 36,
        ]);
        const discordBadge = treeNode(calMedia12b.tree, "cal-notif-badge-201").boundsLogical!;
        expect([Math.round(discordBadge.width), Math.round(discordBadge.height)]).toEqual([16, 16]);
        expect(
          calMedia12b.tree.nodes.some((node) => node.testId === "cal-notif-preview-201"),
          "Form A renders no bottom attachment block",
        ).toBe(false);
        // Form B (niri 320x180 16:9 screenshot in app_icon): full-width 104px cover banner below body + image icon fallback.
        expect(treeNode(calMedia12b.tree, "cal-notif-fallback-202").boundsLogical).toBeDefined();
        const niriPreview = treeNode(calMedia12b.tree, "cal-notif-preview-202").boundsDevice!;
        expect(niriPreview.width, "Form B wide screenshot spans full card width").toBeGreaterThan(
          300,
        );
        expect(Math.round(niriPreview.height), "Form B history cover height == 104").toBe(104);
        const previewSample = pixel(
          calMedia12b.image,
          Math.round(niriPreview.x + niriPreview.width / 2),
          Math.round(niriPreview.y + 8),
        );
        expect(
          previewSample[2],
          "Form B preview filled edge-to-edge by cover image",
        ).toBeGreaterThan(180);
        // XDG app icon only (Ghostty) & fallback bell (System).
        expect(treeNode(calMedia12b.tree, "cal-notif-avatar-203").boundsLogical).toBeDefined();
        expect(calMedia12b.tree.nodes.some((node) => node.testId === "cal-notif-badge-203")).toBe(
          false,
        );
        expect(treeNode(calMedia12b.tree, "cal-notif-fallback-204").boundsLogical).toBeDefined();

        // Toast Form A (Discord 40x40 avatar + 18x18 circular app badge, no bottom attachment).
        const toastMedia12b = readCapture(out, "notification-toasts", "toast-notif-media-12b");
        const toastAvatar = treeNode(toastMedia12b.tree, "toast-icon-201").boundsLogical!;
        expect([Math.round(toastAvatar.width), Math.round(toastAvatar.height)]).toEqual([40, 40]);
        const toastBadge = treeNode(toastMedia12b.tree, "toast-badge-201").boundsLogical!;
        expect([Math.round(toastBadge.width), Math.round(toastBadge.height)]).toEqual([18, 18]);
        expect(
          toastMedia12b.tree.nodes.some((node) => node.testId === "toast-attachment-201"),
          "Toast Form A omits bottom attachment",
        ).toBe(false);

        // Verify 09E · IME Switcher & Kimpanel
        const imeMenu = readCapture(out, "ime-menu", "ime-menu-09e");
        expect(imeMenu.tree.nodes.some((node) => node.text === "INPUT METHOD")).toBe(true);
        expect(treeNode(imeMenu.tree, "ime-im-pinyin").boundsLogical).toBeDefined();
        const kimpanel09e = readCapture(out, "kimpanel-popup", "kimpanel-09e");
        const kimpanel09eRoot = treeNode(kimpanel09e.tree, "kimpanel-root").boundsLogical!;
        expect(kimpanel09eRoot).toBeDefined();
        expect(treeNode(kimpanel09e.tree, "kimpanel-cand-0").boundsLogical).toBeDefined();
        assertRoundedBlurStrips(
          kimpanel09e.frame.blurRegion,
          kimpanel09eRoot,
          16,
          "kimpanel 09e blurRegion",
        );

        // Verify 18B · Launcher Empty Search
        const launcherEmpty = readCapture(out, "launcher-overlay", "launcher-empty");
        expect(treeNode(launcherEmpty.tree, "launcher-empty").boundsLogical).toBeDefined();
        expect(launcherEmpty.tree.nodes.some((node) => node.text === "No matching apps")).toBe(
          true,
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Background Blur Capability (#91): opt-in theme.backdrop_blur (default off) + 4-tier frosted glass vs Wayland Graceful Solid Fallback",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-blur-cap-",
      );
      try {
        const fixtureLive = join(workspace, "fixture-live.json");
        const fixtureBootOff = join(workspace, "fixture-boot-off.json");
        const fixtureBootOn = join(workspace, "fixture-boot-on.json");
        const scenarioLive = join(workspace, "scenario-live.json");
        const scenarioBoot = join(workspace, "scenario-boot.json");
        const outLive = join(out, "live");
        const outBootOff = join(out, "boot-off");
        const outBootOn = join(out, "boot-on");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
          scale: 1,
        };

        const makeBlurSettings = (backdropBlur: boolean) => ({
          general: { offline_mode: false, log_level: "info" },
          bar: {
            position: "top",
            style: "floating",
            gaps: 14,
            edge_overrides: { top: null, right: null, bottom: null, left: null },
            launcher_enabled: true,
            dock_enabled: true,
            clock_24h: true,
            clock_seconds: false,
          },
          theme: {
            mode: "dark",
            variant: "tonal",
            seed_color: null,
            motion_scheme: "standard",
            backend: "builtin",
            gtk_linking: false,
            backdrop_blur: backdropBlur,
          },
          ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
          polkit: { enabled: true },
          wallpaper: {
            directories: [],
            fit: "cover",
            sync_theme: true,
            slideshow_seconds: 300,
          },
          pre_action_fade_seconds: 0,
          configured_plugins: [],
        });

        const baseBlurTopics = (backdropBlur: boolean) => ({
          "wayland.outputs": {
            capability: "connected",
            outputs: [
              {
                output_instance_id: 1,
                name: "DP-1",
                description: "Main",
                make: "Test",
                model: "1280x720",
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                mode_width: 1280,
                mode_height: 720,
                refresh_mhz: 60000,
                scale: 1,
                physical_width_mm: null,
                physical_height_mm: null,
              },
            ],
          },
          "wayland.workspaces": {
            capability: "connected",
            groups: [{ group_id: 1, output_instance_ids: [1] }],
            workspaces: [
              {
                workspace_id: 1,
                group_id: 1,
                name: "1",
                id_str: "1",
                coordinates: [1],
                active: true,
                urgent: false,
                hidden: false,
                capabilities: ["activate"],
              },
              {
                workspace_id: 2,
                group_id: 1,
                name: "2",
                id_str: "2",
                coordinates: [2],
                active: false,
                urgent: false,
                hidden: false,
                capabilities: ["activate"],
              },
            ],
          },
          "wayland.windows": {
            capability: "connected",
            windows: [
              {
                window_id: 10,
                app_id: "org.example.editor",
                title: "Glass Material Ladder",
                activated: true,
                minimized: false,
                maximized: false,
                fullscreen: false,
                output_instance_ids: [1],
              },
            ],
          },
          "desktop.apps": {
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
          },
          settings: makeBlurSettings(backdropBlur),
        });

        // 1. Default profile (backgroundBlur=false) + default theme.backdrop_blur=false:
        //    solid -> compositor advertises blur (still solid + blurRegion='none' while opt-in is off)
        //    -> user enables toggle (live 4-tier glass + rounded blurRegion)
        //    -> compositor withdraws blur (solid fallback)
        //    -> compositor re-advertises blur + user disables toggle (solid + blurRegion='none').
        const liveTimeline = createVirtualTimeline();
        liveTimeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        liveTimeline.advance("daemon-events", 30);
        liveTimeline.step({ id: "ready", op: "settle" });
        liveTimeline.step({
          id: "keep-dock-revealed",
          op: "pointer.move",
          target: { surface: "dock-dp-1", testId: "dock-root-DP-1" },
        });
        const wallpaperListAtMs = liveTimeline.after(20);
        liveTimeline.step({
          id: "open-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        liveTimeline.advance("settings-open-settle", 50);

        const sampleSurfaceAlpha = (
          barCap: ReturnType<typeof readCapture>,
          dockCap: ReturnType<typeof readCapture>,
          qsCap: ReturnType<typeof readCapture>,
          settingsCap: ReturnType<typeof readCapture>,
        ) => {
          // Sample unobstructed background padding pixels on each tier:
          // - Dock (Tier C, 42%): top interior padding of dock capsule
          // - Floating Bar (Mid, 56%): interior fill of bar-workspaces island
          // - Quick Settings Popover (Tier B, 78%): top padding of panel-root-quick-settings inside border
          // - Settings Window (Level 3, 100%): top-left toplevel corner
          const dockBox = treeNode(dockCap.tree, "dock-root-DP-1").boundsDevice!;
          const barBox = treeNode(barCap.tree, "bar-clock").boundsDevice!;
          const qsBox = treeNode(qsCap.tree, "panel-root-quick-settings").boundsDevice!;
          return {
            dockAlpha: pixel(
              dockCap.image,
              Math.round(dockBox.x + dockBox.width / 2),
              Math.round(dockBox.y + 4),
            )[3]!,
            barAlpha: pixel(
              barCap.image,
              Math.round(barBox.x + barBox.width / 2),
              Math.round(barBox.y + 3),
            )[3]!,
            qsAlpha: pixel(
              qsCap.image,
              Math.round(qsBox.x + qsBox.width / 2),
              Math.round(qsBox.y + 5),
            )[3]!,
            settingsAlpha: pixel(settingsCap.image, 10, 10)[3]!,
          };
        };
        liveTimeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        liveTimeline.advance("open-settle", 420);
        liveTimeline.step({
          id: "capture-bar-solid",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-solid",
        });
        liveTimeline.step({
          id: "capture-dock-solid",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-solid",
        });
        liveTimeline.step({
          id: "capture-qs-solid",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-solid",
        });
        liveTimeline.step({
          id: "capture-settings-solid",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-solid",
        });

        liveTimeline.step({ id: "enable-blur", op: "setBackgroundBlurSupported", supported: true });
        liveTimeline.advance("default-off-settle", 150);
        liveTimeline.step({
          id: "capture-bar-default-off",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-default-off",
        });
        liveTimeline.step({
          id: "capture-dock-default-off",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-default-off",
        });
        liveTimeline.step({
          id: "capture-qs-default-off",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-default-off",
        });
        liveTimeline.step({
          id: "capture-settings-default-off",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-default-off",
        });

        liveTimeline.step({
          id: "scroll-settings-to-blur",
          op: "wheel",
          target: { surface: "settings-window", testId: "settings-appearance-pane" },
          delta: { x: 0, y: 300, unit: "pixels" },
        });
        liveTimeline.advance("scroll-settle", 40);
        const enableBlurPatchAtMs = liveTimeline.after(15);
        const enableBlurTopicAtMs = liveTimeline.after(20);
        liveTimeline.step({
          id: "toggle-backdrop-blur-on",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-backdrop-blur-toggle" },
          button: "primary",
        });
        liveTimeline.advance("glass-settle", 180);
        liveTimeline.step({
          id: "capture-bar-glass",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-glass",
        });
        liveTimeline.step({
          id: "capture-dock-glass",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-glass",
        });
        liveTimeline.step({
          id: "capture-qs-glass",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-glass",
        });
        liveTimeline.step({
          id: "capture-settings-glass",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-glass",
        });

        liveTimeline.step({
          id: "disable-blur",
          op: "setBackgroundBlurSupported",
          supported: false,
        });
        liveTimeline.advance("fallback-settle", 150);
        liveTimeline.step({
          id: "capture-bar-fallback",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-fallback",
        });
        liveTimeline.step({
          id: "capture-dock-fallback",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-fallback",
        });
        liveTimeline.step({
          id: "capture-qs-fallback",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-fallback",
        });
        liveTimeline.step({
          id: "capture-settings-fallback",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-fallback",
        });

        liveTimeline.step({
          id: "reenable-blur",
          op: "setBackgroundBlurSupported",
          supported: true,
        });
        liveTimeline.advance("reenable-settle", 60);
        const disableBlurPatchAtMs = liveTimeline.after(15);
        const disableBlurTopicAtMs = liveTimeline.after(20);
        liveTimeline.step({
          id: "toggle-backdrop-blur-off",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-backdrop-blur-toggle" },
          button: "primary",
        });
        liveTimeline.advance("toggle-off-settle", 180);
        liveTimeline.step({
          id: "capture-bar-toggled-off",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-toggled-off",
        });
        liveTimeline.step({
          id: "capture-dock-toggled-off",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-toggled-off",
        });
        liveTimeline.step({
          id: "capture-qs-toggled-off",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-toggled-off",
        });
        liveTimeline.step({
          id: "capture-settings-toggled-off",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-toggled-off",
        });

        writeFileSync(
          fixtureLive,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-blur-cap-live",
              initialTopics: baseBlurTopics(false),
              topicUpdates: [
                {
                  atMs: enableBlurTopicAtMs,
                  topic: "settings",
                  revision: 2,
                  data: makeBlurSettings(true),
                },
                {
                  atMs: disableBlurTopicAtMs,
                  topic: "settings",
                  revision: 3,
                  data: makeBlurSettings(false),
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: wallpaperListAtMs,
                  result: { total: 0, items: [] },
                },
                {
                  socket: "host",
                  id: 3,
                  name: "settings.patch",
                  payload: { theme: { backdrop_blur: true } },
                  atMs: enableBlurPatchAtMs,
                },
                {
                  socket: "host",
                  id: 4,
                  name: "settings.patch",
                  payload: { theme: { backdrop_blur: false } },
                  atMs: disableBlurPatchAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenarioLive,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-blur-cap-live",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
                "input.wheel",
              ],
              steps: liveTimeline.steps,
            },
            null,
            2,
          ),
        );

        const liveResult = runPreview(published.dist, fixtureLive, scenarioLive, outLive);
        expectCleanPreview(liveResult, 20, 0);

        const barSolidCap = readCapture(outLive, "bar-dp-1", "bar-solid");
        const dockSolidCap = readCapture(outLive, "dock-dp-1", "dock-solid");
        const qsSolidCap = readCapture(outLive, "panel-quick-settings", "qs-solid");
        const settingsSolidCap = readCapture(outLive, "settings-window", "settings-solid");
        const solid = sampleSurfaceAlpha(barSolidCap, dockSolidCap, qsSolidCap, settingsSolidCap);
        expect(solid.dockAlpha, "solid fallback Dock must be 100% opaque").toBe(255);
        expect(solid.barAlpha, "solid fallback Floating Bar must be 100% opaque").toBe(255);
        expect(solid.qsAlpha, "solid fallback Popover must be 100% opaque").toBe(255);
        expect(solid.settingsAlpha, "Settings Window must be 100% opaque").toBe(255);
        expect(barSolidCap.frame.blurRegion, "default off bar blurRegion='none'").toBe("none");
        expect(dockSolidCap.frame.blurRegion, "default off dock blurRegion='none'").toBe("none");
        expect(qsSolidCap.frame.blurRegion, "default off qs blurRegion='none'").toBe("none");
        expect(treeNode(settingsSolidCap.tree, "settings-blur-protocol").text).toBe(
          "None (solid fallback)",
        );

        const barDefaultOffCap = readCapture(outLive, "bar-dp-1", "bar-default-off");
        const dockDefaultOffCap = readCapture(outLive, "dock-dp-1", "dock-default-off");
        const qsDefaultOffCap = readCapture(outLive, "panel-quick-settings", "qs-default-off");
        const settingsDefaultOffCap = readCapture(
          outLive,
          "settings-window",
          "settings-default-off",
        );
        const defaultOff = sampleSurfaceAlpha(
          barDefaultOffCap,
          dockDefaultOffCap,
          qsDefaultOffCap,
          settingsDefaultOffCap,
        );
        expect(
          ["ext_background_effect_v1 (region)", "Advertised (protocol unknown)"],
          "AppearancePane reports live compositor blur protocol even while toggle is off",
        ).toContain(treeNode(settingsDefaultOffCap.tree, "settings-blur-protocol").text);
        expect(defaultOff.dockAlpha, "default-off Dock stays 100% solid").toBe(255);
        expect(defaultOff.barAlpha, "default-off Floating Bar stays 100% solid").toBe(255);
        expect(defaultOff.qsAlpha, "default-off Popover stays 100% solid").toBe(255);
        expect(barDefaultOffCap.frame.blurRegion, "default-off bar keeps blurRegion='none'").toBe(
          "none",
        );
        expect(dockDefaultOffCap.frame.blurRegion, "default-off dock keeps blurRegion='none'").toBe(
          "none",
        );
        expect(qsDefaultOffCap.frame.blurRegion, "default-off qs keeps blurRegion='none'").toBe(
          "none",
        );

        const barGlassCap = readCapture(outLive, "bar-dp-1", "bar-glass");
        const dockGlassCap = readCapture(outLive, "dock-dp-1", "dock-glass");
        const qsGlassCap = readCapture(outLive, "panel-quick-settings", "qs-glass");
        const settingsGlassCap = readCapture(outLive, "settings-window", "settings-glass");
        const glass = sampleSurfaceAlpha(barGlassCap, dockGlassCap, qsGlassCap, settingsGlassCap);
        expect(
          ["ext_background_effect_v1 (region)", "Advertised (protocol unknown)"],
          "AppearancePane truthfully reports live blur protocol",
        ).toContain(treeNode(settingsGlassCap.tree, "settings-blur-protocol").text);
        expect(glass.dockAlpha, "glass Dock Tier C (42%) translucent").toBeGreaterThanOrEqual(85);
        expect(glass.dockAlpha, "glass Dock Tier C (42%) translucent").toBeLessThanOrEqual(145);
        expect(glass.barAlpha, "glass Floating Bar (56%) translucent").toBeGreaterThanOrEqual(125);
        expect(glass.barAlpha, "glass Floating Bar (56%) translucent").toBeLessThanOrEqual(185);
        expect(glass.qsAlpha, "glass Popover Tier B (78%) translucent").toBeGreaterThanOrEqual(180);
        expect(glass.qsAlpha, "glass Popover Tier B (78%) translucent").toBeLessThanOrEqual(235);
        expect(glass.dockAlpha, "4-tier ladder: Dock glassier than Floating Bar").toBeLessThan(
          glass.barAlpha,
        );
        expect(glass.barAlpha, "4-tier ladder: Floating Bar glassier than Popover").toBeLessThan(
          glass.qsAlpha,
        );
        expect(glass.qsAlpha, "4-tier ladder: Popover glassier than Settings").toBeLessThan(
          glass.settingsAlpha,
        );
        expect(
          glass.settingsAlpha,
          "Level 3 Settings Window remains 100% solid in glass mode",
        ).toBe(255);
        expect(
          Array.isArray(barGlassCap.frame.blurRegion),
          "enabled floating bar publishes blurRegion strips",
        ).toBe(true);
        assertRoundedBlurStrips(
          dockGlassCap.frame.blurRegion,
          treeNode(dockGlassCap.tree, "dock-root-DP-1").boundsLogical!,
          22,
          "enabled dock blurRegion",
        );
        assertRoundedBlurStrips(
          qsGlassCap.frame.blurRegion,
          qsGlassCap.frame.windowGeometry!,
          22,
          "enabled qs blurRegion",
        );

        const settingsFallbackCap = readCapture(outLive, "settings-window", "settings-fallback");
        const fallback = sampleSurfaceAlpha(
          readCapture(outLive, "bar-dp-1", "bar-fallback"),
          readCapture(outLive, "dock-dp-1", "dock-fallback"),
          readCapture(outLive, "panel-quick-settings", "qs-fallback"),
          settingsFallbackCap,
        );
        expect(treeNode(settingsFallbackCap.tree, "settings-blur-protocol").text).toBe(
          "None (solid fallback)",
        );
        expect(fallback.dockAlpha, "withdrawn blur Dock returns to 100% solid").toBe(255);
        expect(fallback.barAlpha, "withdrawn blur Floating Bar returns to 100% solid").toBe(255);
        expect(fallback.qsAlpha, "withdrawn blur Popover returns to 100% solid").toBe(255);

        const barToggledOffCap = readCapture(outLive, "bar-dp-1", "bar-toggled-off");
        const dockToggledOffCap = readCapture(outLive, "dock-dp-1", "dock-toggled-off");
        const qsToggledOffCap = readCapture(outLive, "panel-quick-settings", "qs-toggled-off");
        const settingsToggledOffCap = readCapture(
          outLive,
          "settings-window",
          "settings-toggled-off",
        );
        const toggledOff = sampleSurfaceAlpha(
          barToggledOffCap,
          dockToggledOffCap,
          qsToggledOffCap,
          settingsToggledOffCap,
        );
        expect(toggledOff.dockAlpha, "toggled-off Dock returns to 100% solid").toBe(255);
        expect(toggledOff.barAlpha, "toggled-off Floating Bar returns to 100% solid").toBe(255);
        expect(toggledOff.qsAlpha, "toggled-off Popover returns to 100% solid").toBe(255);
        expect(barToggledOffCap.frame.blurRegion, "toggled-off bar clears blurRegion").toBe("none");
        expect(dockToggledOffCap.frame.blurRegion, "toggled-off dock clears blurRegion").toBe(
          "none",
        );
        expect(qsToggledOffCap.frame.blurRegion, "toggled-off qs clears blurRegion").toBe("none");

        // 2. Profile with backgroundBlur: true:
        //    - default theme.backdrop_blur=false stays 100% solid with blurRegion='none'
        //    - opt-in theme.backdrop_blur=true starts directly in 4-tier frosted glass mode.
        const baseProfilePath = join(shellDir, "preview/profile.json");
        const baseProfile = JSON.parse(readFileSync(baseProfilePath, "utf8")) as {
          readonly fonts: { readonly manifest: string; readonly [k: string]: unknown };
          readonly [k: string]: unknown;
        };
        const manifestAbs = resolve(dirname(baseProfilePath), baseProfile.fonts.manifest);
        const blurProfilePath = join(workspace, "profile-blur.json");
        writeFileSync(
          blurProfilePath,
          JSON.stringify(
            {
              ...baseProfile,
              backgroundBlur: true,
              fonts: { ...baseProfile.fonts, manifest: relative(workspace, manifestAbs) },
            },
            null,
            2,
          ),
        );

        const bootTimeline = createVirtualTimeline();
        bootTimeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        bootTimeline.advance("daemon-events", 30);
        bootTimeline.step({ id: "ready", op: "settle" });
        bootTimeline.step({
          id: "keep-dock-revealed",
          op: "pointer.move",
          target: { surface: "dock-dp-1", testId: "dock-root-DP-1" },
        });
        const bootWallpaperListAtMs = bootTimeline.after(20);
        bootTimeline.step({
          id: "open-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        bootTimeline.advance("settings-open-settle", 50);
        bootTimeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        bootTimeline.advance("open-settle", 420);
        bootTimeline.step({
          id: "capture-bar-boot",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-boot",
        });
        bootTimeline.step({
          id: "capture-dock-boot",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-boot",
        });
        bootTimeline.step({
          id: "capture-qs-boot",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-boot",
        });
        bootTimeline.step({
          id: "capture-settings-boot",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-boot",
        });

        for (const [path, id, enabled] of [
          [fixtureBootOff, "z-shell-design-blur-cap-boot-off", false],
          [fixtureBootOn, "z-shell-design-blur-cap-boot-on", true],
        ] as const) {
          writeFileSync(
            path,
            JSON.stringify(
              buildShellPreviewFixture({
                id,
                initialTopics: baseBlurTopics(enabled),
                commands: [
                  {
                    id: 26,
                    name: "wallpaper.list",
                    payload: { offset: 0, limit: 16 },
                    atMs: bootWallpaperListAtMs,
                    result: { total: 0, items: [] },
                  },
                ],
              }),
              null,
              2,
            ),
          );
        }

        writeFileSync(
          scenarioBoot,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-blur-cap-boot",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: bootTimeline.steps,
            },
            null,
            2,
          ),
        );

        const bootOffResult = runPreview(published.dist, fixtureBootOff, scenarioBoot, outBootOff, {
          profile: blurProfilePath,
        });
        expectCleanPreview(bootOffResult, 4, 0);
        const barBootOffCap = readCapture(outBootOff, "bar-dp-1", "bar-boot");
        const dockBootOffCap = readCapture(outBootOff, "dock-dp-1", "dock-boot");
        const qsBootOffCap = readCapture(outBootOff, "panel-quick-settings", "qs-boot");
        const settingsBootOffCap = readCapture(outBootOff, "settings-window", "settings-boot");
        const bootOff = sampleSurfaceAlpha(
          barBootOffCap,
          dockBootOffCap,
          qsBootOffCap,
          settingsBootOffCap,
        );
        expect(
          ["ext_background_effect_v1 (region)", "Advertised (protocol unknown)"],
          "profile backgroundBlur=true with backdrop_blur=false still reports compositor protocol",
        ).toContain(treeNode(settingsBootOffCap.tree, "settings-blur-protocol").text);
        expect(bootOff.dockAlpha, "boot default-off Dock stays 100% solid").toBe(255);
        expect(bootOff.barAlpha, "boot default-off Floating Bar stays 100% solid").toBe(255);
        expect(bootOff.qsAlpha, "boot default-off Popover stays 100% solid").toBe(255);
        expect(barBootOffCap.frame.blurRegion, "boot default-off bar blurRegion='none'").toBe(
          "none",
        );
        expect(dockBootOffCap.frame.blurRegion, "boot default-off dock blurRegion='none'").toBe(
          "none",
        );
        expect(qsBootOffCap.frame.blurRegion, "boot default-off qs blurRegion='none'").toBe("none");

        const bootOnResult = runPreview(published.dist, fixtureBootOn, scenarioBoot, outBootOn, {
          profile: blurProfilePath,
        });
        expectCleanPreview(bootOnResult, 4, 0);
        const barBootOnCap = readCapture(outBootOn, "bar-dp-1", "bar-boot");
        const dockBootOnCap = readCapture(outBootOn, "dock-dp-1", "dock-boot");
        const qsBootOnCap = readCapture(outBootOn, "panel-quick-settings", "qs-boot");
        const settingsBootOnCap = readCapture(outBootOn, "settings-window", "settings-boot");
        const bootGlass = sampleSurfaceAlpha(
          barBootOnCap,
          dockBootOnCap,
          qsBootOnCap,
          settingsBootOnCap,
        );
        expect(
          ["ext_background_effect_v1 (region)", "Advertised (protocol unknown)"],
          "profile backgroundBlur=true truthfully reports blur protocol",
        ).toContain(treeNode(settingsBootOnCap.tree, "settings-blur-protocol").text);
        expect(
          bootGlass.dockAlpha,
          "profile backgroundBlur=true + backdrop_blur=true boots Dock into glass",
        ).toBeLessThan(bootGlass.barAlpha);
        expect(
          bootGlass.barAlpha,
          "profile backgroundBlur=true + backdrop_blur=true boots Bar glassier than Popover",
        ).toBeLessThan(bootGlass.qsAlpha);
        expect(
          bootGlass.qsAlpha,
          "profile backgroundBlur=true + backdrop_blur=true boots Popover glassier than Settings",
        ).toBeLessThan(bootGlass.settingsAlpha);
        expect(
          bootGlass.settingsAlpha,
          "profile backgroundBlur=true keeps Settings 100% solid",
        ).toBe(255);
        expect(
          Array.isArray(barBootOnCap.frame.blurRegion),
          "boot opt-in bar publishes blurRegion strips",
        ).toBe(true);
        assertRoundedBlurStrips(
          dockBootOnCap.frame.blurRegion,
          treeNode(dockBootOnCap.tree, "dock-root-DP-1").boundsLogical!,
          22,
          "boot opt-in dock blurRegion",
        );
        assertRoundedBlurStrips(
          qsBootOnCap.frame.blurRegion,
          qsBootOnCap.frame.windowGeometry!,
          22,
          "boot opt-in qs blurRegion",
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Hover Atlas: M3InteractiveCard Full-Card Hover vs Isolated Secondary Controls & Representative Hover States",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-hover-atlas-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const catalogItems = [
          {
            id: "wp-1",
            name: "glacier-studio.png",
            source_path: "/home/hewel/Pictures/Wallpapers/glacier-studio.png",
            width: 2560,
            height: 1440,
            thumbnail: null,
          },
          {
            id: "wp-2",
            name: "alpine-fog.png",
            source_path: "/home/hewel/Pictures/Wallpapers/alpine-fog.png",
            width: 2560,
            height: 1440,
            thumbnail: null,
          },
          {
            id: "wp-3",
            name: "pine-moon.png",
            source_path: "/home/hewel/Pictures/Wallpapers/pine-moon.png",
            width: 2560,
            height: 1440,
            thumbnail: null,
          },
        ];

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // 1. StatusBar floating island hover & Dock icon hover
        timeline.step({
          id: "capture-bar-rest",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-rest",
        });
        timeline.step({
          id: "hover-bar-clock",
          op: "pointer.move",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
        });
        timeline.advance("bar-clock-hover-settle", 150);
        timeline.step({
          id: "capture-bar-clock-hover",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-clock-hover",
        });

        // Reveal dock via far-left launcher button so browser icon on the right is strictly at rest.
        timeline.step({
          id: "reveal-dock-rest",
          op: "pointer.move",
          target: { surface: "dock-dp-1", testId: "dock-launcher" },
        });
        timeline.advance("dock-reveal-settle", 420);
        timeline.step({
          id: "capture-dock-rest",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-rest",
        });
        timeline.step({
          id: "hover-dock-app",
          op: "pointer.move",
          target: { surface: "dock-dp-1", testId: "dock-app-org.example.browser" },
        });
        timeline.advance("dock-app-hover-settle", 180);
        timeline.step({
          id: "capture-dock-app-hover",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-app-hover",
        });

        // 2. CalendarPanel: open notification (#1) full-card body hover vs × dismiss, plus archived (#2, actions: []) read-only body hover (0 diff) vs × dismiss
        timeline.step({
          id: "open-cal",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("cal-open-settle", 400);
        timeline.step({
          id: "capture-cal-rest",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-rest",
        });
        timeline.step({
          id: "hover-cal-card-body",
          op: "pointer.move",
          target: { surface: "panel-calendar", testId: "cal-notif-default-1" },
        });
        timeline.advance("cal-body-hover-settle", 150);
        timeline.step({
          id: "capture-cal-card-hover",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-card-hover",
        });
        timeline.step({
          id: "hover-cal-dismiss",
          op: "pointer.move",
          target: { surface: "panel-calendar", testId: "cal-notif-dismiss-1" },
        });
        timeline.advance("cal-dismiss-hover-settle", 150);
        timeline.step({
          id: "capture-cal-dismiss-hover",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-dismiss-hover",
        });
        timeline.step({
          id: "hover-cal-archived-body",
          op: "pointer.move",
          target: { surface: "panel-calendar", testId: "cal-notif-leading-2" },
        });
        timeline.advance("cal-archived-hover-settle", 150);
        timeline.step({
          id: "capture-cal-archived-hover",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-archived-hover",
        });
        timeline.step({
          id: "hover-cal-archived-dismiss",
          op: "pointer.move",
          target: { surface: "panel-calendar", testId: "cal-notif-dismiss-2" },
        });
        timeline.advance("cal-archived-dismiss-settle", 150);
        timeline.step({
          id: "capture-cal-archived-dismiss",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-archived-dismiss",
        });

        // 3. ClipboardPanel: entry body hover vs Pin / Forget hover
        timeline.step({
          id: "open-clipboard",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "clipboard"], reply: { text: '{"activePanel":"clipboard"}' } },
        });
        timeline.advance("clip-open-settle", 400);
        timeline.step({
          id: "capture-clip-rest",
          op: "capture",
          surface: "clipboard-overlay",
          captureId: "clip-rest",
        });
        timeline.step({
          id: "hover-clip-body",
          op: "pointer.move",
          target: { surface: "clipboard-overlay", testId: "clip-copy-101" },
        });
        timeline.advance("clip-body-hover-settle", 150);
        timeline.step({
          id: "capture-clip-body-hover",
          op: "capture",
          surface: "clipboard-overlay",
          captureId: "clip-body-hover",
        });
        timeline.step({
          id: "hover-clip-pin",
          op: "pointer.move",
          target: { surface: "clipboard-overlay", testId: "clip-pin-101" },
        });
        timeline.advance("clip-pin-hover-settle", 150);
        timeline.step({
          id: "capture-clip-pin-hover",
          op: "capture",
          surface: "clipboard-overlay",
          captureId: "clip-pin-hover",
        });
        timeline.step({
          id: "hover-clip-forget",
          op: "pointer.move",
          target: { surface: "clipboard-overlay", testId: "clip-forget-101" },
        });
        timeline.advance("clip-forget-hover-settle", 150);
        timeline.step({
          id: "capture-clip-forget-hover",
          op: "capture",
          surface: "clipboard-overlay",
          captureId: "clip-forget-hover",
        });

        // 4. QuickSettings: SplitTile left half hover vs right > arrow hover
        timeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-open-settle", 450);
        timeline.step({
          id: "capture-qs-rest",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-rest",
        });
        timeline.step({
          id: "hover-qs-split-left",
          op: "pointer.move",
          target: { surface: "panel-quick-settings", testId: "qs-tile-wifi" },
        });
        timeline.advance("qs-left-hover-settle", 150);
        timeline.step({
          id: "capture-qs-split-left",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-split-left-hover",
        });
        timeline.step({
          id: "hover-qs-split-right",
          op: "pointer.move",
          target: { surface: "panel-quick-settings", testId: "qs-open-wifi" },
        });
        timeline.advance("qs-right-hover-settle", 150);
        timeline.step({
          id: "capture-qs-split-right",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-split-right-hover",
        });

        // 5. MediaPanel: output sink chip hover, Play/Pause hover, unseekable progress bar hover (0 diff)
        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-open-settle", 400);
        timeline.step({
          id: "capture-media-rest",
          op: "capture",
          surface: "panel-media",
          captureId: "media-rest",
        });
        timeline.step({
          id: "hover-media-sink",
          op: "pointer.move",
          target: { surface: "panel-media", testId: "media-sink-toggle" },
        });
        timeline.advance("media-sink-hover-settle", 150);
        timeline.step({
          id: "capture-media-sink-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-sink-hover",
        });
        timeline.step({
          id: "hover-media-play",
          op: "pointer.move",
          target: { surface: "panel-media", testId: "media-play-pause" },
        });
        timeline.advance("media-play-hover-settle", 150);
        timeline.step({
          id: "capture-media-play-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-play-hover",
        });
        timeline.step({
          id: "hover-media-progress",
          op: "pointer.move",
          target: { surface: "panel-media", testId: "media-progress" },
        });
        timeline.advance("media-progress-hover-settle", 150);
        timeline.step({
          id: "capture-media-progress-hover",
          op: "capture",
          surface: "panel-media",
          captureId: "media-progress-hover",
        });

        // 6. Settings — IdlePane: rule row body hover vs right M3Switch hover
        timeline.step({
          id: "open-settings-idle",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "idle"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}' },
          },
        });
        timeline.advance("idle-open-settle", 400);
        timeline.step({
          id: "capture-idle-rest",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-rest",
        });
        timeline.step({
          id: "hover-idle-rule",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-idle-rule-dpms" },
        });
        timeline.advance("idle-rule-hover-settle", 150);
        timeline.step({
          id: "capture-idle-rule-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-rule-hover",
        });
        timeline.step({
          id: "hover-idle-switch",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-idle-switch-dpms" },
        });
        timeline.advance("idle-switch-hover-settle", 150);
        timeline.step({
          id: "capture-idle-switch-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-switch-hover",
        });

        // 7. Settings — AppearancePane: sidebar nav item, M3SegmentedControl item, wallpaper thumbnail
        const wpListAtMs = timeline.after(20);
        timeline.step({
          id: "open-settings-appearance",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        timeline.advance("appearance-open-settle", 400);
        timeline.step({
          id: "capture-settings-app-rest",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-app-rest",
        });
        timeline.step({
          id: "hover-settings-nav",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-nav-bar" },
        });
        timeline.advance("settings-nav-hover-settle", 150);
        timeline.step({
          id: "capture-settings-nav-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-nav-hover",
        });
        timeline.step({
          id: "hover-settings-seg",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-motion-expressive" },
        });
        timeline.advance("settings-seg-hover-settle", 150);
        timeline.step({
          id: "capture-settings-seg-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-seg-hover",
        });
        timeline.step({
          id: "hover-settings-wp",
          op: "pointer.move",
          target: { surface: "settings-window", testId: "settings-wp-wp-2" },
        });
        timeline.advance("settings-wp-hover-settle", 150);
        timeline.step({
          id: "capture-settings-wp-hover",
          op: "capture",
          surface: "settings-window",
          captureId: "settings-wp-hover",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-hover-atlas",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Hover Atlas Display",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "1",
                      id_str: "1",
                      coordinates: [1],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "2",
                      id_str: "2",
                      coordinates: [2],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "wayland.windows": {
                  capability: "connected",
                  windows: [
                    {
                      window_id: 10,
                      app_id: "org.example.editor",
                      title: "z-shell — Editor",
                      activated: true,
                      minimized: false,
                      maximized: false,
                      fullscreen: false,
                      output_instance_ids: [1],
                    },
                  ],
                },
                "desktop.apps": {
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
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  popups: [],
                  history: [
                    {
                      id: 1,
                      revision: 1,
                      app_name: "Ghostty",
                      summary: "Build completed",
                      body: "z-shell-ui compiled cleanly in 4.2s",
                      icon: null,
                      attachment: null,
                      actions: [
                        { key: "default", label: "" },
                        { key: "open", label: "Open" },
                      ],
                      urgency: 1,
                    },
                    {
                      id: 2,
                      revision: 1,
                      app_name: "System",
                      summary: "Snapshot synced",
                      body: "No default action card",
                      icon: null,
                      attachment: null,
                      actions: [],
                      urgency: 1,
                    },
                  ],
                },
                clipboard: {
                  persistence: { mode: "encrypted" },
                  transport: { status: "ready" },
                  locked: "unlocked",
                  entry_count: 2,
                  entries: [
                    {
                      id: 101,
                      kind: "text",
                      mime: "text/plain",
                      preview: "https://github.com/ariakit/ariakit",
                      pinned: false,
                      byte_len: 34,
                      dimensions: null,
                      media: null,
                    },
                    {
                      id: 102,
                      kind: "text",
                      mime: "text/plain",
                      preview: "Wallpaper",
                      pinned: true,
                      byte_len: 9,
                      dimensions: null,
                      media: null,
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "jellypilot",
                  any_playing: false,
                  cover: null,
                  players: [
                    {
                      id: "jellypilot",
                      identity: "JellyPilot",
                      playback_status: "paused",
                      position_us: 60_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: false,
                      },
                      metadata: {
                        title: "Unseekable Stream",
                        artists: ["Live Radio"],
                        album: "Broadcast",
                        length_us: 180_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  available: true,
                  default_sink: "speakers",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "speakers",
                      description: "Studio Speakers",
                      volume: 0.65,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 2,
                      name: "headphones",
                      description: "WH-1000XM5",
                      volume: 0.45,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                },
                "system.network": {
                  available: true,
                  connectivity: "full",
                  ethernet: [],
                  wifi: {
                    enabled: true,
                    hardware_enabled: true,
                    scanning: false,
                    devices: [
                      {
                        id: "wlan0",
                        interface: "wlan0",
                        active_ap_id: "ap-studio",
                        active_connection: "Studio-5G",
                        access_points: [
                          {
                            id: "ap-studio",
                            ssid: "Studio-5G",
                            strength: 82,
                            secured: true,
                            active: true,
                          },
                        ],
                      },
                    ],
                    profiles: [],
                  },
                },
                "session.idle": {
                  available: true,
                  caffeine: false,
                  service_status: { status: "running" },
                  rules: [
                    {
                      name: "lock",
                      enabled: true,
                      timeout_seconds: 300,
                      locked_timeout_seconds: null,
                      action: "lock",
                      resume_command: null,
                      pre_action_fade_seconds: 2,
                    },
                    {
                      name: "dpms",
                      enabled: true,
                      timeout_seconds: 600,
                      locked_timeout_seconds: 30,
                      action: "screen_off",
                      resume_command: null,
                      pre_action_fade_seconds: 0,
                    },
                  ],
                  active_inhibitors: [],
                },
                wallpaper: {
                  available: true,
                  fit: "cover",
                  sync_theme: true,
                  slideshow_seconds: 0,
                  catalog_count: catalogItems.length,
                  current: {
                    source_path: catalogItems[0]!.source_path,
                    media: null,
                    width: 2560,
                    height: 1440,
                    fit: "cover",
                  },
                  per_output: {
                    "DP-1": {
                      source_path: catalogItems[0]!.source_path,
                      media: null,
                      width: 2560,
                      height: 1440,
                      fit: "cover",
                    },
                  },
                  last_error: null,
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "floating",
                    gaps: 12,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: true,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    motion_scheme: "standard",
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: ["~/Pictures/Wallpapers"],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 0,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
              },
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "jellypilot" },
                  atMs: mediaRefreshAtMs,
                },
                {
                  id: 27,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: wpListAtMs,
                  result: { data: { total: catalogItems.length, items: catalogItems } },
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-hover-atlas",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 27, 0);

        const assertRoundedHoverCorners = (
          beforeImg: ReturnType<typeof readCapture>["image"],
          afterImg: ReturnType<typeof readCapture>["image"],
          bounds: DeviceBounds,
          label: string,
        ) => {
          const x0 = Math.floor(bounds.x);
          const y0 = Math.floor(bounds.y);
          const x1 = Math.ceil(bounds.x + bounds.width) - 1;
          const y1 = Math.ceil(bounds.y + bounds.height) - 1;
          for (const [cornerName, cx, cy] of [
            ["top-left", x0, y0],
            ["top-right", x1, y0],
            ["bottom-left", x0, y1],
            ["bottom-right", x1, y1],
          ] as const) {
            expect(
              pixelChannelDiff(pixel(beforeImg, cx, cy), pixel(afterImg, cx, cy)),
              `${label} rounded outer corner ${cornerName} (${cx},${cy})`,
            ).toBe(0);
          }
        };

        // 1. CalendarPanel: open notification (#1) full-card highlight spans right edge beyond × vs isolated ×,
        //    while archived history (#2, actions: []) card body is read-only (0 hover diff) with isolated × highlight
        const calRest = readCapture(out, "panel-calendar", "cal-rest");
        const calBodyHover = readCapture(out, "panel-calendar", "cal-card-hover");
        const calDismissHover = readCapture(out, "panel-calendar", "cal-dismiss-hover");
        const calArchivedHover = readCapture(out, "panel-calendar", "cal-archived-hover");
        const calArchivedDismissHover = readCapture(out, "panel-calendar", "cal-archived-dismiss");
        const calCard = treeNode(calRest.tree, "cal-notif-1").boundsDevice!;
        const calDismiss = treeNode(calRest.tree, "cal-notif-dismiss-1").boundsDevice!;
        const calArchivedCard = treeNode(calRest.tree, "cal-notif-2").boundsDevice!;
        const calArchivedDismiss = treeNode(calRest.tree, "cal-notif-dismiss-2").boundsDevice!;
        expect(
          treeNode(calRest.tree, "cal-notif-action-1-open").boundsDevice,
          "open notification preserves action button",
        ).toBeDefined();
        expect(
          diffRegionPixels(calRest.image, calBodyHover.image, {
            x: calCard.x + 4,
            y: calCard.y + 18,
            width: 20,
            height: 24,
          }),
          "Calendar open notification card body hover reaches left card edge",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(calRest.image, calBodyHover.image, {
            x: calCard.x + calCard.width - 28,
            y: calCard.y + calCard.height - 28,
            width: 22,
            height: 18,
          }),
          "Calendar open notification card body hover reaches right-bottom edge (no clipped box-in-box before ×)",
        ).toBeGreaterThan(20);
        assertRoundedHoverCorners(calRest.image, calBodyHover.image, calCard, "cal-notif-1");
        expect(
          diffRegionPixels(calRest.image, calDismissHover.image, calDismiss),
          "Calendar × hover highlights × button",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(calRest.image, calDismissHover.image, {
            x: calCard.x + 6,
            y: calCard.y + 10,
            width: 120,
            height: 32,
          }),
          "Calendar × hover produces zero double-highlight on card body",
        ).toBe(0);
        expect(
          calRest.tree.nodes.some((node) => node.testId === "cal-notif-default-2"),
          "archived history omits default card trigger",
        ).toBe(false);
        expect(
          calRest.tree.nodes.some((node) => node.testId?.startsWith("cal-notif-action-2-")),
          "archived history omits action buttons",
        ).toBe(false);
        expect(
          diffRegionPixels(calRest.image, calArchivedHover.image, calArchivedCard),
          "Calendar archived history card body hover produces 0 diff (read-only)",
        ).toBe(0);
        expect(
          diffRegionPixels(calRest.image, calArchivedDismissHover.image, calArchivedDismiss),
          "Calendar archived history × hover highlights × button",
        ).toBeGreaterThan(20);

        // 2. ClipboardPanel: full-card body hover vs isolated Pin & Forget buttons
        const clipRest = readCapture(out, "clipboard-overlay", "clip-rest");
        const clipBodyHover = readCapture(out, "clipboard-overlay", "clip-body-hover");
        const clipPinHover = readCapture(out, "clipboard-overlay", "clip-pin-hover");
        const clipForgetHover = readCapture(out, "clipboard-overlay", "clip-forget-hover");
        const clipCard = treeNode(clipRest.tree, "clip-entry-101").boundsDevice!;
        const clipPin = treeNode(clipRest.tree, "clip-pin-101").boundsDevice!;
        const clipForget = treeNode(clipRest.tree, "clip-forget-101").boundsDevice!;
        expect(
          diffRegionPixels(clipRest.image, clipBodyHover.image, {
            x: clipCard.x + 4,
            y: clipCard.y + 12,
            width: 16,
            height: 24,
          }),
          "Clipboard card body hover reaches left edge behind thumbnail",
        ).toBeGreaterThan(10);
        expect(
          diffRegionPixels(clipRest.image, clipBodyHover.image, {
            x: clipCard.x + clipCard.width - 14,
            y: clipCard.y + 12,
            width: 10,
            height: 24,
          }),
          "Clipboard card body hover reaches right card edge",
        ).toBeGreaterThan(10);
        assertRoundedHoverCorners(clipRest.image, clipBodyHover.image, clipCard, "clip-entry-101");
        expect(
          diffRegionPixels(clipRest.image, clipPinHover.image, clipPin),
          "Clipboard Pin hover highlights Pin",
        ).toBeGreaterThan(15);
        expect(
          diffRegionPixels(clipRest.image, clipPinHover.image, {
            x: clipCard.x + 6,
            y: clipCard.y + 10,
            width: 160,
            height: 28,
          }),
          "Clipboard Pin hover leaves card body unhighlighted",
        ).toBe(0);
        expect(
          diffRegionPixels(clipRest.image, clipForgetHover.image, clipForget),
          "Clipboard Forget hover highlights Forget",
        ).toBeGreaterThan(15);
        expect(
          diffRegionPixels(clipRest.image, clipForgetHover.image, {
            x: clipCard.x + 6,
            y: clipCard.y + 10,
            width: 160,
            height: 28,
          }),
          "Clipboard Forget hover leaves card body unhighlighted",
        ).toBe(0);

        // 3. IdlePane: full-card rule row hover vs isolated right M3Switch hover
        const idleRest = readCapture(out, "settings-window", "idle-rest");
        const idleBodyHover = readCapture(out, "settings-window", "idle-rule-hover");
        const idleSwitchHover = readCapture(out, "settings-window", "idle-switch-hover");
        const idleCard = treeNode(idleRest.tree, "settings-idle-rule-card-dpms").boundsDevice!;
        const idleSwitch = treeNode(idleRest.tree, "settings-idle-switch-dpms").boundsDevice!;
        expect(
          diffRegionPixels(idleRest.image, idleBodyHover.image, {
            x: idleCard.x + 4,
            y: idleCard.y + 12,
            width: 20,
            height: 24,
          }),
          "Idle rule body hover reaches left edge",
        ).toBeGreaterThan(15);
        expect(
          diffRegionPixels(idleRest.image, idleBodyHover.image, {
            x: idleCard.x + idleCard.width - 14,
            y: idleCard.y + 12,
            width: 10,
            height: 24,
          }),
          "Idle rule body hover reaches right edge beyond switch",
        ).toBeGreaterThan(10);
        assertRoundedHoverCorners(
          idleRest.image,
          idleBodyHover.image,
          idleCard,
          "settings-idle-rule-card-dpms",
        );
        expect(
          diffRegionPixels(idleRest.image, idleSwitchHover.image, idleSwitch),
          "Idle switch hover highlights switch",
        ).toBeGreaterThan(10);
        expect(
          diffRegionPixels(idleRest.image, idleSwitchHover.image, {
            x: idleCard.x + 6,
            y: idleCard.y + 10,
            width: 180,
            height: 24,
          }),
          "Idle switch hover leaves rule row body unhighlighted",
        ).toBe(0);

        // 4. QuickSettings SplitTile left half vs right > arrow
        const qsRest = readCapture(out, "panel-quick-settings", "qs-rest");
        const qsLeftHover = readCapture(out, "panel-quick-settings", "qs-split-left-hover");
        const qsRightHover = readCapture(out, "panel-quick-settings", "qs-split-right-hover");
        const qsLeft = treeNode(qsRest.tree, "qs-tile-wifi").boundsDevice!;
        const qsRight = treeNode(qsRest.tree, "qs-open-wifi").boundsDevice!;
        expect(
          diffRegionPixels(qsRest.image, qsLeftHover.image, qsLeft),
          "SplitTile left hover highlights left half",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(qsRest.image, qsLeftHover.image, qsRight),
          "SplitTile left hover does not highlight right >",
        ).toBe(0);
        expect(
          diffRegionPixels(qsRest.image, qsRightHover.image, qsRight),
          "SplitTile right > hover highlights > button",
        ).toBeGreaterThan(10);
        expect(
          diffRegionPixels(qsRest.image, qsRightHover.image, qsLeft),
          "SplitTile right > hover does not highlight left half",
        ).toBe(0);

        // 5. MediaPanel: sink chip, Play/Pause, unseekable progress bar (0 diff)
        const mediaRest = readCapture(out, "panel-media", "media-rest");
        const mediaSinkHover = readCapture(out, "panel-media", "media-sink-hover");
        const mediaPlayHover = readCapture(out, "panel-media", "media-play-hover");
        const mediaProgressHover = readCapture(out, "panel-media", "media-progress-hover");
        expect(
          diffRegionPixels(
            mediaRest.image,
            mediaSinkHover.image,
            treeNode(mediaRest.tree, "media-sink-toggle").boundsDevice!,
          ),
          "Media sink chip hover",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(
            mediaRest.image,
            mediaPlayHover.image,
            treeNode(mediaRest.tree, "media-play-pause").boundsDevice!,
          ),
          "Media play/pause hover",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(
            mediaRest.image,
            mediaProgressHover.image,
            treeNode(mediaRest.tree, "media-progress").boundsDevice!,
          ),
          "Unseekable media progress bar hover == 0 diff",
        ).toBe(0);

        // 6. Settings: sidebar nav, M3SegmentedControl, wallpaper thumbnail
        const appRest = readCapture(out, "settings-window", "settings-app-rest");
        const navHover = readCapture(out, "settings-window", "settings-nav-hover");
        const segHover = readCapture(out, "settings-window", "settings-seg-hover");
        const wpHover = readCapture(out, "settings-window", "settings-wp-hover");
        expect(
          diffRegionPixels(
            appRest.image,
            navHover.image,
            treeNode(appRest.tree, "settings-nav-bar").boundsDevice!,
          ),
          "Settings sidebar nav hover",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(
            appRest.image,
            segHover.image,
            treeNode(appRest.tree, "settings-motion-expressive").boundsDevice!,
          ),
          "Settings M3SegmentedControl hover",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(
            appRest.image,
            wpHover.image,
            treeNode(appRest.tree, "settings-wp-wp-2").boundsDevice!,
          ),
          "Settings wallpaper thumbnail hover",
        ).toBeGreaterThan(20);

        // 7. StatusBar island & Dock icon
        const barRest = readCapture(out, "bar-dp-1", "bar-rest");
        const barClockHover = readCapture(out, "bar-dp-1", "bar-clock-hover");
        expect(
          diffRegionPixels(
            barRest.image,
            barClockHover.image,
            treeNode(barRest.tree, "bar-clock").boundsDevice!,
          ),
          "StatusBar floating island hover",
        ).toBeGreaterThan(20);
        const dockRest = readCapture(out, "dock-dp-1", "dock-rest");
        const dockAppHover = readCapture(out, "dock-dp-1", "dock-app-hover");
        const dockApp = treeNode(dockRest.tree, "dock-app-org.example.browser").boundsDevice!;
        expect(
          diffRegionPixels(dockRest.image, dockAppHover.image, {
            x: Math.max(0, dockApp.x - 10),
            y: Math.max(0, dockApp.y - 12),
            width: dockApp.width + 20,
            height: dockApp.height + 20,
          }),
          "Dock icon hover feedback",
        ).toBeGreaterThan(20);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 12C Top-Right Notification Stack: 3-App Grouped Stream, In-Place +N Collapse -> Expand -> Collapse + Pause Auto-Expiry",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-toast-stack-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const popups6 = [
          {
            id: 301,
            revision: 1,
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "QuickFlash (#mobile)",
            body: "I guess for me, I am really not a fan of how iOS looks and would much rather have one unified look.",
            icon: null,
            attachment: null,
            actions: [{ key: "default", label: "" }],
            urgency: 1,
          },
          {
            id: 302,
            revision: 1,
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "Design Review (#shell)",
            body: "Grouped thread notifications expand inline inside the app card.",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
          {
            id: 303,
            revision: 1,
            app_name: "Discord",
            app_key: "desktop:discord",
            summary: "CI Bot (#builds)",
            body: "Preview build finished in 14s.",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
          {
            id: 304,
            revision: 1,
            app_name: "niri",
            app_key: "desktop:niri",
            summary: "Screenshot captured",
            body: "You can paste the image from the clipboard.",
            icon: null,
            attachment: null,
            actions: [{ key: "open", label: "Open" }],
            urgency: 1,
          },
          {
            id: 305,
            revision: 1,
            app_name: "Ghostty",
            app_key: "desktop:com.mitchellh.ghostty",
            summary: "Approval requested",
            body: "Antigravity CLI is ready for input",
            icon: null,
            attachment: null,
            actions: [{ key: "terminal", label: "Show terminal" }],
            urgency: 1,
          },
          {
            id: 306,
            revision: 1,
            app_name: "System",
            app_key: "name:System",
            summary: "Backup finished",
            body: "Encrypted snapshot synced to remote (4th app retained in Calendar)",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
        ];

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.advance("stack-enter-settle", 450);
        timeline.step({
          id: "capture-collapsed",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-stack-collapsed",
        });

        const pauseTrueAtMs = timeline.after(20);
        timeline.step({
          id: "expand-toast-stack",
          op: "pointer.click",
          target: { surface: "notification-toasts", testId: "toast-group-toggle-301" },
          button: "primary",
        });
        timeline.advance("stack-expand-settle", 450);
        timeline.step({
          id: "capture-expanded",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-stack-expanded",
        });

        const pauseFalseCollapseAtMs = timeline.after(20);
        timeline.step({
          id: "collapse-toast-stack",
          op: "pointer.click",
          target: { surface: "notification-toasts", testId: "toast-group-toggle-301" },
          button: "primary",
        });
        timeline.advance("stack-collapse-settle", 450);
        timeline.step({
          id: "capture-recollapsed",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-stack-recollapsed",
        });
        const clearPopupsAtMs = timeline.after(15);
        timeline.advance("stack-clear-settle", 200);

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-toast-stack",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Toast Stack Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  popups: popups6,
                  history: popups6,
                },
              },
              topicUpdates: [
                {
                  atMs: clearPopupsAtMs,
                  topic: "desktop.notifications",
                  revision: 2,
                  data: { available: true, dnd: false, popups: [], history: popups6 },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "notifications.set-paused",
                  payload: { paused: true },
                  atMs: pauseTrueAtMs,
                },
                {
                  id: 27,
                  name: "notifications.set-paused",
                  payload: { paused: false },
                  atMs: pauseFalseCollapseAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-toast-stack",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 3, 0);

        // 1. Collapsed 3-app stream: Discord (301 head +2 & 2 deck layers), niri (304), Ghostty (305); 4th app (System 306) omitted from live popups; no global footer/header.
        const collapsed = readCapture(out, "notification-toasts", "toast-stack-collapsed");
        expect(treeNode(collapsed.tree, "toast-card-301").boundsLogical).toBeDefined();
        expect(treeNode(collapsed.tree, "toast-group-toggle-301").boundsLogical).toBeDefined();
        expect(treeNode(collapsed.tree, "toast-deck-peek-301").boundsLogical).toBeDefined();
        expect(treeNode(collapsed.tree, "toast-deck-layer-1-301").boundsLogical).toBeDefined();
        expect(treeNode(collapsed.tree, "toast-deck-layer-2-301").boundsLogical).toBeDefined();
        expect(collapsed.tree.nodes.some((node) => node.text === "+2")).toBe(true);
        expect(treeNode(collapsed.tree, "toast-card-304").boundsLogical).toBeDefined();
        expect(treeNode(collapsed.tree, "toast-card-305").boundsLogical).toBeDefined();
        expect(collapsed.tree.nodes.some((node) => node.testId === "toast-card-302")).toBe(false);
        expect(collapsed.tree.nodes.some((node) => node.testId === "toast-card-306")).toBe(false);
        expect(collapsed.tree.nodes.some((node) => node.testId === "toast-more-footer")).toBe(
          false,
        );
        expect(collapsed.tree.nodes.some((node) => node.testId === "toast-expanded-header")).toBe(
          false,
        );

        // 2. Expanded in-place: Discord 301/302/303 + niri 304 + Ghostty 305 visible, System 306 still capped in Calendar.
        const expanded = readCapture(out, "notification-toasts", "toast-stack-expanded");
        expect(expanded.tree.nodes.some((node) => node.testId === "toast-expanded-header")).toBe(
          false,
        );
        expect(treeNode(expanded.tree, "toast-group-toggle-301").boundsLogical).toBeDefined();
        expect(treeNode(expanded.tree, "toast-card-301").boundsLogical).toBeDefined();
        expect(treeNode(expanded.tree, "toast-card-302").boundsLogical).toBeDefined();
        expect(treeNode(expanded.tree, "toast-card-303").boundsLogical).toBeDefined();
        expect(treeNode(expanded.tree, "toast-card-304").boundsLogical).toBeDefined();
        expect(treeNode(expanded.tree, "toast-card-305").boundsLogical).toBeDefined();
        expect(expanded.tree.nodes.some((node) => node.testId === "toast-card-306")).toBe(false);
        expect(expanded.tree.nodes.some((node) => node.testId === "toast-deck-peek-301")).toBe(
          false,
        );
        expect(
          expanded.image.height,
          "expanded LayerSurface grows beyond 456px height",
        ).toBeGreaterThan(456);

        // 3. Re-collapsed state: secondary cards hidden cleanly, deck peeks restored.
        const recollapsed = readCapture(out, "notification-toasts", "toast-stack-recollapsed");
        expect(treeNode(recollapsed.tree, "toast-card-301").boundsLogical).toBeDefined();
        expect(treeNode(recollapsed.tree, "toast-deck-peek-301").boundsLogical).toBeDefined();
        expect(recollapsed.tree.nodes.some((node) => node.testId === "toast-card-302")).toBe(false);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 System Monitor (04C & 22J): Horizontal Trigger, Click Flows, Multi-Monitor, Mutual Exclusion, Single-Instance & Time-Range Curve Switching",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-design-sysmon-");
      const interactiveRoles = new Set([
        "button",
        "switch",
        "slider",
        "menuItem",
        "menuItemCheckBox",
        "menuItemRadio",
        "tab",
        "radio",
      ]);
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const primaryMonitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const secondaryMonitor = {
          id: "HDMI-A-1",
          name: "HDMI-A-1",
          x: 1440,
          y: 0,
          width: 1280,
          height: 720,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({
          id: "outputs",
          op: "monitors.set",
          monitors: [primaryMonitor, secondaryMonitor],
        });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-horizontal",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-sysmon-horizontal",
        });

        // 1. Click bar-sysmon on DP-1 -> opens 04C popover
        timeline.step({
          id: "open-sysmon-dp1",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("sysmon-open-settle", 450);
        timeline.step({
          id: "capture-sysmon-popover",
          op: "capture",
          surface: "panel-system-monitor",
          captureId: "sysmon-popover",
        });

        // 2. Second click on same monitor closes popover
        timeline.step({
          id: "toggle-close-sysmon-dp1",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("sysmon-close-settle", 350);
        timeline.step({
          id: "status-after-second-click",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["status"],
            reply: {
              text: '{"publicStatus":"ready","hostStatus":"ready","themeDark":true,"daemonVersion":"0.1.0-preview","monitors":["DP-1","HDMI-A-1"],"activePanel":null}',
            },
          },
        });

        // 3. Re-open on DP-1 then click bar-sysmon on HDMI-A-1 -> cross-monitor anchor switch (stays open)
        timeline.step({
          id: "reopen-sysmon-dp1",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("sysmon-reopen-settle", 400);
        timeline.step({
          id: "switch-sysmon-hdmi",
          op: "pointer.click",
          target: { surface: "bar-hdmi-a-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("sysmon-hdmi-settle", 400);
        timeline.step({
          id: "capture-sysmon-hdmi",
          op: "capture",
          surface: "panel-system-monitor",
          captureId: "sysmon-popover-hdmi",
        });

        // 4. Panel mutual exclusion: Calendar -> Media -> QuickSettings -> back to System Monitor
        timeline.step({
          id: "mutex-calendar",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("mutex-cal-settle", 350);
        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "mutex-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("mutex-media-settle", 350);
        timeline.step({
          id: "mutex-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("mutex-qs-settle", 350);
        timeline.step({
          id: "mutex-sysmon",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("mutex-sysmon-settle", 400);

        // 5. Open 22J detailed window from 04C header popout button (auto-closes popover)
        timeline.step({
          id: "open-detailed-win",
          op: "pointer.click",
          target: { surface: "panel-system-monitor", testId: "sysmon-popout" },
          button: "primary",
        });
        timeline.advance("win-open-settle", 450);
        timeline.step({
          id: "capture-win-overview",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-overview",
        });

        // 6. Switch time-range segmented control: 60s -> 5m -> 15m (distinct fixture curves -> pixel diff check)
        timeline.step({
          id: "select-5m",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-range-5m" },
          button: "primary",
        });
        timeline.advance("range-5m-settle", 350);
        timeline.step({
          id: "capture-win-5m",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-5m",
        });

        timeline.step({
          id: "select-15m",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-range-15m" },
          button: "primary",
        });
        timeline.advance("range-15m-settle", 350);
        timeline.step({
          id: "capture-win-15m",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-15m",
        });

        // 7. Navigate all 4 dedicated hardware category views
        timeline.step({
          id: "nav-cpu",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-cpu" },
          button: "primary",
        });
        timeline.advance("nav-cpu-settle", 300);
        timeline.step({
          id: "capture-win-cpu",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-cpu",
        });

        timeline.step({
          id: "nav-memory",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-memory" },
          button: "primary",
        });
        timeline.advance("nav-memory-settle", 300);
        timeline.step({
          id: "capture-win-memory",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-memory",
        });

        timeline.step({
          id: "nav-gpu",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-gpu" },
          button: "primary",
        });
        timeline.advance("nav-gpu-settle", 300);
        timeline.step({
          id: "capture-win-gpu",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-gpu",
        });

        timeline.step({
          id: "nav-storage",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-storage" },
          button: "primary",
        });
        timeline.advance("nav-storage-settle", 300);
        timeline.step({
          id: "capture-win-storage",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-storage",
        });

        // 8. Close 22J window and immediately re-open via pop-out icon button -> single-instance lifecycle check
        timeline.step({
          id: "close-win",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-window-close" },
          button: "primary",
        });
        timeline.advance("close-win-settle", 120);
        timeline.step({
          id: "reopen-popover-for-popout",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("reopen-popover-settle", 350);
        timeline.step({
          id: "click-popout-icon",
          op: "pointer.click",
          target: { surface: "panel-system-monitor", testId: "sysmon-popout" },
          button: "primary",
        });
        timeline.advance("reopen-win-settle", 400);
        timeline.step({
          id: "capture-win-reopened",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-reopened",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Primary",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                    {
                      output_instance_id: 2,
                      name: "HDMI-A-1",
                      description: "Secondary",
                      make: "Test",
                      model: "1280x720",
                      x: 1440,
                      y: 0,
                      width: 1280,
                      height: 720,
                      mode_width: 1280,
                      mode_height: 720,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [
                    { group_id: 1, output_instance_ids: [1] },
                    { group_id: 2, output_instance_ids: [2] },
                  ],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "1",
                      id_str: "1",
                      coordinates: [1],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 2,
                      name: "2",
                      id_str: "2",
                      coordinates: [1],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 60_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Ambient Flow",
                        artists: ["Synth"],
                        album: "Focus",
                        length_us: 240_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  availability: "available",
                  default_sink: "speakers",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "speakers",
                      description: "Speakers",
                      volume: 0.6,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                  source_outputs: [],
                },
                "system.power": {
                  available: true,
                  on_ac: false,
                  battery: {
                    percentage: 84,
                    state: "discharging",
                    time_to_empty_seconds: 15_000,
                    time_to_full_seconds: null,
                    energy_rate_watts: 18.4,
                    capacity_percent: 96,
                    charge_cycles: 95,
                  },
                  profiles: {
                    available: true,
                    active_profile: "balanced",
                    profiles: ["performance", "balanced", "power-saver"],
                  },
                },
                "system.telemetry": makeSampleTelemetrySnapshot(),
                settings: {
                  ...makeSampleSettingsSnapshot(),
                  bar: { ...makeSampleSettingsSnapshot().bar, style: "floating" },
                },
              },
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 11, 0);

        // 1. Horizontal bar trigger geometry
        const barCap = readCapture(out, "bar-dp-1", "bar-sysmon-horizontal");
        const barTrigger = treeNode(barCap.tree, "bar-sysmon").boundsLogical!;
        expect(barTrigger.height, "horizontal floating bar-sysmon is 32px tall").toBeCloseTo(32, 0);
        expect(treeNode(barCap.tree, "bar-sysmon-cpu").text).toBe("24%");
        expect(treeNode(barCap.tree, "bar-sysmon-ram").text).toBe("36%");

        // 2. 04C Popover geometry, transparency, shadow bleed, zero-scroll, hit targets >= 24px
        const pop = readCapture(out, "panel-system-monitor", "sysmon-popover");
        const popCard = treeNode(pop.tree, "panel-root-system-monitor").boundsLogical!;
        expect(popCard.width, "04C popover matches 396px standard tier").toBeCloseTo(396, 1);
        expect(maxRowAlpha(pop.image, 0), "04C top shadow bleed fades cleanly").toBeLessThanOrEqual(
          8,
        );
        expect(
          maxColAlpha(pop.image, 0),
          "04C left shadow bleed fades cleanly",
        ).toBeLessThanOrEqual(8);
        expect(pixel(pop.image, 0, 0)[3], "04C transparent popup outer corner").toBe(0);
        const popScroll = treeNode(pop.tree, "panel-system-monitor");
        if (popScroll.scrollMetrics) {
          expect(
            popScroll.scrollMetrics.overflowY,
            "04C popover fits with zero vertical scroll",
          ).toBe(false);
        }
        expect(treeNode(pop.tree, "sysmon-poll-pill").boundsLogical).toBeDefined();
        expect(treeNode(pop.tree, "sysmon-popout").boundsLogical).toBeDefined();
        expect(
          pop.tree.nodes.some((n) => n.testId === "sysmon-popover-battery"),
          "04C deduplicated footer omits battery row",
        ).toBe(false);
        expect(
          pop.tree.nodes.some((n) => n.testId === "sysmon-open-detailed"),
          "04C deduplicated footer omits open detailed button",
        ).toBe(false);
        expect(treeNode(pop.tree, "sysmon-tile-gpu").boundsLogical).toBeDefined();
        expect(treeNode(pop.tree, "sysmon-tile-thermal").boundsLogical).toBeDefined();
        expect(treeNode(pop.tree, "sysmon-tile-network").boundsLogical).toBeDefined();
        expect(treeNode(pop.tree, "sysmon-tile-disk").boundsLogical).toBeDefined();

        // Cross-monitor popover rendered cleanly on HDMI-A-1
        const popHdmi = readCapture(out, "panel-system-monitor", "sysmon-popover-hdmi");
        expect(
          treeNode(popHdmi.tree, "panel-root-system-monitor").boundsLogical?.width,
        ).toBeCloseTo(396, 1);

        // 3. 22J Window Overview: 820x600 opaque edge-to-edge, zero-scroll, hit targets >= 24px
        const winOverview = readCapture(out, "system-monitor-window", "sysmon-window-overview");
        expect(winOverview.image.width).toBe(820);
        expect(winOverview.image.height).toBe(600);
        for (const [cx, cy] of [
          [0, 0],
          [819, 0],
          [0, 599],
          [819, 599],
        ] as const) {
          expect(
            pixel(winOverview.image, cx, cy)[3],
            `22J corner (${cx},${cy}) must be opaque`,
          ).toBe(255);
        }
        const winScroll = treeNode(winOverview.tree, "sysmon-content-scroll");
        if (winScroll.scrollMetrics) {
          expect(
            winScroll.scrollMetrics.overflowY,
            "22J Overview fits 820x600 with zero vertical scroll",
          ).toBe(false);
        }
        for (const node of winOverview.tree.nodes) {
          if (!node.role || !interactiveRoles.has(node.role) || !node.boundsLogical) continue;
          expect(
            node.boundsLogical.width,
            `22J hit target width ${node.testId ?? node.name}`,
          ).toBeGreaterThanOrEqual(24);
          expect(
            node.boundsLogical.height,
            `22J hit target height ${node.testId ?? node.name}`,
          ).toBeGreaterThanOrEqual(24);
        }

        // 4. Time-range curve switching produces distinct rendered chart pixels (60s vs 5m vs 15m)
        const win5m = readCapture(out, "system-monitor-window", "sysmon-window-5m");
        const win15m = readCapture(out, "system-monitor-window", "sysmon-window-15m");
        const cpuChartBounds = treeNode(winOverview.tree, "sysmon-win-cpu-chart").boundsDevice!;
        expect(
          diffRegionPixels(winOverview.image, win5m.image, cpuChartBounds),
          "switching 60s -> 5m visibly changes rendered CPU history curve pixels",
        ).toBeGreaterThan(40);
        expect(
          diffRegionPixels(win5m.image, win15m.image, cpuChartBounds),
          "switching 5m -> 15m visibly changes rendered CPU history curve pixels",
        ).toBeGreaterThan(40);

        // 5. All 4 hardware subviews, DualLineChart Y-axis scale labels & single-instance reopen
        expect(treeNode(winOverview.tree, "sysmon-win-net-chart-scale-max").text).toBe("5 MB/s");
        expect(
          treeNode(
            readCapture(out, "system-monitor-window", "sysmon-window-cpu").tree,
            "sysmon-cpu-pane",
          ).boundsLogical,
        ).toBeDefined();
        expect(
          treeNode(
            readCapture(out, "system-monitor-window", "sysmon-window-memory").tree,
            "sysmon-memory-pane",
          ).boundsLogical,
        ).toBeDefined();
        expect(
          treeNode(
            readCapture(out, "system-monitor-window", "sysmon-window-gpu").tree,
            "sysmon-gpu-pane",
          ).boundsLogical,
        ).toBeDefined();
        const winStorage = readCapture(out, "system-monitor-window", "sysmon-window-storage");
        expect(treeNode(winStorage.tree, "sysmon-storage-pane").boundsLogical).toBeDefined();
        expect(treeNode(winStorage.tree, "sysmon-detail-net-chart-scale-max").text).toBe("5 MB/s");
        expect(treeNode(winStorage.tree, "sysmon-detail-net-chart-scale-mid").text).toBe(
          "2.5 MB/s",
        );
        // Active range at this step is 15m (diskRead15m peak 50e6 B/s <= 50 MiB/s -> 50 MB/s / 25 MB/s).
        expect(treeNode(winStorage.tree, "sysmon-detail-disk-chart-scale-max").text).toBe(
          "50 MB/s",
        );
        expect(treeNode(winStorage.tree, "sysmon-detail-disk-chart-scale-mid").text).toBe(
          "25 MB/s",
        );
        const winReopened = readCapture(out, "system-monitor-window", "sysmon-window-reopened");
        expect(treeNode(winReopened.tree, "sysmon-overview-pane").boundsLogical).toBeDefined();
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 System Monitor Vertical Split Dual-Arc Trigger, Light Mode & Degraded Hardware (No GPU / No Battery / Legacy)",
    () => {
      const lightScheme = {
        surface: "#F9F9FF",
        surface_dim: "#D9DAE0",
        surface_bright: "#F9F9FF",
        surface_container_lowest: "#FFFFFF",
        surface_container_low: "#F3F3FA",
        surface_container: "#EDEDF4",
        surface_container_high: "#E7E8EE",
        surface_container_highest: "#E1E2E9",
        on_surface: "#191C20",
        on_surface_variant: "#43474E",
        inverse_surface: "#2E3036",
        inverse_on_surface: "#F0F0F7",
        outline: "#74777F",
        outline_variant: "#C3C6CF",
        scrim: "#000000",
        primary: "#3C6090",
        on_primary: "#FFFFFF",
        primary_container: "#D4E3FF",
        on_primary_container: "#224876",
        secondary: "#545F71",
        on_secondary: "#FFFFFF",
        secondary_container: "#D8E3F8",
        on_secondary_container: "#3D4758",
        tertiary: "#6D5677",
        on_tertiary: "#FFFFFF",
        tertiary_container: "#F6D9FF",
        on_tertiary_container: "#543F5E",
        error: "#BA1A1A",
        on_error: "#FFFFFF",
        error_container: "#FFDAD6",
        on_error_container: "#93000A",
      } as const;

      // --- Sub-run 1: Vertical 40x40 Split Dual-Arc + Light Mode 04C & 22J ---
      const vRun = createPreviewWorkspace("z-shell-preview-design-sysmon-variants-");
      try {
        const fixture = join(vRun.workspace, "fixture.json");
        const scenario = join(vRun.workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 250);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-left-sysmon",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-left-sysmon",
        });

        // Click vertical 40x40 split dual-arc trigger -> opens Light Mode 04C popover
        timeline.step({
          id: "click-vertical-sysmon",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("vertical-popover-settle", 450);
        timeline.step({
          id: "capture-popover-light",
          op: "capture",
          surface: "panel-system-monitor",
          captureId: "sysmon-popover-light",
        });

        // Pop out to Light Mode 22J window
        timeline.step({
          id: "open-win-light",
          op: "pointer.click",
          target: { surface: "panel-system-monitor", testId: "sysmon-popout" },
          button: "primary",
        });
        timeline.advance("win-light-settle", 450);
        timeline.step({
          id: "capture-win-light",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-light",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon-variants",
              initialTopics: {
                theme: {
                  dark: false,
                  variant: "tonal",
                  backend: "builtin",
                  last_error: null,
                  scheme: lightScheme,
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "left",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "light",
                    variant: "tonal",
                    seed_color: null,
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Vertical Light Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "1",
                      id_str: "1",
                      coordinates: [1],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                "system.power": {
                  available: true,
                  on_ac: true,
                  battery: {
                    percentage: 92,
                    state: "charging",
                    time_to_empty_seconds: null,
                    time_to_full_seconds: 1200,
                    energy_rate_watts: null,
                    capacity_percent: 98,
                    charge_cycles: 40,
                  },
                  profiles: {
                    available: true,
                    active_profile: "balanced",
                    profiles: ["performance", "balanced", "power-saver"],
                  },
                },
                "system.telemetry": makeSampleTelemetrySnapshot(),
              },
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon-variants",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, vRun.out);
        expectCleanPreview(result, 3, 0);

        const vBar = readCapture(vRun.out, "bar-dp-1", "bar-left-sysmon");
        const vTrigger = treeNode(vBar.tree, "bar-sysmon").boundsLogical!;
        expect(vTrigger.width, "vertical floating bar-sysmon is 40px wide").toBeCloseTo(40, 0);
        expect(vTrigger.height, "vertical floating bar-sysmon is 40px tall").toBeCloseTo(40, 0);

        const lightPop = readCapture(vRun.out, "panel-system-monitor", "sysmon-popover-light");
        expect(
          treeNode(lightPop.tree, "panel-root-system-monitor").boundsLogical?.width,
        ).toBeCloseTo(396, 1);
        expect(treeNode(lightPop.tree, "sysmon-popout").boundsLogical).toBeDefined();
        expect(lightPop.tree.nodes.some((n) => n.testId === "sysmon-popover-battery")).toBe(false);
        expect(lightPop.tree.nodes.some((n) => n.testId === "sysmon-open-detailed")).toBe(false);

        const lightWin = readCapture(vRun.out, "system-monitor-window", "sysmon-window-light");
        expect(lightWin.image.width).toBe(820);
        expect(lightWin.image.height).toBe(600);
        expect(pixel(lightWin.image, 0, 0)[3]).toBe(255);
        expect(pixel(lightWin.image, 819, 599)[3]).toBe(255);
      } finally {
        vRun.cleanup();
      }

      // --- Sub-run 2: Degraded Desktop Hardware (No Battery, No GPU, Legacy Snapshot) ---
      const dRun = createPreviewWorkspace("z-shell-preview-design-sysmon-degraded-");
      try {
        const fixture = join(dRun.workspace, "fixture.json");
        const scenario = join(dRun.workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "open-degraded-popover",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-sysmon" },
          button: "primary",
        });
        timeline.advance("degraded-pop-settle", 450);
        timeline.step({
          id: "capture-degraded-popover",
          op: "capture",
          surface: "panel-system-monitor",
          captureId: "sysmon-popover-degraded",
        });
        timeline.step({
          id: "open-degraded-win",
          op: "pointer.click",
          target: { surface: "panel-system-monitor", testId: "sysmon-popout" },
          button: "primary",
        });
        timeline.advance("degraded-win-settle", 450);
        timeline.step({
          id: "capture-degraded-win",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "sysmon-window-degraded",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon-degraded",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Desktop No Battery No GPU",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "system.power": {
                  available: true,
                  on_ac: true,
                  battery: null,
                  profiles: { available: false, active_profile: null, profiles: [] },
                },
                "system.telemetry": makeSampleTelemetrySnapshot({
                  legacy: true,
                  includeGpu: false,
                }),
              },
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon-degraded",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, dRun.out);
        expectCleanPreview(result, 2, 0);

        const degPop = readCapture(dRun.out, "panel-system-monitor", "sysmon-popover-degraded");
        expect(
          degPop.tree.nodes.some((n) => n.testId === "sysmon-popover-battery"),
          "no battery footer on desktop",
        ).toBe(false);
        expect(
          degPop.tree.nodes.some((n) => n.testId === "sysmon-tile-gpu"),
          "no GPU tile when GPU absent",
        ).toBe(false);
        expect(
          degPop.tree.nodes.some((n) => n.testId === "sysmon-poll-pill"),
          "no unverified cadence pill on legacy snapshot",
        ).toBe(false);
        expect(
          degPop.tree.nodes.some((n) => n.testId === "sysmon-popover-cpu-chart"),
          "no fabricated chart on legacy snapshot",
        ).toBe(false);

        const degWin = readCapture(dRun.out, "system-monitor-window", "sysmon-window-degraded");
        expect(
          degWin.tree.nodes.some((n) => n.testId === "sysmon-nav-gpu"),
          "no GPU nav tab when GPU absent",
        ).toBe(false);
        expect(
          degWin.tree.nodes.some((n) => n.testId === "sysmon-range-60s"),
          "no range segmented control when history absent",
        ).toBe(false);
        expect(treeNode(degWin.tree, "sysmon-sidebar-status").text).toBe("Live snapshot");
      } finally {
        dRun.cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 System Monitor Smooth Scroll Motion, Wide Single-Card Layouts, Reduced-Motion Snap & Mixed-Version Two-Active-NICs",
    () => {
      const monitor = { id: "DP-1", name: "DP-1", x: 0, y: 0, width: 1440, height: 900, scale: 1 };
      const outputsTopic = {
        capability: "connected",
        outputs: [
          {
            output_instance_id: 1,
            name: "DP-1",
            description: "Primary",
            make: "Test",
            model: "1440x900",
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            mode_width: 1440,
            mode_height: 900,
            refresh_mhz: 60000,
            scale: 1,
            physical_width_mm: null,
            physical_height_mm: null,
          },
        ],
      };
      const makeHighContrast60 = (offset: number): number[] =>
        Array.from({ length: 60 }, (_, idx) => {
          const k = idx + offset;
          return k % 2 === 0 ? 88 : 14;
        });
      const makeHighContrastNet60 = (offset: number): number[] =>
        Array.from({ length: 60 }, (_, idx) => {
          const k = idx + offset;
          return k % 2 === 0 ? 4_500_000 : 400_000;
        });
      const makeMotionSnapshot = (
        bucketId: number,
        offset: number,
        baseSnap?: Record<string, unknown>,
      ) => {
        const snap = (
          baseSnap ? structuredClone(baseSnap) : makeSampleTelemetrySnapshot()
        ) as Record<string, unknown>;
        const hist = snap.history as Record<string, Record<string, unknown>>;
        const cpu = makeHighContrast60(offset);
        const netRx = makeHighContrastNet60(offset);
        const netTx = makeHighContrastNet60(offset).map((v) => Math.round(v * 0.25));
        snap.cpu_usage_percent = cpu[59];
        hist.window_60s = {
          ...hist.window_60s!,
          latest_bucket_id: bucketId,
          cpu_percent: cpu,
          net_rx_bytes_per_sec: netRx,
          net_tx_bytes_per_sec: netTx,
          aggregate_net_rx_bytes_per_sec: netRx,
          aggregate_net_tx_bytes_per_sec: netTx,
        };
        return snap;
      };

      const edgeStrip = (
        bounds: DeviceBounds,
        side: "left" | "right",
        insetPx: number,
        stripWidthPx: number,
      ): DeviceBounds => ({
        x: side === "left" ? bounds.x + insetPx : bounds.x + bounds.width - insetPx - stripWidthPx,
        y: bounds.y + 4,
        width: stripWidthPx,
        height: Math.max(8, bounds.height - 8),
      });

      // --- Sub-run 1: Live 1-bucket advance smooth scroll (before / mid-flight / settled on both plot edges) ---
      const mRun = createPreviewWorkspace("z-shell-preview-design-sysmon-motion-");
      try {
        const fixture = join(mRun.workspace, "fixture.json");
        const scenario = join(mRun.workspace, "scenario.json");
        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "open-win",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["monitor", "overview"],
            reply: { text: '{"systemMonitorWindowOpen":true,"systemMonitorWindowTab":"overview"}' },
          },
        });
        timeline.advance("win-open-settle", 450);
        timeline.step({
          id: "cap-overview-before",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-overview-before",
        });

        const overviewUpdateAtMs = timeline.after(20);
        timeline.advance("overview-midflight", 500);
        timeline.step({
          id: "cap-overview-mid",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-overview-mid",
        });
        timeline.advance("overview-settled", 650);
        timeline.step({
          id: "cap-overview-settled",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-overview-settled",
        });

        // Navigate to wide CPU detail chart (536x112) and verify live smooth scroll on both edges.
        timeline.step({
          id: "nav-cpu",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-cpu" },
          button: "primary",
        });
        timeline.advance("nav-cpu-settle", 350);
        timeline.step({
          id: "cap-detail-before",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-detail-before",
        });

        const detailUpdateAtMs = timeline.after(20);
        timeline.advance("detail-midflight", 500);
        timeline.step({
          id: "cap-detail-mid",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-detail-mid",
        });
        timeline.advance("detail-settled", 650);
        timeline.step({
          id: "cap-detail-settled",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "motion-detail-settled",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon-motion",
              initialTopics: {
                "wayland.outputs": outputsTopic,
                "system.telemetry": makeMotionSnapshot(120, 0),
              },
              topicUpdates: [
                {
                  topic: "system.telemetry",
                  atMs: overviewUpdateAtMs,
                  revision: 2,
                  data: makeMotionSnapshot(121, 1),
                },
                {
                  topic: "system.telemetry",
                  atMs: detailUpdateAtMs,
                  revision: 3,
                  data: makeMotionSnapshot(122, 2),
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon-motion",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, mRun.out);
        expectCleanPreview(result, 6, 0);

        const ovBefore = readCapture(mRun.out, "system-monitor-window", "motion-overview-before");
        const ovMid = readCapture(mRun.out, "system-monitor-window", "motion-overview-mid");
        const ovSettled = readCapture(mRun.out, "system-monitor-window", "motion-overview-settled");

        const cpuBounds = treeNode(ovBefore.tree, "sysmon-win-cpu-chart").boundsDevice!;
        const netBounds = treeNode(ovBefore.tree, "sysmon-win-net-chart").boundsDevice!;
        for (const [label, bounds, pad] of [
          ["overview CPU", cpuBounds, 8],
          ["overview Network", netBounds, 6],
        ] as const) {
          expect(
            diffRegionPixels(ovBefore.image, ovMid.image, bounds),
            `${label}: before -> mid-flight changes`,
          ).toBeGreaterThan(20);
          expect(
            diffRegionPixels(ovMid.image, ovSettled.image, bounds),
            `${label}: mid-flight -> settled continues moving`,
          ).toBeGreaterThan(20);
          const leftStrip = edgeStrip(bounds, "left", pad, 26);
          const rightStrip = edgeStrip(bounds, "right", pad, 26);
          expect(
            diffRegionPixels(ovBefore.image, ovMid.image, leftStrip),
            `${label}: left edge moves in motion`,
          ).toBeGreaterThan(0);
          expect(
            diffRegionPixels(ovMid.image, ovSettled.image, leftStrip),
            `${label}: left edge settles after mid-flight`,
          ).toBeGreaterThan(0);
          expect(
            diffRegionPixels(ovBefore.image, ovMid.image, rightStrip),
            `${label}: right edge enters in motion`,
          ).toBeGreaterThan(0);
          expect(
            diffRegionPixels(ovMid.image, ovSettled.image, rightStrip),
            `${label}: right edge settles after mid-flight`,
          ).toBeGreaterThan(0);
        }

        const detBefore = readCapture(mRun.out, "system-monitor-window", "motion-detail-before");
        const detMid = readCapture(mRun.out, "system-monitor-window", "motion-detail-mid");
        const detSettled = readCapture(mRun.out, "system-monitor-window", "motion-detail-settled");
        const detBounds = treeNode(detBefore.tree, "sysmon-detail-cpu-chart").boundsDevice!;
        expect(detBounds.width, "wide detail CPU chart renders at ~536px").toBeGreaterThan(500);
        expect(
          diffRegionPixels(detBefore.image, detMid.image, detBounds),
          "detail CPU: before -> mid-flight changes",
        ).toBeGreaterThan(30);
        expect(
          diffRegionPixels(detMid.image, detSettled.image, detBounds),
          "detail CPU: mid-flight -> settled continues moving",
        ).toBeGreaterThan(30);
        expect(
          diffRegionPixels(detBefore.image, detMid.image, edgeStrip(detBounds, "left", 10, 32)),
          "detail CPU: left edge moves",
        ).toBeGreaterThan(0);
        expect(
          diffRegionPixels(detMid.image, detSettled.image, edgeStrip(detBounds, "right", 10, 32)),
          "detail CPU: right edge settles",
        ).toBeGreaterThan(0);
      } finally {
        mRun.cleanup();
      }

      // --- Sub-run 2: Reduced-Motion Immediate Snap + Single-Card Wide Layouts + New-Daemon Two-Active-NIC Aggregate ---
      const rRun = createPreviewWorkspace("z-shell-preview-design-sysmon-reduced-agg-");
      try {
        const fixture = join(rRun.workspace, "fixture.json");
        const scenario = join(rRun.workspace, "scenario.json");
        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "open-win",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["monitor", "overview"],
            reply: { text: '{"systemMonitorWindowOpen":true,"systemMonitorWindowTab":"overview"}' },
          },
        });
        timeline.advance("win-open-settle", 450);
        timeline.step({
          id: "cap-reduced-before",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "reduced-before",
        });

        const reducedUpdateAtMs = timeline.after(20);
        timeline.advance("reduced-early", 120);
        timeline.step({
          id: "cap-reduced-early",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "reduced-early",
        });
        timeline.advance("reduced-later", 1000);
        timeline.step({
          id: "cap-reduced-later",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "reduced-later",
        });

        const twoNicWideBase = makeTwoActiveNicTelemetrySnapshot({
          legacyDaemon: false,
          singleCardLayout: true,
        });
        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon-reduced-agg",
              initialTopics: {
                "wayland.outputs": outputsTopic,
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: true,
                    clock_24h: true,
                    clock_seconds: false,
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    backend: "builtin",
                    motion_scheme: "reduced",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "system.telemetry": makeMotionSnapshot(120, 0, twoNicWideBase),
              },
              topicUpdates: [
                {
                  topic: "system.telemetry",
                  atMs: reducedUpdateAtMs,
                  revision: 2,
                  data: makeMotionSnapshot(121, 1, twoNicWideBase),
                },
              ],
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon-reduced-agg",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, rRun.out);
        expectCleanPreview(result, 3, 0);

        const redBefore = readCapture(rRun.out, "system-monitor-window", "reduced-before");
        const redEarly = readCapture(rRun.out, "system-monitor-window", "reduced-early");
        const redLater = readCapture(rRun.out, "system-monitor-window", "reduced-later");

        expect(treeNode(redBefore.tree, "sysmon-win-net-title").text).toBe("Network · 2 active");
        expect(treeNode(redBefore.tree, "sysmon-win-net-rx").text).toBe("↓ 5.0 MB/s");
        expect(treeNode(redBefore.tree, "sysmon-win-net-chart-scale-max").text).toBe("5 MB/s");
        expect(treeNode(redBefore.tree, "sysmon-win-net-chart-scale-mid").text).toBe("2.5 MB/s");

        const wideCpuBounds = treeNode(redBefore.tree, "sysmon-win-cpu-chart").boundsDevice!;
        const wideNetBounds = treeNode(redBefore.tree, "sysmon-win-net-chart").boundsDevice!;
        expect(
          wideCpuBounds.width,
          "single-column CPU chart spans wide card (~536px)",
        ).toBeGreaterThan(500);
        expect(
          wideNetBounds.width,
          "single-column Network chart spans wide card (~536px)",
        ).toBeGreaterThan(500);

        expect(
          diffRegionPixels(redBefore.image, redEarly.image, wideCpuBounds),
          "reduced motion applies live update immediately",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(redEarly.image, redLater.image, wideCpuBounds),
          "reduced motion snaps with zero mid-flight scroll",
        ).toBe(0);
        expect(
          diffRegionPixels(redBefore.image, redEarly.image, wideNetBounds),
          "reduced motion applies net update immediately",
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(redEarly.image, redLater.image, wideNetBounds),
          "reduced motion net chart has zero mid-flight scroll",
        ).toBe(0);
      } finally {
        rRun.cleanup();
      }

      // --- Sub-run 3: Old-Daemon Two-Active-NIC Compatibility (NO aggregate field) ---
      const oldRun = createPreviewWorkspace("z-shell-preview-design-sysmon-old-daemon-");
      try {
        const fixture = join(oldRun.workspace, "fixture.json");
        const scenario = join(oldRun.workspace, "scenario.json");
        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "open-win-overview",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["monitor", "overview"],
            reply: { text: '{"systemMonitorWindowOpen":true,"systemMonitorWindowTab":"overview"}' },
          },
        });
        timeline.advance("old-overview-settle", 450);
        timeline.step({
          id: "cap-old-overview",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "old-daemon-overview",
        });
        timeline.step({
          id: "nav-old-storage",
          op: "pointer.click",
          target: { surface: "system-monitor-window", testId: "sysmon-nav-storage" },
          button: "primary",
        });
        timeline.advance("old-storage-settle", 350);
        timeline.step({
          id: "cap-old-storage",
          op: "capture",
          surface: "system-monitor-window",
          captureId: "old-daemon-storage",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-sysmon-old-daemon",
              initialTopics: {
                "wayland.outputs": outputsTopic,
                "system.telemetry": makeTwoActiveNicTelemetrySnapshot({ legacyDaemon: true }),
              },
            }),
            null,
            2,
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-sysmon-old-daemon",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, oldRun.out);
        expectCleanPreview(result, 2, 0);

        const oldOverview = readCapture(oldRun.out, "system-monitor-window", "old-daemon-overview");
        expect(treeNode(oldOverview.tree, "sysmon-win-net-title").text).toBe("Network · enp4s0");
        expect(treeNode(oldOverview.tree, "sysmon-win-net-rx").text).toBe("↓ 3.0 MB/s");

        const oldStorage = readCapture(oldRun.out, "system-monitor-window", "old-daemon-storage");
        expect(treeNode(oldStorage.tree, "sysmon-detail-net-title").text).toBe("Network · enp4s0");
        expect(treeNode(oldStorage.tree, "sysmon-detail-net-rates").text).toBe(
          "↓ 3.0 MB/s · ↑ 500 KB/s",
        );
      } finally {
        oldRun.cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 #35 Notification Body Wrapping: Multiline Newlines & Long Unbroken URL Continuation Pixels in Toast and CalendarPanel",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-notif-wrap-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const wrapItems = [
          {
            id: 401,
            revision: 1,
            app_name: "Baseline",
            summary: "Single line",
            body: "Short single line",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
          {
            id: 402,
            revision: 1,
            app_name: "Google Chrome",
            summary: "New message",
            body: "chat.example.com\n\nSecond line after blank\nThird line preserved",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
          {
            id: 403,
            revision: 1,
            app_name: "CI Runner",
            summary: "Artifact published",
            body: "https://deployments.example.internal/pipelines/2026/11/25/release-v2.14.0-commit-0123456789abcdef/artifacts/build-summary.html",
            icon: null,
            attachment: null,
            actions: [],
            urgency: 1,
          },
        ];

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.advance("toast-enter-settle", 450);

        // 3 distinct app notifications render simultaneously without needing expand toggles.
        timeline.step({
          id: "capture-toast-wrap",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-wrap",
        });

        // Open CalendarPanel to verify history list wrapping parity.
        timeline.step({
          id: "open-cal-wrap",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
          button: "primary",
        });
        timeline.advance("cal-wrap-settle", 450);
        timeline.step({
          id: "capture-cal-wrap",
          op: "capture",
          surface: "panel-calendar",
          captureId: "cal-wrap",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-notif-wrap",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Wrap Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  popups: wrapItems,
                  history: wrapItems,
                },
              },
              commands: [],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-notif-wrap",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 2, 0);

        const assertWrappedBody = (
          capture: ReturnType<typeof readCapture>,
          cardPrefix: string,
          bodyPrefix: string,
          surfaceLabel: string,
        ) => {
          const singleBody = treeNode(capture.tree, `${bodyPrefix}-401`).boundsLogical!;
          const singleHeight = singleBody.height;
          expect(singleHeight, `${surfaceLabel}: baseline single-line height`).toBeGreaterThan(10);
          expect(singleHeight, `${surfaceLabel}: baseline stays single line`).toBeLessThan(24);

          const multilineNode = treeNode(capture.tree, `${bodyPrefix}-402`);
          expect(
            multilineNode.text,
            `${surfaceLabel}: formatNotificationBody collapses blank lines`,
          ).toBe("chat.example.com\nSecond line after blank\nThird line preserved");

          for (const [id, kind] of [
            [402, "multiline"],
            [403, "long-url"],
          ] as const) {
            const cardNode = treeNode(capture.tree, `${cardPrefix}-${id}`);
            const bodyNode = treeNode(capture.tree, `${bodyPrefix}-${id}`);
            const cardLog = cardNode.boundsLogical!;
            const bodyLog = bodyNode.boundsLogical!;
            const cardDev = cardNode.boundsDevice!;
            const bodyDev = bodyNode.boundsDevice!;

            expect(
              bodyLog.height,
              `${surfaceLabel} ${kind}: expands beyond single line`,
            ).toBeGreaterThan(singleHeight + 10);
            expect(
              bodyLog.height,
              `${surfaceLabel} ${kind}: multi-line height >= 28px`,
            ).toBeGreaterThanOrEqual(28);
            expect(
              bodyLog.x + bodyLog.width,
              `${surfaceLabel} ${kind}: stays within card right edge (no overflow)`,
            ).toBeLessThanOrEqual(cardLog.x + cardLog.width - 8);

            // Sample unobstructed card interior background and verify 2nd+ line band paints visible foreground glyphs.
            const cardBg = pixel(
              capture.image,
              Math.floor(cardDev.x + cardDev.width - 10),
              Math.floor(cardDev.y + cardDev.height - 6),
            );
            const contY0 = Math.floor(bodyDev.y + singleHeight + 2);
            const contY1 = Math.min(
              capture.image.height - 1,
              Math.ceil(bodyDev.y + bodyDev.height) - 1,
            );
            const contX0 = Math.max(0, Math.floor(bodyDev.x));
            const contX1 = Math.min(
              capture.image.width - 1,
              Math.ceil(bodyDev.x + bodyDev.width) - 1,
            );
            let continuationGlyphPixels = 0;
            for (let y = contY0; y <= contY1; y++) {
              for (let x = contX0; x <= contX1; x++) {
                if (pixelChannelDiff(pixel(capture.image, x, y), cardBg) > 20) {
                  continuationGlyphPixels++;
                }
              }
            }
            expect(
              continuationGlyphPixels,
              `${surfaceLabel} ${kind}: 2nd+ continuation line pixels visibly rendered`,
            ).toBeGreaterThan(20);
          }
        };

        assertWrappedBody(
          readCapture(out, "notification-toasts", "toast-wrap"),
          "toast-card",
          "toast-body",
          "NotificationToasts",
        );
        assertWrappedBody(
          readCapture(out, "panel-calendar", "cal-wrap"),
          "cal-notif",
          "cal-notif-body",
          "CalendarPanel",
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 #33 Native Rounded BlurRegion: Mid-Flight Transform Alignment, Programmatic Exit Cutoff, Scrolled Clipping & Gaps, Hidden Dock, and Superellipse Tangent Coverage",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-native-blur-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 760,
          scale: 1,
        };
        const popups6 = Array.from({ length: 6 }, (_, idx) => ({
          id: 501 + idx,
          revision: 1,
          app_name: "ChatApp",
          app_key: "desktop:chatapp",
          summary: `Notification ${idx + 1}`,
          body: `Body message ${idx + 1} with enough detail to ensure the expanded stack overflows vertically.`,
          icon: null,
          attachment: null,
          actions: [{ key: "open", label: "Open" }],
          urgency: 1,
        }));

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // 1. Capture revealed Dock at boot (R=22px superellipse), then test mid-flight popover entrance (t ≈ 55ms) vs settled R=22px superellipse(2.83) card.
        timeline.step({
          id: "capture-dock-revealed",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-revealed",
        });
        timeline.step({
          id: "open-qs-mid",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-midflight-tick", 55);
        timeline.step({
          id: "capture-qs-midflight",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-midflight",
        });
        timeline.advance("qs-settle-tick", 420);
        timeline.step({
          id: "capture-qs-settled",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-settled",
        });
        timeline.step({
          id: "dismiss-qs",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Escape",
        });
        timeline.advance("qs-dismiss-settle", 80);

        // 2. Auto-hide Dock slides off viewport after 500ms idle timer + spring slide -> blurRegion === "none".
        timeline.advance("dock-autohide-settle", 650);
        timeline.step({
          id: "capture-dock-hidden",
          op: "capture",
          surface: "dock-dp-1",
          captureId: "dock-hidden",
        });

        // 3. Collapsed notification stack (ToastCard + ToastFooter, excluding ToastDeckPeek) programmatic exit -> blurRegion === "none".
        const collapsedPushAtMs = timeline.after(10);
        timeline.advance("collapsed-enter-settle", 450);
        timeline.step({
          id: "capture-toast-collapsed-settled",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-collapsed-settled",
        });
        const collapsedClearAtMs = timeline.after(10);
        timeline.advance("collapsed-exit-tail", 65);
        timeline.step({
          id: "capture-toast-collapsed-exiting",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-collapsed-exiting",
        });
        timeline.advance("collapsed-exit-finish", 260);

        // 4. Expanded notification stack (in-place M3Collapsible + scrollable cards):
        //    scroll to half-visible card (clipping & zero gap fill) -> programmatic exit -> blurRegion === "none".
        const expandedPushAtMs = timeline.after(10);
        timeline.advance("expanded-enter-settle", 450);
        const pauseTrueAtMs = timeline.after(15);
        timeline.step({
          id: "expand-stack",
          op: "pointer.click",
          target: { surface: "notification-toasts", testId: "toast-group-toggle-501" },
          button: "primary",
        });
        timeline.advance("expanded-settle", 450);
        timeline.step({
          id: "scroll-expanded-stack",
          op: "wheel",
          target: { surface: "notification-toasts", testId: "toast-expanded-scroll" },
          delta: { x: 0, y: 75, unit: "pixels" },
        });
        timeline.advance("expanded-scroll-settle", 80);
        timeline.step({
          id: "capture-toast-expanded-scrolled",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-expanded-scrolled",
        });

        const expandedClearAtMs = timeline.after(10);
        const pauseFalseAtMs = timeline.after(20);
        timeline.advance("expanded-exit-tail", 65);
        timeline.step({
          id: "capture-toast-expanded-exiting",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toast-expanded-exiting",
        });
        timeline.advance("expanded-exit-finish", 260);

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-native-blur",
              initialTopics: {
                settings: {
                  ...makeSampleSettingsSnapshot(),
                  bar: { ...makeSampleSettingsSnapshot().bar, style: "floating" },
                  theme: { ...makeSampleSettingsSnapshot().theme, backdrop_blur: true },
                },
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Native Blur Monitor",
                      make: "Test",
                      model: "1440x760",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 760,
                      mode_width: 1440,
                      mode_height: 760,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.apps": {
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
                },
                "desktop.notifications": { available: true, dnd: false, popups: [], history: [] },
              },
              topicUpdates: [
                {
                  atMs: collapsedPushAtMs,
                  topic: "desktop.notifications",
                  revision: 2,
                  data: { available: true, dnd: false, popups: popups6, history: popups6 },
                },
                {
                  atMs: collapsedClearAtMs,
                  topic: "desktop.notifications",
                  revision: 3,
                  data: { available: true, dnd: false, popups: [], history: popups6 },
                },
                {
                  atMs: expandedPushAtMs,
                  topic: "desktop.notifications",
                  revision: 4,
                  data: { available: true, dnd: false, popups: popups6, history: popups6 },
                },
                {
                  atMs: expandedClearAtMs,
                  topic: "desktop.notifications",
                  revision: 5,
                  data: { available: true, dnd: false, popups: [], history: popups6 },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "notifications.set-paused",
                  payload: { paused: true },
                  atMs: pauseTrueAtMs,
                },
                {
                  id: 27,
                  name: "notifications.set-paused",
                  payload: { paused: false },
                  atMs: pauseFalseAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-native-blur",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
                "input.wheel",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 8, 0);

        // 1. Mid-flight popover blurRegion non-empty and aligned to same-frame transformed bounds; settled superellipse(2.83) R=22px tangent coverage & zero shadow leak.
        const qsMid = readCapture(out, "panel-quick-settings", "qs-midflight");
        const qsSettled = readCapture(out, "panel-quick-settings", "qs-settled");
        const midCard = treeNode(qsMid.tree, "panel-root-quick-settings").boundsLogical!;
        const settledCard = treeNode(qsSettled.tree, "panel-root-quick-settings").boundsLogical!;
        expect(
          Math.abs(midCard.y - settledCard.y) + Math.abs(midCard.width - settledCard.width),
          "qs-midflight card is genuinely mid-transform relative to settled frame",
        ).toBeGreaterThan(1);
        assertRoundedBlurStrips(qsMid.frame.blurRegion, midCard, 22, "qs mid-flight blurRegion");
        assertRoundedBlurStrips(
          qsSettled.frame.blurRegion,
          settledCard,
          22,
          "qs settled superellipse(2.83) blurRegion",
          { maxTopInset: 14 },
        );
        for (const [edge, px, py] of [
          ["left-shadow", settledCard.x - 6, settledCard.y + settledCard.height / 2],
          [
            "right-shadow",
            settledCard.x + settledCard.width + 6,
            settledCard.y + settledCard.height / 2,
          ],
          ["top-shadow", settledCard.x + settledCard.width / 2, settledCard.y - 6],
          [
            "bottom-shadow",
            settledCard.x + settledCard.width / 2,
            settledCard.y + settledCard.height + 6,
          ],
        ] as const) {
          expect(
            blurRegionCoversPoint(qsSettled.frame.blurRegion, px, py),
            `qs ${edge} gutter has zero blur`,
          ).toBe(false);
        }

        // 2. Dock revealed superellipse(2.83) R=22px -> slid-out hidden dock === "none".
        const dockRevealed = readCapture(out, "dock-dp-1", "dock-revealed");
        const dockHidden = readCapture(out, "dock-dp-1", "dock-hidden");
        assertRoundedBlurStrips(
          dockRevealed.frame.blurRegion,
          treeNode(dockRevealed.tree, "dock-root-DP-1").boundsLogical!,
          22,
          "dock revealed superellipse(2.83) blurRegion",
          { maxTopInset: 14 },
        );
        expect(
          dockHidden.frame.blurRegion,
          "auto-hidden Dock slid off viewport resolves to blurRegion='none'",
        ).toBe("none");

        // 3. Collapsed group: ToastCard blurred, ToastDeckPeek + gap unblurred, programmatic exit < 0.5 -> "none".
        const collapsedSettled = readCapture(out, "notification-toasts", "toast-collapsed-settled");
        const collapsedCard = treeNode(collapsedSettled.tree, "toast-card-501").boundsLogical!;
        const collapsedPeek = treeNode(collapsedSettled.tree, "toast-deck-peek-501").boundsLogical!;
        expect(
          blurRegionCoversPoint(
            collapsedSettled.frame.blurRegion,
            collapsedCard.x + collapsedCard.width / 2,
            collapsedCard.y + collapsedCard.height / 2,
          ),
          "collapsed ToastCard center covered by blur",
        ).toBe(true);
        expect(
          blurRegionIntersectsRect(collapsedSettled.frame.blurRegion, {
            x: collapsedPeek.x,
            y: collapsedPeek.y + 1,
            width: collapsedPeek.width,
            height: Math.max(1, collapsedPeek.height + 16),
          }),
          "ToastDeckPeek and trailing gap excluded from blurRegion",
        ).toBe(false);
        const collapsedExiting = readCapture(out, "notification-toasts", "toast-collapsed-exiting");
        expect(
          collapsedExiting.frame.blurRegion,
          "collapsed stack programmatic exit tail (<0.5 opacity) resolves to blurRegion='none'",
        ).toBe("none");

        // 4. Expanded scrolled group: half-visible scrolled card clipped strictly to scroll viewport, gaps unblurred, programmatic exit < 0.5 -> "none".
        const expandedScrolled = readCapture(out, "notification-toasts", "toast-expanded-scrolled");
        const expScroll = treeNode(expandedScrolled.tree, "toast-expanded-scroll").boundsLogical!;

        const scrolledCards = popups6.map(
          (item) => treeNode(expandedScrolled.tree, `toast-card-${item.id}`).boundsLogical!,
        );
        // Top card (501) is scrolled partially above scroll viewport top edge.
        const topCard = scrolledCards[0]!;
        expect(topCard.y, "top card scrolled above scroll viewport top").toBeLessThan(expScroll.y);
        expect(
          topCard.y + topCard.height,
          "top card remains partially visible inside scroll viewport",
        ).toBeGreaterThan(expScroll.y + 12);
        expect(
          blurRegionCoversPoint(
            expandedScrolled.frame.blurRegion,
            topCard.x + topCard.width / 2,
            Math.floor((expScroll.y + topCard.y + topCard.height) / 2),
          ),
          "visible lower portion of scrolled top card retains blur",
        ).toBe(true);
        // Any blur strip inside scroll region must never escape below expScroll bottom.
        expect(
          blurRegionIntersectsRect(expandedScrolled.frame.blurRegion, {
            x: topCard.x,
            y: expScroll.y + expScroll.height + 1,
            width: topCard.width,
            height: 100,
          }),
          "out-of-viewport bottom scrolled cards produce zero blur below scroll viewport",
        ).toBe(false);
        // Gap between two adjacent visible cards (502 and 503) inside scroll viewport has zero blur fill.
        const card2 = scrolledCards[1]!;
        const card3 = scrolledCards[2]!;
        expect(card2.y, "card 502 visible inside scroll").toBeGreaterThanOrEqual(expScroll.y);
        expect(card3.y, "card 503 starts below card 502 with gap").toBeGreaterThan(
          card2.y + card2.height + 2,
        );
        expect(
          blurRegionIntersectsRect(expandedScrolled.frame.blurRegion, {
            x: card2.x,
            y: card2.y + card2.height + 1,
            width: card2.width,
            height: Math.max(1, card3.y - (card2.y + card2.height) - 2),
          }),
          "inter-card gap inside expanded scroll stack has zero blur fill",
        ).toBe(false);

        const expandedExiting = readCapture(out, "notification-toasts", "toast-expanded-exiting");
        expect(
          expandedExiting.frame.blurRegion,
          "expanded stack programmatic exit tail (<0.5 opacity) resolves to blurRegion='none'",
        ).toBe("none");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Bar Q4 Order, Docked Dividers, 01 Keep Awake, 09E Tray Overflow, 22B/22B-2 Tray Rules & 22C/22C-B Keep Awake",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-tray-keepawake-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const trayDropbox = {
          id: "dropbox-99",
          app_id: "dropbox",
          title: "Dropbox",
          icon_name: "dropbox",
          icon: null,
          category: "ApplicationStatus",
          status: "Active",
          tooltip: null,
          item_is_menu: true,
          menu: {
            revision: 1,
            root: {
              id: 0,
              label: null,
              enabled: true,
              visible: true,
              separator: false,
              toggle_type: null,
              toggle_state: null,
              icon_name: null,
              children: [
                {
                  id: 1,
                  label: "Pause syncing",
                  enabled: true,
                  visible: true,
                  separator: false,
                  toggle_type: null,
                  toggle_state: null,
                  icon_name: null,
                  children: [],
                },
              ],
            },
          },
        };
        const trayDiscord = {
          id: "discord-1",
          app_id: "discord",
          title: "Discord",
          icon_name: "discord",
          icon: null,
          category: "ApplicationStatus",
          status: "Active",
          tooltip: null,
          item_is_menu: false,
          menu: null,
        };
        const trayHidden = {
          id: "slack-hidden",
          app_id: "slack-hidden",
          title: "Hidden App",
          icon_name: null,
          icon: null,
          category: "ApplicationStatus",
          status: "Passive",
          tooltip: null,
          item_is_menu: false,
          menu: null,
        };
        const trayTransient = {
          id: ":1.88/org/ayatana/NotificationItem/transient",
          app_id: null,
          title: "",
          icon_name: null,
          icon: null,
          category: "ApplicationStatus",
          status: "Active",
          tooltip: null,
          item_is_menu: false,
          menu: null,
        };
        const idleExpiresMs = Date.UTC(2023, 10, 15, 0, 0, 0);

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });
        timeline.step({
          id: "capture-bar-docked-tray",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-docked-tray",
        });

        // Open 01 Main QuickSettings -> Keep awake tile (no split chevron), plus per-icon direct Network/Sound subpage switching
        timeline.step({
          id: "open-qs-keepawake",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-keepawake-settle", 450);
        timeline.step({
          id: "capture-qs-keepawake",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-keep-awake",
        });
        timeline.step({
          id: "dismiss-qs-keepawake",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Escape",
        });
        timeline.advance("qs-dismiss-settle", 250);

        timeline.step({
          id: "open-qs-network-direct",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-network" },
          button: "primary",
        });
        timeline.advance("qs-network-settle", 450);
        timeline.step({
          id: "capture-qs-network-direct",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-network-direct",
        });
        timeline.step({
          id: "switch-qs-sound-inplace",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-audio" },
          button: "primary",
        });
        timeline.advance("qs-sound-inplace-settle", 450);
        timeline.step({
          id: "capture-qs-sound-inplace",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-sound-inplace",
        });
        timeline.step({
          id: "back-qs-to-main",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-back" },
          button: "primary",
        });
        timeline.advance("qs-back-main-settle", 450);
        timeline.step({
          id: "capture-qs-back-main",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-back-main",
        });
        timeline.step({
          id: "dismiss-qs-direct",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Escape",
        });
        timeline.advance("qs-direct-dismiss-settle", 250);

        // Open 09E Tray Overflow -> capture -> invoke bar-anchored tray-menu handoff
        timeline.step({
          id: "open-tray-overflow",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-tray-overflow-toggle" },
          button: "primary",
        });
        timeline.advance("overflow-settle", 400);
        timeline.step({
          id: "capture-tray-overflow",
          op: "capture",
          surface: "tray-overflow",
          captureId: "tray-overflow-09e",
        });

        timeline.step({
          id: "click-overflow-dropbox",
          op: "pointer.click",
          target: { surface: "tray-overflow", testId: "tray-overflow-item-dropbox-99" },
          button: "primary",
        });
        timeline.advance("tray-menu-handoff-settle", 400);
        timeline.step({
          id: "capture-tray-menu-handoff",
          op: "capture",
          surface: "tray-menu",
          captureId: "tray-overflow-menu-handoff",
        });
        timeline.step({
          id: "dismiss-tray-menu-handoff",
          op: "key.press",
          surface: "tray-menu",
          key: "Escape",
        });
        timeline.advance("tray-menu-dismiss-settle", 250);

        // Secondary-click bar-tray-overflow-toggle to open 22B-2 Tray Rules directly -> back to 22B Bar Layout -> 22C/22C-B Idle Keep awake
        timeline.step({
          id: "click-overflow-gear",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-tray-overflow-toggle" },
          button: "secondary",
        });
        timeline.advance("tray-rules-open-settle", 400);
        timeline.step({
          id: "capture-tray-rules",
          op: "capture",
          surface: "settings-window",
          captureId: "tray-rules-22b2",
        });
        timeline.step({
          id: "reset-dropbox-rule",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "tray-rule-reset-dropbox" },
          button: "primary",
        });
        const resetSingleAtMs = timeline.after(15);
        timeline.advance("reset-single-settle", 20);
        timeline.step({
          id: "reset-all-tray-rules",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "tray-rules-reset-all" },
          button: "primary",
        });
        const resetAllAtMs = timeline.after(15);
        timeline.advance("reset-all-settle", 20);

        timeline.step({
          id: "back-to-bar-layout",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-tray-rules-back" },
          button: "primary",
        });
        timeline.advance("bar-layout-settle", 350);
        timeline.step({
          id: "capture-bar-layout",
          op: "capture",
          surface: "settings-window",
          captureId: "bar-layout-22b",
        });

        timeline.step({
          id: "open-settings-idle-keepawake",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-nav-idle" },
          button: "primary",
        });
        timeline.advance("idle-keepawake-settle", 350);
        timeline.step({
          id: "capture-idle-keepawake",
          op: "capture",
          surface: "settings-window",
          captureId: "idle-keep-awake-22cb",
        });

        timeline.step({
          id: "close-settings-keepawake",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-window-close" },
          button: "primary",
        });
        timeline.advance("close-settings-settle", 200);

        // Reopen overflow then drop collapsed item via live tray topicUpdate -> overflow closes automatically
        timeline.step({
          id: "reopen-overflow-live-empty",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-tray-overflow-toggle" },
          button: "primary",
        });
        timeline.advance("overflow-live-settle", 350);
        const dropCollapsedAtMs = timeline.after(15);
        timeline.advance("overflow-empty-close-settle", 300);
        timeline.step({
          id: "after-overflow-empty",
          op: "monitors.set",
          monitors: [monitor],
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-tray-keepawake",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Tray Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "wayland.workspaces": {
                  capability: "connected",
                  groups: [{ group_id: 1, output_instance_ids: [1] }],
                  workspaces: [
                    {
                      workspace_id: 1,
                      group_id: 1,
                      name: "design",
                      id_str: "1",
                      coordinates: [1],
                      active: false,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                    {
                      workspace_id: 2,
                      group_id: 1,
                      name: "main",
                      id_str: "2",
                      coordinates: [2],
                      active: true,
                      urgent: false,
                      hidden: false,
                      capabilities: ["activate"],
                    },
                  ],
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "docked",
                    gaps: 0,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                    workspace_numbers: false,
                    tray: {
                      default_action: "show",
                      rules: {
                        dropbox: "collapse",
                        "slack-hidden": "hide",
                      },
                    },
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 30_000_000,
                      capabilities: {
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Flow",
                        artists: ["Synth"],
                        album: "Focus",
                        length_us: 180_000_000,
                      },
                    },
                  ],
                },
                "system.network": {
                  available: true,
                  connectivity: "full",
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
                  vpn: [],
                  vpn_profiles: [],
                  wifi: {
                    enabled: true,
                    hardware_enabled: true,
                    scanning: false,
                    devices: [
                      {
                        id: "wlan0",
                        interface: "wlan0",
                        active_ap_id: null,
                        active_connection: null,
                        access_points: [],
                      },
                    ],
                    profiles: [],
                  },
                },
                "system.telemetry": makeSampleTelemetrySnapshot(),
                "desktop.tray": {
                  available: true,
                  items: [trayDiscord, trayDropbox, trayHidden, trayTransient],
                },
                "session.idle": {
                  service_status: { status: "running" },
                  caffeine: true,
                  caffeine_scope: "sleep",
                  caffeine_duration_seconds: 3600,
                  caffeine_expires_at_ms: idleExpiresMs,
                  active_inhibitors: [],
                  warning: null,
                  rules: [
                    {
                      name: "lock",
                      timeout_seconds: 300,
                      locked_timeout_seconds: null,
                      action: "lock",
                      resume_command: null,
                      pre_action_fade_seconds: 2,
                      enabled: true,
                    },
                  ],
                },
              },
              topicUpdates: [
                {
                  atMs: dropCollapsedAtMs,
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
                  atMs: resetSingleAtMs,
                  result: {},
                },
                {
                  socket: "host",
                  name: "settings.patch",
                  payload: { bar: { tray: null } },
                  atMs: resetAllAtMs,
                  result: {},
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-tray-keepawake",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 10, 0);
        expect(previewSurfaces(out, "after-overflow-empty")).not.toContain("tray-overflow");

        // 1. Docked bar Q4 order, 6px gaps, single divider before bar-system, embedded coffee icon, child button containment
        const barCap = readCapture(out, "bar-dp-1", "bar-docked-tray");
        expect(
          treeNode(barCap.tree, "ws-2").text,
          "workspace_numbers=false shows workspace name",
        ).toBe("main");
        const mediaBounds = treeNode(barCap.tree, "bar-media").boundsLogical!;
        const sysmonBounds = treeNode(barCap.tree, "bar-sysmon").boundsLogical!;
        const trayBounds = treeNode(barCap.tree, "bar-tray").boundsLogical!;
        const sysBounds = treeNode(barCap.tree, "bar-system").boundsLogical!;
        expect(mediaBounds.x + mediaBounds.width).toBeLessThan(sysmonBounds.x);
        expect(sysmonBounds.x + sysmonBounds.width).toBeLessThan(trayBounds.x);
        expect(trayBounds.x + trayBounds.width).toBeLessThan(sysBounds.x);
        expect(
          sysmonBounds.x - (mediaBounds.x + mediaBounds.width),
          "docked group gap == 6px",
        ).toBeCloseTo(6, 1);
        expect(
          trayBounds.x - (sysmonBounds.x + sysmonBounds.width),
          "docked group gap == 6px",
        ).toBeCloseTo(6, 1);
        expect(treeNode(barCap.tree, "bar-keep-awake").boundsLogical).toBeDefined();
        expect(treeNode(barCap.tree, "bar-quick-settings").boundsLogical).toBeDefined();
        expect(treeNode(barCap.tree, "tray-item-discord-1").boundsLogical).toBeDefined();
        expect(barCap.tree.nodes.some((n) => n.testId === "tray-item-dropbox-99")).toBe(false);
        expect(barCap.tree.nodes.some((n) => n.testId === "tray-item-slack-hidden")).toBe(false);
        const overflowToggle = treeNode(barCap.tree, "bar-tray-overflow-toggle").boundsLogical!;
        expect(overflowToggle.width).toBeGreaterThanOrEqual(24);
        expect(overflowToggle.height).toBeGreaterThanOrEqual(24);

        const wsParent = treeNode(barCap.tree, "bar-workspaces").boundsLogical!;
        const ovBtn = treeNode(barCap.tree, "bar-overview").boundsLogical!;
        expect(ovBtn.y).toBeGreaterThanOrEqual(wsParent.y);
        expect(ovBtn.y + ovBtn.height).toBeLessThanOrEqual(wsParent.y + wsParent.height);

        // 2. 01 Main Keep awake direct tile & per-icon Network -> Sound -> Back navigation
        const qsCap = readCapture(out, "panel-quick-settings", "qs-keep-awake");
        expect(treeNode(qsCap.tree, "qs-tile-caffeine").boundsLogical).toBeDefined();
        expect(qsCap.tree.nodes.some((n) => n.text === "Keep awake")).toBe(true);
        expect(qsCap.tree.nodes.some((n) => n.testId === "qs-open-caffeine")).toBe(false);

        const qsNetDirect = readCapture(out, "panel-quick-settings", "qs-network-direct");
        expect(treeNode(qsNetDirect.tree, "qs-page-wifi").boundsLogical).toBeDefined();
        expect(qsNetDirect.tree.nodes.some((n) => n.text === "Network")).toBe(true);
        expect(treeNode(qsNetDirect.tree, "net-eth-enp18s0").boundsLogical).toBeDefined();
        expect(qsNetDirect.tree.nodes.some((n) => (n.text ?? "").includes("192.168.1.42/24"))).toBe(
          true,
        );

        const qsSoundInplace = readCapture(out, "panel-quick-settings", "qs-sound-inplace");
        expect(treeNode(qsSoundInplace.tree, "qs-page-sound").boundsLogical).toBeDefined();

        const qsBackMain = readCapture(out, "panel-quick-settings", "qs-back-main");
        expect(treeNode(qsBackMain.tree, "qs-main").boundsLogical).toBeDefined();

        // 3. 09E Tray Overflow (headerless/footerless 50px 1-icon grid, transparent bleed) -> bar-anchored tray-menu handoff
        const overflowCap = readCapture(out, "tray-overflow", "tray-overflow-09e");
        expect(
          Math.round(treeNode(overflowCap.tree, "tray-overflow-card").boundsLogical!.width),
        ).toBe(50);
        expect(pixel(overflowCap.image, 0, 0)).toEqual([0, 0, 0, 0]);
        const dropTile = treeNode(overflowCap.tree, "tray-overflow-item-dropbox-99").boundsLogical!;
        expect(Math.round(dropTile.width)).toBe(36);
        expect(Math.round(dropTile.height)).toBe(36);
        expect(overflowCap.tree.nodes.some((n) => n.testId === "tray-overflow-heading")).toBe(
          false,
        );
        expect(overflowCap.tree.nodes.some((n) => n.testId === "tray-overflow-hint")).toBe(false);
        expect(overflowCap.tree.nodes.some((n) => n.testId === "tray-overflow-configure")).toBe(
          false,
        );

        const trayMenuCap = readCapture(out, "tray-menu", "tray-overflow-menu-handoff");
        expect(treeNode(trayMenuCap.tree, "tray-menu-card").boundsLogical).toBeDefined();
        expect(treeNode(trayMenuCap.tree, "tray-menu-item-1").boundsLogical).toBeDefined();

        // 4. 22B-2 Tray Rules & 22B System Tray card
        const trayRulesCap = readCapture(out, "settings-window", "tray-rules-22b2");
        expect(treeNode(trayRulesCap.tree, "settings-tray-rules-view").boundsLogical).toBeDefined();
        expect(treeNode(trayRulesCap.tree, "tray-rules-default-show").boundsLogical).toBeDefined();
        expect(treeNode(trayRulesCap.tree, "tray-rule-row-dropbox").boundsLogical).toBeDefined();
        expect(treeNode(trayRulesCap.tree, "tray-rule-row-transient").boundsLogical).toBeDefined();
        expect(treeNode(trayRulesCap.tree, "tray-rules-reset-all").boundsLogical).toBeDefined();
        expect(trayRulesCap.tree.nodes.some((n) => n.text === "[bar.tray]")).toBe(true);
        expect(trayRulesCap.tree.nodes.some((n) => n.text === "Session-only (no stable ID)")).toBe(
          true,
        );

        const barLayoutCap = readCapture(out, "settings-window", "bar-layout-22b");
        expect(treeNode(barLayoutCap.tree, "settings-bar-tray-card").boundsLogical).toBeDefined();

        // 5. 22C / 22C-B Keep awake card
        const idleCap = readCapture(out, "settings-window", "idle-keep-awake-22cb");
        expect(treeNode(idleCap.tree, "settings-keep-awake-card").boundsLogical).toBeDefined();
        expect(treeNode(idleCap.tree, "settings-keep-awake-30m").boundsLogical).toBeDefined();
        expect(treeNode(idleCap.tree, "settings-keep-awake-1h").boundsLogical).toBeDefined();
        expect(treeNode(idleCap.tree, "settings-keep-awake-2h").boundsLogical).toBeDefined();
        expect(treeNode(idleCap.tree, "settings-keep-awake-inf").boundsLogical).toBeDefined();
        const statusText = treeNode(idleCap.tree, "settings-keep-awake-status").text ?? "";
        expect(statusText).not.toBe("Off");
        expect(statusText).toContain("left");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Idle settings warns only for a committed Screen off rule without a display-power backend",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-idle-dpms-");
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const rule = {
          name: "dpms",
          timeout_seconds: 300,
          locked_timeout_seconds: null,
          action: "screen_off",
          resume_command: null,
          pre_action_fade_seconds: 0,
          enabled: true,
        };
        const idle = {
          caffeine: true,
          caffeine_scope: "sleep",
          caffeine_duration_seconds: null,
          caffeine_expires_at_ms: null,
          sleep_block_status: { status: "held" },
          media_playing: false,
          active_inhibitors: [],
          warning: null,
          rules: [rule],
          service_status: { status: "running" },
        };
        const unavailable = { ...idle, screen_off_backend: "unavailable" };
        const timeline = createVirtualTimeline();
        timeline.step({
          id: "output",
          op: "monitors.set",
          monitors: [{ id: "DP-1", name: "DP-1", x: 0, y: 0, width: 1440, height: 900, scale: 1 }],
        });
        timeline.advance("daemon-events", 30);
        timeline.step({
          id: "open-idle",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "idle"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}' },
          },
        });
        timeline.advance("idle-open-settle", 350);
        const capture = (id: string) =>
          timeline.step({
            id: `capture-${id}`,
            op: "capture",
            surface: "settings-window",
            captureId: id,
          });
        capture("unavailable");
        const variants = [
          ["plugin", { ...idle, screen_off_backend: "plugin" }],
          ["wayland", { ...idle, screen_off_backend: "wayland" }],
          ["legacy", idle],
          ["disabled-rule", { ...unavailable, rules: [{ ...rule, enabled: false }] }],
        ] as const;
        const topicUpdates = variants.map(([id, data], index) => {
          const atMs = timeline.after(10);
          timeline.advance(`apply-${id}`, 50);
          capture(id);
          return { atMs, topic: "session.idle", revision: index + 2, data };
        });
        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "idle-dpms",
              initialTopics: { "session.idle": unavailable },
              topicUpdates,
            }),
          ),
        );
        writeFileSync(
          scenario,
          JSON.stringify({
            schemaVersion: 1,
            id: "idle-dpms",
            requiredCapabilities: ["pixels", "surface.multiple", "virtual-time"],
            steps: timeline.steps,
          }),
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 5, 0);
        const warning = "settings-idle-screen-off-unavailable";
        const first = readCapture(out, "settings-window", "unavailable").tree;
        expect(treeNode(first, "settings-keep-awake-status").text).not.toBe("Off");
        expect(treeNode(first, warning).boundsLogical).toBeDefined();
        expect(
          first.nodes.some(
            (node) =>
              node.text === "Screen off is configured, but no display-power backend is available.",
          ),
        ).toBe(true);
        for (const [id] of variants) {
          const { tree } = readCapture(out, "settings-window", id);
          expect(
            tree.nodes.some((node) => node.testId === warning),
            id,
          ).toBe(false);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 22I/22K Plugin Store (PNG Blobs + Pending Apply) & 12C App-Key Identity + Atomic Dismiss Preservation",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-store-12c-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };
        const greenPng = makeSolidPngBytes(24, 24, 0x22, 0xc5, 0x5e);
        const bluePng = makeSolidPngBytes(24, 24, 0x3b, 0x82, 0xf6);
        const shotPng = makeSolidPngBytes(120, 72, 0xea, 0xb3, 0x08);

        const chat1 = {
          id: 701,
          revision: 1,
          app_name: "Chat",
          app_key: "desktop:chat",
          summary: "Message 1",
          body: "First message",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };
        const chat2 = {
          id: 702,
          revision: 1,
          app_name: "Chat",
          app_key: "desktop:chat",
          summary: "Message 2",
          body: "Second message",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };
        const buildA = {
          id: 703,
          revision: 1,
          app_name: "Build Bot",
          app_key: "desktop:build-a",
          summary: "Repo A green",
          body: "Distinct app_key A",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };
        const buildB = {
          id: 704,
          revision: 1,
          app_name: "Build Bot",
          app_key: "desktop:build-b",
          summary: "Repo B failed",
          body: "Distinct app_key B",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };
        const mailApp = {
          id: 705,
          revision: 1,
          app_name: "Mail",
          app_key: "desktop:mail",
          summary: "4th app retained in Calendar",
          body: "Omitted from 3-app live stream",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };
        const replacedChat1 = {
          id: 701,
          revision: 2,
          app_name: "Chat",
          app_key: "desktop:chat",
          summary: "Message 1 replaced mid-dismiss",
          body: "Bumped revision preserved atomically",
          icon: null,
          attachment: null,
          actions: [],
          urgency: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // Part A: 12C identical app_name with distinct app_keys + atomic dismiss preservation
        timeline.advance("toasts-settle", 450);
        timeline.step({
          id: "capture-toasts-identity",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toasts-12c-identity",
        });

        const dismissReplyAtMs = timeline.after(15);
        const pauseTrueAtMs = timeline.after(16);
        const replacedTopicAtMs = timeline.after(25);
        timeline.step({
          id: "dismiss-chat-group",
          op: "pointer.click",
          target: { surface: "notification-toasts", testId: "toast-dismiss-701" },
          button: "primary",
        });
        timeline.advance("dismiss-settle", 400);
        timeline.step({
          id: "capture-toasts-replaced",
          op: "capture",
          surface: "notification-toasts",
          captureId: "toasts-12c-replaced",
        });

        // Clear live toasts before inspecting Settings 22I/22K
        const clearAllToastsAtMs = timeline.after(10);
        const pauseFalseAtMs = timeline.after(20);
        timeline.advance("clear-toasts-settle", 250);

        // Part B: 22I Plugin Store + 22K Plugin Detail + BlobHandle PNG rendering
        const wallpaperListAtMs = timeline.after(15);
        timeline.step({
          id: "open-settings-store",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "appearance"],
            reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}' },
          },
        });
        timeline.advance("settings-appearance-settle", 250);
        const subscribePluginsAtMs = timeline.after(10);
        const catalogList1AtMs = timeline.after(12);
        const catalogList2AtMs = timeline.after(20);
        const weatherIcon1AtMs = timeline.after(30);
        timeline.step({
          id: "nav-plugins",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-nav-plugins" },
          button: "primary",
        });
        timeline.advance("plugins-installed-settle", 300);

        const weatherIcon2AtMs = timeline.after(10);
        const pomoIconAtMs = timeline.after(15);
        timeline.step({
          id: "switch-discover",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "plugins-mode-discover" },
          button: "primary",
        });
        timeline.advance("plugins-discover-settle", 300);
        timeline.step({
          id: "capture-plugins-store",
          op: "capture",
          surface: "settings-window",
          captureId: "plugins-store-22i",
        });

        const catalogDetailAtMs = timeline.after(15);
        const pluginAuditAtMs = timeline.after(20);
        const weatherIcon3AtMs = timeline.after(25);
        const detailShotAtMs = timeline.after(35);
        timeline.step({
          id: "open-weather-detail",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "plugin-card-action-acme/weather" },
          button: "primary",
        });
        timeline.advance("plugin-detail-settle", 350);
        timeline.step({
          id: "capture-plugin-detail",
          op: "capture",
          surface: "settings-window",
          captureId: "plugin-detail-22k",
        });

        timeline.step({
          id: "open-approve-dialog",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "plugin-detail-approve" },
          button: "primary",
        });
        timeline.advance("approve-dialog-settle", 300);
        timeline.step({
          id: "capture-plugin-approve",
          op: "capture",
          surface: "settings-window",
          captureId: "plugin-approve-modal",
        });

        // Close approve modal + settings window so PluginsPane cleanly unsubscribes during timeline.
        timeline.step({
          id: "close-approve-dialog",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "plugin-approval-cancel" },
          button: "primary",
        });
        timeline.advance("approve-close-settle", 120);
        const unsubPluginsAtMs = timeline.after(10);
        timeline.step({
          id: "close-settings-store",
          op: "pointer.click",
          target: { surface: "settings-window", testId: "settings-window-close" },
          button: "primary",
        });
        timeline.advance("close-settings-settle", 250);

        const basePlugins = makeSamplePluginsTopicSnapshot();
        const pendingWeatherPlugin = {
          ...(basePlugins.plugins[0] as Record<string, unknown>),
          approved: false,
          enabled: false,
        };
        const storePluginsTopic = makeSamplePluginsTopicSnapshot({
          plugins: [pendingWeatherPlugin],
          counts: { total: 1, enabled: 0, approved: 0, pending_approval: 1, revoked: 0 },
        });

        const catalogItemWeather = {
          id: "acme/weather",
          preferred_source_id: "official",
          name: "Weather Strip",
          summary: "Menu bar weather forecast pill and daily outlook",
          category: "widgets",
          latest_version: "1.3.0",
          icon: {
            kind: "blob_handle",
            token: "plugin-weather-icon",
            mime: "image/png",
            byte_len: greenPng.length,
          },
          has_icon: true,
          update_available: true,
          installed: pendingWeatherPlugin,
          sources: [
            {
              source_id: "official",
              source_name: "Official Registry",
              priority: 100,
              latest_version: "1.3.0",
              yanked: false,
              advisories: [],
            },
          ],
        };
        const catalogItemPomo = {
          id: "acme/pomodoro",
          preferred_source_id: "official",
          name: "Focus Timer",
          summary: "Minimal Pomodoro countdown bar widget",
          category: "productivity",
          latest_version: "0.4.0",
          icon: {
            kind: "blob_handle",
            token: "plugin-pomo-icon",
            mime: "image/png",
            byte_len: bluePng.length,
          },
          has_icon: true,
          update_available: false,
          installed: null,
          sources: [
            {
              source_id: "official",
              source_name: "Official Registry",
              priority: 100,
              latest_version: "0.4.0",
              yanked: false,
              advisories: [],
            },
          ],
        };

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-store-12c",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Store Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.notifications": {
                  available: true,
                  dnd: false,
                  popups: [chat1, chat2, buildA, buildB, mailApp],
                  history: [chat1, chat2, buildA, buildB, mailApp],
                },
              },
              publicTopicSubscriptions: [
                {
                  topic: "plugins",
                  id: 30,
                  atMs: subscribePluginsAtMs,
                  data: storePluginsTopic,
                },
              ],
              extraPublicSends: [
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 35,
                  method: "topic.unsubscribe",
                  params: { topic: "plugins" },
                }),
              ],
              extraPublicEvents: [
                {
                  kind: "message",
                  atMs: unsubPluginsAtMs,
                  text: JSON.stringify({ jsonrpc: "2.0", id: 35, result: {} }),
                },
              ],
              topicUpdates: [
                {
                  atMs: replacedTopicAtMs,
                  topic: "desktop.notifications",
                  revision: 2,
                  data: {
                    available: true,
                    dnd: false,
                    popups: [replacedChat1, buildA, buildB, mailApp],
                    history: [replacedChat1, buildA, buildB, mailApp],
                  },
                },
                {
                  atMs: clearAllToastsAtMs,
                  topic: "desktop.notifications",
                  revision: 3,
                  data: {
                    available: true,
                    dnd: false,
                    popups: [],
                    history: [replacedChat1, buildA, buildB, mailApp],
                  },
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
                  atMs: dismissReplyAtMs,
                  result: { data: { dismissed_ids: [702], skipped: 1 } },
                },
                {
                  id: 27,
                  name: "notifications.set-paused",
                  payload: { paused: true },
                  atMs: pauseTrueAtMs,
                },
                {
                  id: 28,
                  name: "notifications.set-paused",
                  payload: { paused: false },
                  atMs: pauseFalseAtMs,
                },
                {
                  id: 29,
                  name: "wallpaper.list",
                  payload: { offset: 0, limit: 16 },
                  atMs: wallpaperListAtMs,
                  result: { data: { items: [], total: 0 } },
                },
                {
                  id: 31,
                  name: "plugins.catalog.list",
                  payload: { query: "", offset: 0, limit: 30 },
                  atMs: catalogList1AtMs,
                  result: {
                    data: {
                      total: 2,
                      offset: 0,
                      limit: 30,
                      items: [catalogItemWeather, catalogItemPomo],
                    },
                  },
                },
                {
                  id: 32,
                  name: "plugins.catalog.list",
                  payload: { query: "", offset: 0, limit: 30 },
                  atMs: catalogList2AtMs,
                  result: {
                    data: {
                      total: 2,
                      offset: 0,
                      limit: 30,
                      items: [catalogItemWeather, catalogItemPomo],
                    },
                  },
                },
                {
                  socket: "host",
                  id: 3,
                  name: "plugins.catalog.fetch-blob",
                  payload: { token: "plugin-weather-icon" },
                  atMs: weatherIcon1AtMs,
                  result: {
                    data: { mime: "image/png", byte_len: greenPng.length, bytes: greenPng },
                  },
                },
                {
                  socket: "host",
                  id: 4,
                  name: "plugins.catalog.fetch-blob",
                  payload: { token: "plugin-weather-icon" },
                  atMs: weatherIcon2AtMs,
                  result: {
                    data: { mime: "image/png", byte_len: greenPng.length, bytes: greenPng },
                  },
                },
                {
                  socket: "host",
                  id: 5,
                  name: "plugins.catalog.fetch-blob",
                  payload: { token: "plugin-pomo-icon" },
                  atMs: pomoIconAtMs,
                  result: { data: { mime: "image/png", byte_len: bluePng.length, bytes: bluePng } },
                },
                {
                  id: 33,
                  name: "plugins.catalog.detail",
                  payload: { id: "acme/weather" },
                  atMs: catalogDetailAtMs,
                  result: {
                    data: {
                      id: "acme/weather",
                      preferred_source_id: "official",
                      name: "Weather Strip",
                      summary: "Menu bar weather forecast pill and daily outlook",
                      category: "widgets",
                      latest_version: "1.3.0",
                      installed: pendingWeatherPlugin,
                      installed_capabilities: {
                        host: {
                          commands: [],
                          imagePrefixes: [],
                          unixSockets: [],
                          namedSockets: [],
                          shellSurfaces: false,
                          controlChannel: false,
                        },
                        bus: {
                          topicsRead: ["desktop.notifications"],
                          topicsPublish: [],
                          commandsRegister: ["weather.refresh"],
                          inhibitors: false,
                        },
                      },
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
                          icon: {
                            kind: "blob_handle",
                            token: "plugin-weather-icon",
                            mime: "image/png",
                            byte_len: greenPng.length,
                          },
                          screenshots: [
                            {
                              media: {
                                kind: "blob_handle",
                                token: "plugin-weather-shot",
                                mime: "image/png",
                                byte_len: shotPng.length,
                              },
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
                  id: 34,
                  name: "plugins.audit",
                  payload: { id: "acme/weather" },
                  atMs: pluginAuditAtMs,
                  result: {
                    data: {
                      plugin: pendingWeatherPlugin,
                      diff: {
                        added: {
                          host: {
                            commands: [],
                            imagePrefixes: [],
                            unixSockets: [],
                            namedSockets: [],
                            shellSurfaces: false,
                            controlChannel: false,
                          },
                          bus: {
                            topicsRead: ["desktop.notifications"],
                            topicsPublish: [],
                            commandsRegister: ["weather.refresh"],
                            inhibitors: false,
                          },
                        },
                        removed: {
                          host: {
                            commands: [],
                            imagePrefixes: [],
                            unixSockets: [],
                            namedSockets: [],
                            shellSurfaces: false,
                            controlChannel: false,
                          },
                          bus: {
                            topicsRead: [],
                            topicsPublish: [],
                            commandsRegister: [],
                            inhibitors: false,
                          },
                        },
                      },
                      net_added_host_capabilities: {
                        commands: [],
                        imagePrefixes: [],
                        unixSockets: [],
                        namedSockets: [],
                        shellSurfaces: false,
                        controlChannel: false,
                      },
                      current_content_digest: "sha256:aaa111bbb222",
                      digest_matches: true,
                      requested_capabilities: {
                        host: {
                          commands: [],
                          imagePrefixes: [],
                          unixSockets: [],
                          namedSockets: [],
                          shellSurfaces: false,
                          controlChannel: false,
                        },
                        bus: {
                          topicsRead: ["desktop.notifications"],
                          topicsPublish: [],
                          commandsRegister: ["weather.refresh"],
                          inhibitors: false,
                        },
                      },
                    },
                  },
                },
                {
                  socket: "host",
                  id: 6,
                  name: "plugins.catalog.fetch-blob",
                  payload: { token: "plugin-weather-icon" },
                  atMs: weatherIcon3AtMs,
                  result: {
                    data: { mime: "image/png", byte_len: greenPng.length, bytes: greenPng },
                  },
                },
                {
                  socket: "host",
                  id: 7,
                  name: "plugins.catalog.fetch-blob",
                  payload: { token: "plugin-weather-shot" },
                  atMs: detailShotAtMs,
                  result: { data: { mime: "image/png", byte_len: shotPng.length, bytes: shotPng } },
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-store-12c",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 5, 0);

        // 1. 12C identical app_name split cleanly by distinct app_key; 4th distinct app omitted
        const toastsIdentity = readCapture(out, "notification-toasts", "toasts-12c-identity");
        expect(treeNode(toastsIdentity.tree, "toast-card-701").boundsLogical).toBeDefined();
        expect(treeNode(toastsIdentity.tree, "toast-group-toggle-701").boundsLogical).toBeDefined();
        expect(treeNode(toastsIdentity.tree, "toast-deck-peek-701").boundsLogical).toBeDefined();
        expect(treeNode(toastsIdentity.tree, "toast-card-703").boundsLogical).toBeDefined();
        expect(treeNode(toastsIdentity.tree, "toast-card-704").boundsLogical).toBeDefined();
        expect(toastsIdentity.tree.nodes.some((n) => n.testId === "toast-card-705")).toBe(false);

        // Atomic dismiss-popups preserves mid-dismiss replacement with bumped revision
        const toastsReplaced = readCapture(out, "notification-toasts", "toasts-12c-replaced");
        expect(treeNode(toastsReplaced.tree, "toast-card-701").boundsLogical).toBeDefined();
        expect(
          toastsReplaced.tree.nodes.some((n) => n.text === "Message 1 replaced mid-dismiss"),
        ).toBe(true);
        expect(toastsReplaced.tree.nodes.some((n) => n.testId === "toast-card-702")).toBe(false);

        // 2. 22I Plugin Store (Discover + PNG blob icon + honest Pending apply banner)
        const storeCap = readCapture(out, "settings-window", "plugins-store-22i");
        expect(treeNode(storeCap.tree, "settings-plugins-root").boundsLogical).toBeDefined();
        expect(treeNode(storeCap.tree, "plugins-runtime-banner").boundsLogical).toBeDefined();
        expect(
          storeCap.tree.nodes.some((n) => (n.text ?? "").includes("bun run build:shell")),
        ).toBe(true);
        expect(treeNode(storeCap.tree, "plugin-card-acme/weather").boundsLogical).toBeDefined();
        expect(treeNode(storeCap.tree, "plugin-card-acme/pomodoro").boundsLogical).toBeDefined();

        // 3. 22K Plugin Detail (real PNG icon + screenshot BlobHandle + approval dialog)
        const detailCap = readCapture(out, "settings-window", "plugin-detail-22k");
        expect(treeNode(detailCap.tree, "plugin-detail-view").boundsLogical).toBeDefined();
        const detailIconBounds = treeNode(detailCap.tree, "plugin-detail-icon").boundsDevice!;
        expect(
          pixel(
            detailCap.image,
            Math.round(detailIconBounds.x + detailIconBounds.width / 2),
            Math.round(detailIconBounds.y + detailIconBounds.height / 2),
          ),
        ).toEqual([0x22, 0xc5, 0x5e, 255]);
        const detailShotBounds = treeNode(
          detailCap.tree,
          "plugin-detail-screenshot-img",
        ).boundsDevice!;
        expect(
          pixel(
            detailCap.image,
            Math.round(detailShotBounds.x + detailShotBounds.width / 2),
            Math.round(detailShotBounds.y + detailShotBounds.height / 2),
          ),
        ).toEqual([0xea, 0xb3, 0x08, 255]);

        const approveCap = readCapture(out, "settings-window", "plugin-approve-modal");
        expect(treeNode(approveCap.tree, "plugin-approval-dialog").boundsLogical).toBeDefined();
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "L4 Interactive Regressions: Focus-Gated Slider Wheel, Batteryless QS Power Profile Drawer & Hidden-Tray Right-Click Handoff",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-design-interactions-",
      );
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const trayDropbox = {
          id: "dropbox-99",
          app_id: "dropbox",
          title: "Dropbox",
          icon_name: "dropbox",
          icon: null,
          category: "ApplicationStatus",
          status: "Active",
          tooltip: null,
          item_is_menu: false,
          menu: {
            revision: 1,
            root: {
              id: 0,
              label: null,
              enabled: true,
              visible: true,
              separator: false,
              toggle_type: null,
              toggle_state: null,
              icon_name: null,
              children: [
                {
                  id: 1,
                  label: "Pause syncing",
                  enabled: true,
                  visible: true,
                  separator: false,
                  toggle_type: null,
                  toggle_state: null,
                  icon_name: null,
                  children: [],
                },
              ],
            },
          },
        };
        const traySteam = {
          id: "steam-42",
          app_id: "steam",
          title: "Steam",
          icon_name: "steam",
          icon: null,
          category: "ApplicationStatus",
          status: "Active",
          tooltip: null,
          item_is_menu: false,
          menu: null,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // Part (b): Batteryless desktop Quick Settings -> expand Power Profile drawer inline, select, live update, cycle, and auto-collapse to Unavailable.
        timeline.step({
          id: "open-qs",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-quick-settings" },
          button: "primary",
        });
        timeline.advance("qs-open-settle", 450);
        timeline.step({
          id: "capture-qs-desktop-collapsed",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-desktop-collapsed",
        });

        timeline.step({
          id: "expand-profile-drawer",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-open-profile" },
          button: "primary",
        });
        timeline.advance("profile-drawer-open-settle", 450);
        timeline.step({
          id: "capture-qs-profile-expanded",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-profile-expanded",
        });

        const setPerfAtMs = timeline.after(15);
        const powerPerfUpdateAtMs = timeline.after(30);
        timeline.step({
          id: "select-profile-performance",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-profile-option-performance" },
          button: "primary",
        });
        timeline.advance("profile-perf-settle", 200);
        timeline.step({
          id: "capture-qs-profile-perf",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-profile-perf",
        });

        const cycleBalancedAtMs = timeline.after(15);
        const powerBalancedUpdateAtMs = timeline.after(30);
        timeline.step({
          id: "cycle-profile-left-click",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-tile-profile" },
          button: "primary",
        });
        timeline.advance("profile-cycle-settle", 200);
        timeline.step({
          id: "capture-qs-profile-cycled",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-profile-cycled",
        });

        const powerUnavailableUpdateAtMs = timeline.after(15);
        timeline.advance("profile-unavailable-settle", 450);
        timeline.step({
          id: "capture-qs-profile-unavailable",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "qs-profile-unavailable",
        });

        // Part (a): Overflowing Sound subpage -> unfocused wheel scrolls (0 commands), pointer click focuses -> wheel adjusts volume (no scroll), Tab blur resumes scroll, Tab focus adjusts second slider, blur resumes scroll.
        timeline.step({
          id: "open-sound-subpage",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-open-sound" },
          button: "primary",
        });
        timeline.advance("sound-open-settle", 450);
        timeline.step({
          id: "capture-sound-initial",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-initial",
        });

        timeline.step({
          id: "sound-wheel-unfocused-down",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-1" },
          delta: { x: 0, y: 120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-unfocused-settle", 450);
        timeline.step({
          id: "capture-sound-unfocused-scrolled",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-unfocused-scrolled",
        });

        timeline.step({
          id: "sound-wheel-unfocused-up",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-2" },
          delta: { x: 0, y: -120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-back-settle", 450);
        timeline.step({
          id: "capture-sound-scrolled-back",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-scrolled-back",
        });

        // Pointer click on 50% slider center focuses it cleanly without emitting a spurious volume change.
        timeline.step({
          id: "focus-slider-1-click",
          op: "pointer.click",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-1" },
          button: "primary",
        });
        timeline.advance("focus-slider-1-settle", 40);
        const slider1WheelAtMs = timeline.after(15);
        timeline.step({
          id: "sound-wheel-focused-1",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-1" },
          delta: { x: 0, y: 120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-focused-1-settle", 350);
        timeline.step({
          id: "capture-sound-focused-1",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-focused-1",
        });

        // Blur slider 1 via Tab -> next focusable control (sink 2 card), then wheel over slider 1 resumes scrolling with 0 volume commands.
        timeline.step({
          id: "blur-slider-1-tab",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Tab",
        });
        timeline.advance("blur-slider-1-settle", 40);
        timeline.step({
          id: "sound-wheel-after-blur-down",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-1" },
          delta: { x: 0, y: 120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-after-blur-settle", 450);
        timeline.step({
          id: "capture-sound-blurred-scrolled",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-blurred-scrolled",
        });

        // Scroll back to top and Tab onto slider 2 (Tab -> sink 2 mute button -> sink 2 slider).
        timeline.step({
          id: "sound-wheel-after-blur-up",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-2" },
          delta: { x: 0, y: -120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-reset-2", 450);
        timeline.step({
          id: "tab-to-sink2-mute",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Tab",
        });
        timeline.step({
          id: "tab-to-sink2-slider",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Tab",
        });
        timeline.advance("tab-to-sink2-slider-settle", 40);
        const slider2WheelAtMs = timeline.after(15);
        timeline.step({
          id: "sound-wheel-focused-2",
          op: "wheel",
          target: { surface: "panel-quick-settings", testId: "qs-audio-sink-slider-2" },
          delta: { x: 0, y: 120, unit: "pixels" },
        });
        timeline.advance("sound-wheel-focused-2-settle", 350);
        timeline.step({
          id: "capture-sound-focused-2",
          op: "capture",
          surface: "panel-quick-settings",
          captureId: "sound-focused-2",
        });

        timeline.step({
          id: "dismiss-qs-after-sound",
          op: "key.press",
          surface: "panel-quick-settings",
          key: "Escape",
        });
        timeline.advance("qs-dismiss-settle", 260);

        // Part (c): Hidden-tray secondary-click handoff -> tray-menu stays open + single tray.menu-item; menu-less secondary click closes overflow + single tray.context-menu.
        timeline.step({
          id: "open-tray-overflow-1",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-tray-overflow-toggle" },
          button: "primary",
        });
        timeline.advance("tray-overflow-1-settle", 400);
        timeline.step({
          id: "capture-tray-overflow-1",
          op: "capture",
          surface: "tray-overflow",
          captureId: "tray-overflow-1",
        });

        timeline.step({
          id: "right-click-overflow-dropbox",
          op: "pointer.click",
          target: { surface: "tray-overflow", testId: "tray-overflow-item-dropbox-99" },
          button: "secondary",
        });
        timeline.advance("tray-menu-right-click-settle", 400);
        timeline.step({ id: "after-right-click-dropbox", op: "monitors.set", monitors: [monitor] });
        timeline.step({
          id: "capture-tray-menu-right-click",
          op: "capture",
          surface: "tray-menu",
          captureId: "tray-menu-right-click",
        });

        const menuItemClickAtMs = timeline.after(15);
        timeline.step({
          id: "click-tray-menu-item",
          op: "pointer.click",
          target: { surface: "tray-menu", testId: "tray-menu-item-1" },
          button: "primary",
        });
        timeline.advance("tray-menu-item-settle", 260);

        timeline.step({
          id: "open-tray-overflow-2",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-tray-overflow-toggle" },
          button: "primary",
        });
        timeline.advance("tray-overflow-2-settle", 400);
        const contextMenuAtMs = timeline.after(15);
        timeline.step({
          id: "right-click-overflow-steam",
          op: "pointer.click",
          target: { surface: "tray-overflow", testId: "tray-overflow-item-steam-42" },
          button: "secondary",
        });
        timeline.advance("tray-menuless-settle", 120);
        timeline.step({
          id: "after-menuless-right-click",
          op: "monitors.set",
          monitors: [monitor],
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-design-interactions",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Desktop Monitor",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                settings: {
                  general: { offline_mode: false, log_level: "info" },
                  bar: {
                    position: "top",
                    style: "floating",
                    gaps: 14,
                    edge_overrides: { top: null, right: null, bottom: null, left: null },
                    launcher_enabled: true,
                    dock_enabled: false,
                    clock_24h: true,
                    clock_seconds: false,
                    tray: {
                      default_action: "show",
                      rules: {
                        dropbox: "collapse",
                        steam: "collapse",
                      },
                    },
                  },
                  theme: {
                    mode: "dark",
                    variant: "tonal",
                    seed_color: null,
                    backend: "builtin",
                    gtk_linking: false,
                  },
                  ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
                  polkit: { enabled: true },
                  wallpaper: {
                    directories: [],
                    fit: "cover",
                    sync_theme: true,
                    slideshow_seconds: 300,
                  },
                  pre_action_fade_seconds: 0,
                  configured_plugins: [],
                },
                "desktop.tray": {
                  available: true,
                  items: [trayDropbox, traySteam],
                },
                "system.power": {
                  available: true,
                  on_ac: true,
                  battery: null,
                  profiles: {
                    available: true,
                    active_profile: "balanced",
                    profiles: ["performance", "balanced", "power-saver"],
                  },
                },
                "system.audio": {
                  availability: "available",
                  default_sink: "sink-1",
                  default_source: "source-1",
                  sinks: [
                    {
                      index: 1,
                      name: "sink-1",
                      description: "Studio Speakers",
                      volume: 0.5,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 2,
                      name: "sink-2",
                      description: "Desk Headphones",
                      volume: 0.5,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 3,
                      name: "sink-3",
                      description: "HDMI Monitor Audio",
                      volume: 0.6,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 4,
                      name: "sink-4",
                      description: "USB DAC",
                      volume: 0.7,
                      muted: false,
                      channels: 2,
                    },
                    {
                      index: 5,
                      name: "sink-5",
                      description: "Bluetooth Receiver",
                      volume: 0.4,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [
                    {
                      index: 10,
                      name: "source-1",
                      description: "Desk Mic",
                      volume: 0.8,
                      muted: false,
                      channels: 1,
                    },
                    {
                      index: 11,
                      name: "source-2",
                      description: "Webcam Mic",
                      volume: 0.5,
                      muted: false,
                      channels: 1,
                    },
                  ],
                  sink_inputs: [
                    {
                      index: 20,
                      name: "Playback",
                      application: "Firefox",
                      device_index: 1,
                      channels: 2,
                      volume: 0.75,
                      muted: false,
                      corked: false,
                      volume_writable: true,
                    },
                    {
                      index: 21,
                      name: "Playback",
                      application: "Spotify",
                      device_index: 1,
                      channels: 2,
                      volume: 0.65,
                      muted: false,
                      corked: false,
                      volume_writable: true,
                    },
                    {
                      index: 22,
                      name: "Playback",
                      application: "mpv",
                      device_index: 1,
                      channels: 2,
                      volume: 0.85,
                      muted: false,
                      corked: false,
                      volume_writable: true,
                    },
                  ],
                  source_outputs: [],
                },
              },
              topicUpdates: [
                {
                  atMs: powerPerfUpdateAtMs,
                  topic: "system.power",
                  revision: 2,
                  data: {
                    available: true,
                    on_ac: true,
                    battery: null,
                    profiles: {
                      available: true,
                      active_profile: "performance",
                      profiles: ["performance", "balanced", "power-saver"],
                    },
                  },
                },
                {
                  atMs: powerBalancedUpdateAtMs,
                  topic: "system.power",
                  revision: 3,
                  data: {
                    available: true,
                    on_ac: true,
                    battery: null,
                    profiles: {
                      available: true,
                      active_profile: "balanced",
                      profiles: ["performance", "balanced", "power-saver"],
                    },
                  },
                },
                {
                  atMs: powerUnavailableUpdateAtMs,
                  topic: "system.power",
                  revision: 4,
                  data: {
                    available: true,
                    on_ac: true,
                    battery: null,
                    profiles: {
                      available: false,
                      active_profile: null,
                      profiles: [],
                    },
                  },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "power.set-profile",
                  payload: { profile: "performance" },
                  atMs: setPerfAtMs,
                },
                {
                  id: 27,
                  name: "power.set-profile",
                  payload: { profile: "balanced" },
                  atMs: cycleBalancedAtMs,
                },
                {
                  id: 28,
                  name: "audio.set-volume",
                  payload: { kind: "sink", index: 1, volume: 0.45 },
                  atMs: slider1WheelAtMs,
                },
                {
                  id: 29,
                  name: "audio.set-volume",
                  payload: { kind: "sink", index: 2, volume: 0.45 },
                  atMs: slider2WheelAtMs,
                },
                {
                  id: 30,
                  name: "tray.menu-item",
                  payload: { id: "dropbox-99", menu_id: 1 },
                  atMs: menuItemClickAtMs,
                },
                {
                  id: 31,
                  name: "tray.context-menu",
                  payload: { id: "steam-42" },
                  atMs: contextMenuAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-design-interactions",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
                "input.wheel",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 13, 0);

        // Verify Part (b): Batteryless desktop Quick Settings Power Profile drawer
        const qsCollapsed = readCapture(out, "panel-quick-settings", "qs-desktop-collapsed");
        expect(qsCollapsed.tree.nodes.some((n) => n.testId === "qs-battery-row")).toBe(false);
        expect(qsCollapsed.tree.nodes.some((n) => n.testId === "qs-profile-menu")).toBe(false);
        expect(qsCollapsed.tree.nodes.some((n) => n.text === "Balanced")).toBe(true);

        const qsExpanded = readCapture(out, "panel-quick-settings", "qs-profile-expanded");
        expect(treeNode(qsExpanded.tree, "qs-profile-menu").boundsLogical).toBeDefined();
        expect(
          treeNode(qsExpanded.tree, "qs-profile-option-performance").boundsLogical,
        ).toBeDefined();
        expect(treeNode(qsExpanded.tree, "qs-profile-option-balanced").boundsLogical).toBeDefined();
        expect(
          treeNode(qsExpanded.tree, "qs-profile-option-power-saver").boundsLogical,
        ).toBeDefined();
        for (const node of qsExpanded.tree.nodes) {
          if (node.scrollMetrics) {
            expect(
              node.scrollMetrics.overflowY,
              "expanded Power Profile drawer stays zero-scroll",
            ).toBe(false);
          }
        }

        const qsPerf = readCapture(out, "panel-quick-settings", "qs-profile-perf");
        expect(qsPerf.tree.nodes.some((n) => n.text === "Performance")).toBe(true);

        const qsCycled = readCapture(out, "panel-quick-settings", "qs-profile-cycled");
        expect(qsCycled.tree.nodes.some((n) => n.text === "Balanced")).toBe(true);

        const qsUnavailable = readCapture(out, "panel-quick-settings", "qs-profile-unavailable");
        expect(qsUnavailable.tree.nodes.some((n) => n.testId === "qs-profile-menu")).toBe(false);
        expect(qsUnavailable.tree.nodes.some((n) => n.text === "Unavailable")).toBe(true);
        expect(qsUnavailable.tree.nodes.some((n) => n.text === "balanced")).toBe(false);

        // Verify Part (a): Focus-gated M3Slider wheel on overflowing Sound subpage
        const soundInitial = readCapture(out, "panel-quick-settings", "sound-initial");
        const soundScroll = treeNode(soundInitial.tree, "qs-page-sound");
        expect(soundScroll.scrollMetrics?.overflowY, "Sound subpage overflows vertically").toBe(
          true,
        );
        expect(soundScroll.scrollMetrics?.offsetY ?? 0).toBe(0);
        const yInitial = treeNode(soundInitial.tree, "qs-audio-sink-1").boundsLogical!.y;

        const soundUnfocused = readCapture(out, "panel-quick-settings", "sound-unfocused-scrolled");
        const unfocusedOffset =
          treeNode(soundUnfocused.tree, "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(
          unfocusedOffset,
          "wheel over unfocused slider scrolls outer scroll container",
        ).toBeGreaterThan(80);
        expect(treeNode(soundUnfocused.tree, "qs-audio-sink-1").boundsLogical!.y).toBeLessThan(
          yInitial - 80,
        );

        const soundBack = readCapture(out, "panel-quick-settings", "sound-scrolled-back");
        const backOffset = treeNode(soundBack.tree, "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(backOffset, "wheel up restores scroll offset near top").toBeLessThanOrEqual(2);

        // Notice: focused wheel uses delta.y = +120 (downward scroll direction) while offsetY stays pinned at 0!
        const soundFocused1 = readCapture(out, "panel-quick-settings", "sound-focused-1");
        const focused1Offset =
          treeNode(soundFocused1.tree, "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(
          Math.abs(focused1Offset - backOffset),
          "wheel on pointer-focused slider adjusts volume without scrolling",
        ).toBeLessThanOrEqual(1);

        const soundBlurred = readCapture(out, "panel-quick-settings", "sound-blurred-scrolled");
        const blurredOffset =
          treeNode(soundBlurred.tree, "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(blurredOffset, "wheel over slider resumes scrolling after blur").toBeGreaterThan(80);

        const soundFocused2 = readCapture(out, "panel-quick-settings", "sound-focused-2");
        const focused2Offset =
          treeNode(soundFocused2.tree, "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(
          focused2Offset,
          "wheel on Tab-focused slider adjusts volume without scrolling",
        ).toBeLessThanOrEqual(2);

        // Verify Part (c): Hidden-tray secondary-click handoff & menu-less single context-menu dispatch
        const overflowCap = readCapture(out, "tray-overflow", "tray-overflow-1");
        expect(
          Math.round(treeNode(overflowCap.tree, "tray-overflow-card").boundsLogical!.width),
        ).toBe(90);
        expect(
          treeNode(overflowCap.tree, "tray-overflow-item-dropbox-99").boundsLogical,
        ).toBeDefined();
        expect(
          treeNode(overflowCap.tree, "tray-overflow-item-steam-42").boundsLogical,
        ).toBeDefined();

        const surfacesAfterRightClick = previewSurfaces(out, "after-right-click-dropbox");
        expect(surfacesAfterRightClick).toContain("tray-menu");
        expect(surfacesAfterRightClick).not.toContain("tray-overflow");

        const trayMenuCap = readCapture(out, "tray-menu", "tray-menu-right-click");
        expect(treeNode(trayMenuCap.tree, "tray-menu-card").boundsLogical).toBeDefined();
        expect(treeNode(trayMenuCap.tree, "tray-menu-item-1").boundsLogical).toBeDefined();

        const surfacesAfterMenuless = previewSurfaces(out, "after-menuless-right-click");
        expect(surfacesAfterMenuless).not.toContain("tray-overflow");
        expect(surfacesAfterMenuless).not.toContain("tray-menu");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "MediaPanel & StatusBar animated waveform icon: throttled ~24fps bar wave, static cover fallback, mute suppression, and resting restoration",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-media-eq-");
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // StatusBar bar-media-eq animates at throttled ~24fps (42ms steps) while playing & unmuted.
        timeline.step({
          id: "capture-bar-audible-0",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-audible-0",
        });
        timeline.advance("bar-audible-step", 180);
        timeline.step({
          id: "capture-bar-audible-1",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-audible-1",
        });

        // MediaPanel playing pill (12px) breathes while static cover fallback (28px musicNote) and paused pill stay still.
        const mediaRefreshAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-open-settle", 400);
        timeline.step({
          id: "capture-media-audible-0",
          op: "capture",
          surface: "panel-media",
          captureId: "media-audible-0",
        });
        timeline.advance("media-audible-step", 180);
        timeline.step({
          id: "capture-media-audible-1",
          op: "capture",
          surface: "panel-media",
          captureId: "media-audible-1",
        });

        // Muting default sink dims StatusBar icon and restores canonical mediaEq resting silhouette at 0% idle CPU.
        const muteAtMs = timeline.after(10);
        timeline.advance("mute-deliver", 10);
        timeline.advance("mute-spring-settle", 380);
        timeline.step({
          id: "capture-bar-muted-0",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-muted-0",
        });
        timeline.step({
          id: "capture-media-muted-0",
          op: "capture",
          surface: "panel-media",
          captureId: "media-muted-0",
        });
        timeline.advance("muted-hold", 180);
        timeline.step({
          id: "capture-bar-muted-1",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "bar-muted-1",
        });
        timeline.step({
          id: "capture-media-muted-1",
          op: "capture",
          surface: "panel-media",
          captureId: "media-muted-1",
        });

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-media-eq",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Primary",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      id: "spotify",
                      identity: "Spotify",
                      playback_status: "playing",
                      position_us: 45_000_000,
                      capabilities: {
                        can_control: true,
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Glass Harbor",
                        artists: ["Kiasmos"],
                        album: "Loop",
                        length_us: 180_000_000,
                      },
                    },
                    {
                      id: "firefox",
                      identity: "Firefox",
                      playback_status: "paused",
                      position_us: 12_000_000,
                      capabilities: {
                        can_control: true,
                        can_play: true,
                        can_pause: true,
                        can_go_next: true,
                        can_go_previous: true,
                        can_seek: true,
                      },
                      metadata: {
                        title: "Paused Talk",
                        artists: ["Podcast"],
                        album: null,
                        length_us: 300_000_000,
                      },
                    },
                  ],
                },
                "system.audio": {
                  availability: "available",
                  default_sink: "speakers",
                  default_source: null,
                  sinks: [
                    {
                      index: 1,
                      name: "speakers",
                      description: "Studio Speakers",
                      volume: 0.65,
                      muted: false,
                      channels: 2,
                    },
                  ],
                  sources: [],
                  sink_inputs: [],
                  source_outputs: [],
                },
              },
              topicUpdates: [
                {
                  atMs: muteAtMs,
                  topic: "system.audio",
                  revision: 2,
                  data: {
                    availability: "available",
                    default_sink: "speakers",
                    default_source: null,
                    sinks: [
                      {
                        index: 1,
                        name: "speakers",
                        description: "Studio Speakers",
                        volume: 0.65,
                        muted: true,
                        channels: 2,
                      },
                    ],
                    sources: [],
                    sink_inputs: [],
                    source_outputs: [],
                  },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: mediaRefreshAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-media-eq",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 8, 0);

        const barAudible0 = readCapture(out, "bar-dp-1", "bar-audible-0");
        const barAudible1 = readCapture(out, "bar-dp-1", "bar-audible-1");
        const mediaAudible0 = readCapture(out, "panel-media", "media-audible-0");
        const mediaAudible1 = readCapture(out, "panel-media", "media-audible-1");
        const barMuted0 = readCapture(out, "bar-dp-1", "bar-muted-0");
        const barMuted1 = readCapture(out, "bar-dp-1", "bar-muted-1");
        const mediaMuted0 = readCapture(out, "panel-media", "media-muted-0");
        const mediaMuted1 = readCapture(out, "panel-media", "media-muted-1");

        const barEqBounds = treeNode(barAudible0.tree, "bar-media-eq").boundsDevice!;
        expect(
          diffRegionPixels(barAudible0.image, barAudible1.image, barEqBounds),
          "StatusBar bar-media-eq animates across 42ms steps while audible",
        ).toBeGreaterThan(0);

        expect(
          diffRegionPixels(
            mediaAudible0.image,
            mediaAudible1.image,
            treeNode(mediaAudible0.tree, "media-cover-fallback").boundsDevice!,
          ),
          "MediaPanel 28px musicNote cover fallback remains stationary",
        ).toBe(0);
        expect(
          diffRegionPixels(
            mediaAudible0.image,
            mediaAudible1.image,
            treeNode(mediaAudible0.tree, "media-player-eq-spotify").boundsDevice!,
          ),
          "MediaPanel 12px playing pill waveform animates while audible",
        ).toBeGreaterThan(0);
        expect(
          diffRegionPixels(
            mediaAudible0.image,
            mediaAudible1.image,
            treeNode(mediaAudible0.tree, "media-player-eq-firefox").boundsDevice!,
          ),
          "MediaPanel 12px paused pill waveform remains stationary",
        ).toBe(0);

        expect(
          diffRegionPixels(barAudible0.image, barMuted0.image, barEqBounds),
          "StatusBar bar-media-eq updates visually when default sink is muted",
        ).toBeGreaterThan(0);
        expect(
          diffRegionPixels(barMuted0.image, barMuted1.image, barEqBounds),
          "StatusBar bar-media-eq settles to 0 diff after mute restoration",
        ).toBe(0);
        expect(
          diffRegionPixels(
            mediaMuted0.image,
            mediaMuted1.image,
            treeNode(mediaMuted0.tree, "media-player-eq-spotify").boundsDevice!,
          ),
          "MediaPanel 12px pill settles to 0 diff when muted",
        ).toBe(0);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "MediaPanel wavy progress: 3px/36px slow wave, media.set-position click seek, and full-width thumbless unknown-duration stream",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-media-wave-");
      try {
        const fixture = join(workspace, "fixture.json");
        const scenario = join(workspace, "scenario.json");
        const monitor = {
          id: "DP-1",
          name: "DP-1",
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          scale: 1,
        };

        const timeline = createVirtualTimeline();
        timeline.step({ id: "outputs", op: "monitors.set", monitors: [monitor] });
        timeline.advance("daemon-events", 30);
        timeline.step({ id: "ready", op: "settle" });

        // 1. Known-duration playing track: opening MediaPanel triggers media.refresh; wave animates at 9px/s.
        const refreshKnownAtMs = timeline.after(20);
        timeline.step({
          id: "open-media",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "bar-media" },
          button: "primary",
        });
        timeline.advance("media-open-settle", 400);
        timeline.step({
          id: "capture-media-known-0",
          op: "capture",
          surface: "panel-media",
          captureId: "media-known-0",
        });
        timeline.advance("media-wave-step", 300);
        timeline.step({
          id: "capture-media-known-1",
          op: "capture",
          surface: "panel-media",
          captureId: "media-known-1",
        });

        // Clicking center of seekable track invokes media.set-position with 50% of 180s = 90s.
        const setPosAtMs = timeline.after(20);
        timeline.step({
          id: "seek-track-center",
          op: "pointer.click",
          target: { surface: "panel-media", testId: "media-progress" },
          button: "primary",
        });
        timeline.advance("seek-settle", 60);

        // 2. Switch to unknown-duration playing stream (length_us: null, position_us: 55s): full-width thumbless wave.
        const unknownPlayAtMs = timeline.after(10);
        timeline.advance("unknown-play-settle", 120);
        timeline.step({
          id: "capture-media-unknown-play-0",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unknown-play-0",
        });
        timeline.advance("unknown-play-step", 300);
        timeline.step({
          id: "capture-media-unknown-play-1",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unknown-play-1",
        });

        // 3. Pause unknown-duration stream: flattens cleanly into full-width static straight line.
        const unknownPauseAtMs = timeline.after(10);
        timeline.advance("unknown-pause-settle", 450);
        timeline.step({
          id: "capture-media-unknown-paused-0",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unknown-paused-0",
        });
        timeline.advance("unknown-pause-hold", 180);
        timeline.step({
          id: "capture-media-unknown-paused-1",
          op: "capture",
          surface: "panel-media",
          captureId: "media-unknown-paused-1",
        });

        const basePlayer = {
          id: "spotify",
          identity: "Spotify",
          capabilities: {
            can_control: true,
            can_play: true,
            can_pause: true,
            can_go_next: true,
            can_go_previous: true,
            can_seek: true,
          },
        };

        writeFileSync(
          fixture,
          JSON.stringify(
            buildShellPreviewFixture({
              id: "z-shell-media-wave",
              initialTopics: {
                "wayland.outputs": {
                  capability: "connected",
                  outputs: [
                    {
                      output_instance_id: 1,
                      name: "DP-1",
                      description: "Primary",
                      make: "Test",
                      model: "1440x900",
                      x: 0,
                      y: 0,
                      width: 1440,
                      height: 900,
                      mode_width: 1440,
                      mode_height: 900,
                      refresh_mhz: 60000,
                      scale: 1,
                      physical_width_mm: null,
                      physical_height_mm: null,
                    },
                  ],
                },
                "desktop.media": {
                  available: true,
                  selected_player_id: "spotify",
                  any_playing: true,
                  cover: null,
                  players: [
                    {
                      ...basePlayer,
                      playback_status: "playing",
                      position_us: 108_000_000,
                      metadata: {
                        title: "Casualty",
                        artists: ["Linkin Park"],
                        album: "From Zero",
                        length_us: 180_000_000,
                        track_id: "/com/spotify/track/1",
                      },
                    },
                  ],
                },
              },
              topicUpdates: [
                {
                  atMs: unknownPlayAtMs,
                  topic: "desktop.media",
                  revision: 2,
                  data: {
                    available: true,
                    selected_player_id: "spotify",
                    any_playing: true,
                    cover: null,
                    players: [
                      {
                        ...basePlayer,
                        playback_status: "playing",
                        position_us: 55_000_000,
                        metadata: {
                          title: "Live Broadcast",
                          artists: ["Radio"],
                          album: null,
                          length_us: null,
                          track_id: null,
                        },
                      },
                    ],
                  },
                },
                {
                  atMs: unknownPauseAtMs,
                  topic: "desktop.media",
                  revision: 3,
                  data: {
                    available: true,
                    selected_player_id: "spotify",
                    any_playing: false,
                    cover: null,
                    players: [
                      {
                        ...basePlayer,
                        playback_status: "paused",
                        position_us: 55_000_000,
                        metadata: {
                          title: "Live Broadcast",
                          artists: ["Radio"],
                          album: null,
                          length_us: 0,
                          track_id: null,
                        },
                      },
                    ],
                  },
                },
              ],
              commands: [
                {
                  id: 26,
                  name: "media.refresh",
                  payload: { player_id: "spotify" },
                  atMs: refreshKnownAtMs,
                },
                {
                  id: 27,
                  name: "media.set-position",
                  payload: { player_id: "spotify", position_us: 90_000_000 },
                  atMs: setPosAtMs,
                },
              ],
            }),
            null,
            2,
          ),
        );

        writeFileSync(
          scenario,
          JSON.stringify(
            {
              schemaVersion: 1,
              id: "z-shell-media-wave",
              requiredCapabilities: [
                "pixels",
                "capture.transparent",
                "surface.multiple",
                "virtual-time",
              ],
              steps: timeline.steps,
            },
            null,
            2,
          ),
        );

        const result = runPreview(published.dist, fixture, scenario, out);
        expectCleanPreview(result, 6, 0);

        const known0 = readCapture(out, "panel-media", "media-known-0");
        const known1 = readCapture(out, "panel-media", "media-known-1");
        const unknownPlay0 = readCapture(out, "panel-media", "media-unknown-play-0");
        const unknownPlay1 = readCapture(out, "panel-media", "media-unknown-play-1");
        const unknownPaused0 = readCapture(out, "panel-media", "media-unknown-paused-0");
        const unknownPaused1 = readCapture(out, "panel-media", "media-unknown-paused-1");

        // Known-duration track displays exact elapsed & duration labels, renders thumb, and animates wave.
        expect(treeNode(known0.tree, "media-time-position").text).toBe("1:48");
        expect(treeNode(known0.tree, "media-time-length").text).toBe("3:00");
        expect(treeNode(known0.tree, "media-progress-thumb").boundsDevice).toBeDefined();
        const trackBounds = treeNode(known0.tree, "media-progress").boundsDevice!;
        expect(
          diffRegionPixels(known0.image, known1.image, trackBounds),
          "known-duration playing wave animates slowly across 300ms",
        ).toBeGreaterThan(0);

        // Verify 3px amplitude deflects at least 3px above & below centerline without crowding the 20px thumb.
        const centerY = Math.round(trackBounds.y + trackBounds.height / 2);
        const bgSample = pixel(
          known0.image,
          Math.round(trackBounds.x + 12),
          Math.round(trackBounds.y + 1),
        );
        let sawUpperCrest = false;
        let sawLowerTrough = false;
        for (let offset = 16; offset < Math.round(trackBounds.width * 0.5); offset += 2) {
          const sx = Math.round(trackBounds.x + offset);
          if (pixelChannelDiff(pixel(known0.image, sx, centerY - 3), bgSample) > 20) {
            sawUpperCrest = true;
          }
          if (pixelChannelDiff(pixel(known0.image, sx, centerY + 3), bgSample) > 20) {
            sawLowerTrough = true;
          }
        }
        expect(sawUpperCrest, "3px wave reaches y - 3 above centerline").toBe(true);
        expect(sawLowerTrough, "3px wave reaches y + 3 below centerline").toBe(true);

        // Unknown-duration track hides thumb, shows "—", animates full-width wave while playing,
        // and settles to a flat static line across both halves when paused.
        expect(treeNode(unknownPlay0.tree, "media-time-position").text).toBe("0:55");
        expect(treeNode(unknownPlay0.tree, "media-time-length").text).toBe("—");
        expect(treeNode(unknownPlay0.tree, "media-progress").role).toBe("progressIndicator");
        expect(() => treeNode(unknownPlay0.tree, "media-progress-thumb")).toThrow();
        expect(treeNode(unknownPaused0.tree, "media-time-length").text).toBe("—");
        expect(treeNode(unknownPaused0.tree, "media-progress").role).toBe("progressIndicator");
        expect(() => treeNode(unknownPaused0.tree, "media-progress-thumb")).toThrow();
        expect(
          diffRegionPixels(unknownPlay0.image, unknownPlay1.image, trackBounds),
          "unknown-duration playing wave animates across 300ms",
        ).toBeGreaterThan(0);
        let sawRightHalfWave = false;
        for (
          let offset = Math.round(trackBounds.width * 0.65);
          offset < Math.round(trackBounds.width * 0.9);
          offset += 2
        ) {
          const sx = Math.round(trackBounds.x + offset);
          if (
            pixelChannelDiff(pixel(unknownPlay0.image, sx, centerY - 3), bgSample) > 20 ||
            pixelChannelDiff(pixel(unknownPlay0.image, sx, centerY + 3), bgSample) > 20
          ) {
            sawRightHalfWave = true;
          }
        }
        expect(
          sawRightHalfWave,
          "unknown-duration playing wave extends full-width into right half",
        ).toBe(true);

        expect(
          diffRegionPixels(unknownPaused0.image, unknownPaused1.image, trackBounds),
          "paused unknown-duration track settles to 0 pixel diff",
        ).toBe(0);
        for (const frac of [0.25, 0.5, 0.75]) {
          const sx = Math.round(trackBounds.x + trackBounds.width * frac);
          expect(
            pixel(unknownPaused0.image, sx, centerY - 6),
            `paused unknown-duration flat above at ${frac}`,
          ).toEqual(bgSample);
          expect(
            pixel(unknownPaused0.image, sx, centerY + 6),
            `paused unknown-duration flat below at ${frac}`,
          ).toEqual(bgSample);
          expect(
            pixelChannelDiff(pixel(unknownPaused0.image, sx, centerY), bgSample),
            `paused unknown-duration line visible at centerline ${frac}`,
          ).toBeGreaterThan(20);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );
});
