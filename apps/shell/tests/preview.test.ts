import { beforeAll, describe, expect } from "bun:test";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildShellApplication } from "@z-shell/composer";
import type { PublishedApplication } from "@hewel/zgui-build";
import type { BarPluginsSettings, BarPosition, NotificationSettings } from "../src/topics.ts";
import {
  DEFAULT_FIXTURE_BAR_SETTINGS,
  buildShellPreviewFixture,
  makeAudioSink,
  makeAudioTopic,
  makeBlobHandle,
  makeClipboardEntry,
  makeClipboardTopic,
  makeIdleRule,
  makeIdleTopic,
  makeImeTopic,
  makeLockTopic,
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
  makeSettings,
  makeTinyPngBytes,
  makeTrayItem,
  makeTrayMenuNode,
  makeWallpaperTopic,
  makeWifiAp,
  makeWindow,
  writePreviewScenario,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
import {
  assertRoundedBlurStrips,
  blurRegionCoversPoint,
  buildPublishedShell,
  centerPixel,
  createPreviewWorkspace,
  createVirtualTimeline,
  diffRegionPixels,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  maxColAlpha,
  maxRowAlpha,
  pixel,
  previewAvailable,
  previewSessionLock,
  previewStep,
  previewSurfaces,
  previewTest,
  readCapture,
  readCaptureFrame,
  repoRoot,
  runPreview as runPreviewBundle,
  sessionLockTrace,
  shellDir,
  treeNode,
  zguiHost,
} from "./preview-harness.ts";

let published!: PublishedApplication;

const runPreview = (fixture: string, scenario: string, out: string) =>
  runPreviewBundle(published.dist, fixture, scenario, out);
const hostCmd = (
  name: string,
  payload: unknown,
  atMs: number,
  extra: Partial<FixtureCommandExpectation> = {},
): FixtureCommandExpectation => ({ socket: "host", name, payload, atMs, ...extra });
const makeTrayMenu = (revision: number, children: readonly Record<string, unknown>[]) => ({
  revision,
  root: makeTrayMenuNode(0, "", { children }),
});
const makeKimpanel = (
  visible: boolean,
  layout: "horizontal" | "vertical",
  extra: Record<string, unknown> = {},
) => ({
  available: true,
  visible,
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
    layout,
  },
  spot_rect: { x: 120, y: 200, w: 0, h: 24, relative: false, scale: 1 },
  ...extra,
});
const nsJson = (rows: readonly (readonly [string, string, string])[]) =>
  JSON.stringify(rows.map(([name, output, namespace]) => ({ name, output, namespace })));

function makeLockCycle(
  lockId: number,
  times: {
    engageAt: number;
    lockedAt: number;
    wrongAt: number;
    rightAt: number;
    unlockingAt: number;
    consumeAt: number;
    unlockedAt: number;
  },
  wrongPw: string,
): { updates: FixtureTopicUpdate[]; commands: FixtureCommandExpectation[] } {
  const token = `unlock-${lockId}`;
  return {
    updates: [
      {
        topic: "session.lock",
        atMs: times.engageAt,
        revision: 2,
        data: makeLockTopic("engaging", lockId),
      },
      {
        topic: "session.lock",
        atMs: times.lockedAt,
        revision: 3,
        data: makeLockTopic("locked", lockId),
      },
      {
        topic: "session.lock",
        atMs: times.unlockingAt,
        revision: 4,
        data: makeLockTopic("unlocking", lockId),
      },
      {
        topic: "session.lock",
        atMs: times.unlockedAt,
        revision: 5,
        data: makeLockTopic("unlocked", null),
      },
    ],
    commands: [
      hostCmd("host.lock-ack", { lock_id: lockId, ui_session_generation: 1 }, times.lockedAt, {
        id: 3,
      }),
      hostCmd(
        "host.lock-authenticate",
        { username: "hewel", password: wrongPw, lock_id: lockId, ui_session_generation: 1 },
        times.wrongAt,
        { id: 4 },
      ),
      hostCmd(
        "host.lock-authenticate",
        { username: "hewel", password: "correct", lock_id: lockId, ui_session_generation: 1 },
        times.rightAt,
        {
          id: 5,
          result: {
            data: {
              token,
              daemon_instance_id: "preview-daemon",
              ui_session_generation: 1,
              lock_id: lockId,
              auth_attempt_id: 2,
            },
          },
        },
      ),
      hostCmd(
        "host.lock-consume-unlock",
        { token, lock_id: lockId, ui_session_generation: 1 },
        times.consumeAt,
        { id: 6 },
      ),
      hostCmd(
        "host.lock-unlock-complete",
        { lock_id: lockId, ui_session_generation: 1 },
        times.unlockedAt,
        { id: 7 },
      ),
    ],
  };
}

function stageShellCopy(workspace: string, dirName = "shell"): string {
  const dir = join(workspace, dirName);
  mkdirSync(dir, { recursive: true });
  for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
    cpSync(join(shellDir, entry), join(dir, entry), { recursive: true });
  }
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

function failHostCommand(
  fixtureValue: ReturnType<typeof buildShellPreviewFixture>,
  id: number,
  code: string,
  message: string,
): void {
  const event = fixtureValue.services.sockets[1]!.events.find(
    (entry) => entry.kind === "message" && JSON.parse(entry.text).id === id,
  );
  expect(event, `host event id=${id}`).toBeDefined();
  event!.text = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

describe("apps/shell preview", () => {
  beforeAll(async () => {
    if (!previewAvailable) return;
    published = await buildPublishedShell();
    expect(published.manifest.id).toBe("dev.zshell.shell");
    expect(published.manifest.capabilities?.sessionLock).toBe(true);
    expect(published.manifest.capabilities?.namedSockets).toContain("niri");
    expect(published.manifest.capabilities?.unixSockets).toContain(
      "$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock",
    );
    expect(published.manifest.capabilities?.unixSockets).toContain(
      "$XDG_RUNTIME_DIR/z-shell/host-${WAYLAND_DISPLAY}.sock",
    );
    expect(published.manifest.capabilities?.unixSockets).toContain(
      "$XDG_RUNTIME_DIR/z-shell/media-${WAYLAND_DISPLAY}.sock",
    );
  });

  previewTest(
    "static preview smoke: multi-output Top Bar, Wallpapers, SNI tray blob + DBusMenu popup",
    () => {
      expect(zguiHost && Bun.which(zguiHost)).not.toBeNull();
      const { out, cleanup } = createPreviewWorkspace("z-shell-preview-top-");
      try {
        expectCleanPreview(
          runPreview(
            join(shellDir, "preview/fixture.json"),
            join(shellDir, "preview/scenario.json"),
            out,
          ),
          5,
          6,
        );
        const cap = (s: string) => readCapture(out, s, s);
        const [dpBar, hdmiBar, dpWp, hdmiWp, trayMenu] = [
          "bar-dp-1",
          "bar-hdmi-1",
          "wallpaper-dp-1",
          "wallpaper-hdmi-1",
          "tray-menu",
        ].map(cap) as [
          ReturnType<typeof cap>,
          ReturnType<typeof cap>,
          ReturnType<typeof cap>,
          ReturnType<typeof cap>,
          ReturnType<typeof cap>,
        ];
        for (const c of [dpBar, hdmiBar, dpWp, hdmiWp, trayMenu])
          expect(c.frame.renderer.alphaMode).toBe("PreMultiplied");
        expect([dpBar.frame.layer?.namespace, hdmiBar.frame.layer?.namespace]).toEqual([
          "z-shell-bar",
          "z-shell-bar",
        ]);
        expect([dpWp.frame.layer?.namespace, hdmiWp.frame.layer?.namespace]).toEqual([
          "z-shell-wallpaper",
          "z-shell-wallpaper",
        ]);
        expect([
          dpBar.image.width,
          dpBar.image.height,
          hdmiBar.image.width,
          hdmiBar.image.height,
        ]).toEqual([1440, 64, 1280, 64]);
        expect([pixel(dpBar.image, 0, 0), pixel(hdmiBar.image, 0, 0)]).toEqual([
          [0, 0, 0, 0],
          [0, 0, 0, 0],
        ]);
        expect(
          centerPixel(dpBar.image, treeNode(dpBar.tree, "tray-item-discord").boundsDevice),
        ).toEqual([0x58, 0x65, 0xf2, 255]);
        expect([
          dpWp.image.width,
          dpWp.image.height,
          hdmiWp.image.width,
          hdmiWp.image.height,
        ]).toEqual([1440, 900, 1280, 720]);
        expect([pixel(dpWp.image, 720, 450), pixel(hdmiWp.image, 640, 360)]).toEqual([
          [0x14, 0x7a, 0x82, 255],
          [0x32, 0x2c, 0x78, 255],
        ]);
        expect(treeNode(trayMenu.tree, "tray-menu-item-101").text).toBe("Mute");
        expect(trayMenu.image.data.some((v, i) => i % 4 === 3 && v !== 0)).toBe(true);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Core bar panels: Quick Settings (Wi-Fi/Sound/Wallpaper), Calendar, Media, Battery, and Clipboard blob decode",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-core-panels-");
      try {
        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        t.boot([makeMonitor()]);

        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs", 10);
        t.click("panel-quick-settings", "qs-open-wifi");
        t.advance("enter-wifi", 180);
        t.click("panel-quick-settings", "wifi-ap-Shoji-Lab");
        t.advance("expand-wifi-pw", 250);
        t.click("panel-quick-settings", "wifi-password-input");
        t.text("panel-quick-settings", "shoji-secret");
        commands.push(
          hostCmd(
            "network.wifi.connect",
            { device_id: "wlan0", ap_id: "ap-shoji-lab", password: "shoji-secret" },
            t.after(5),
          ),
        );
        t.click("panel-quick-settings", "wifi-password-connect");
        t.advance("wifi-reply", 10);
        t.click("panel-quick-settings", "qs-back");
        t.advance("leave-wifi", 180);
        t.click("panel-quick-settings", "qs-open-sound");
        t.assert("panel-quick-settings", "qs-page-sound", { property: "exists", equals: true });
        t.advance("enter-sound", 180);
        t.click("panel-quick-settings", "qs-back");
        t.advance("leave-sound", 180);
        commands.push(
          {
            name: "wallpaper.list",
            payload: {},
            atMs: t.after(5),
            result: {
              data: {
                items: [
                  {
                    id: "aurora",
                    name: "Aurora",
                    source_path: "/wallpapers/aurora.png",
                    width: 1,
                    height: 1,
                    thumbnail: makeBlobHandle("wallpaper-aurora-thumb", 70),
                  },
                ],
                total: 1,
              },
            },
          },
          hostCmd("wallpaper.fetch-blob", { token: "wallpaper-aurora-thumb" }, t.after(10), {
            result: { data: { bytes: makeTinyPngBytes(0x7c, 0xd4, 0xff) } },
          }),
        );
        t.click("panel-quick-settings", "qs-tile-wallpaper");
        t.capture("settings-window", "settings", 400);
        commands.push({
          name: "wallpaper.set",
          payload: { path: "/wallpapers/aurora.png", output: null, fit: "cover" },
          atMs: t.after(5),
        });
        t.click("settings-window", "wp-lib-item-aurora");
        t.advance("wallpaper-set-reply", 10);
        t.click("settings-window", "settings-window-close");
        t.settle();

        t.click("bar-dp-1", "bar-clock");
        commands.push({ name: "notifications.set-dnd", payload: { dnd: true }, atMs: t.after(5) });
        t.click("panel-calendar", "cal-dnd-toggle");
        t.capture("panel-calendar", "cal", 10);

        commands.push(
          { name: "media.refresh", payload: { player_id: "nujabes" }, atMs: t.after(5) },
          { name: "media.play-pause", payload: { player_id: "nujabes" }, atMs: t.after(8) },
        );
        t.click("bar-dp-1", "bar-media");
        t.click("panel-media", "media-play-pause");
        t.capture("panel-media", "media", 10);

        t.click("bar-dp-1", "bar-battery");
        commands.push({
          name: "power.set-profile",
          payload: { profile: "performance" },
          atMs: t.after(5),
        });
        t.click("panel-battery", "battery-profile-performance");
        t.capture("panel-battery", "battery", 10);

        commands.push(
          hostCmd("clipboard.fetch-blob", { token: "clipboard-green" }, t.after(10), {
            result: { data: { bytes: makeTinyPngBytes(0x22, 0xc5, 0x5e) } },
          }),
        );
        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.capture("clipboard-overlay", "clipboard", 310);
        t.text("clipboard-overlay", "Pinned");
        t.advance("clip-search", 5);
        t.assert("clipboard-overlay", "clip-entry-11", { property: "exists", equals: true });
        t.assert("clipboard-overlay", "clip-entry-12", { property: "exists", equals: false });
        t.click("clipboard-overlay", "clipboard-type-trigger");
        t.advance("clip-dropdown", 20);
        t.click("clipboard-overlay", "clipboard-filter-text");
        t.advance("clip-filter", 5);
        commands.push({ name: "clipboard.copy", payload: { id: 11 }, atMs: t.after(5) });
        t.click("clipboard-overlay", "clip-copy-11");
        t.advance("clip-close", 310);
        t.settle();
        t.assert("bar-dp-1", "bar-clock", { property: "exists", equals: true });

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-core-panels",
          {
            initialTopics: {
              "system.network": makeNetworkTopic({
                activeSsid: null,
                activeApId: null,
                aps: [
                  makeWifiAp("ap-shoji-lab", "Shoji-Lab", {
                    ssid_bytes: [],
                    bssid: "00:11:22:33:44:55",
                    strength: 91,
                    security: "wpa_sae",
                  }),
                ],
              }),
              "system.audio": makeAudioTopic(0.65),
              "system.power": makePowerTopic({
                on_ac: true,
                battery: {
                  percentage: 84,
                  state: "charging",
                  time_to_empty_seconds: null,
                  time_to_full_seconds: 3600,
                  energy_rate_watts: 12,
                  capacity_percent: 100,
                  charge_cycles: 42,
                },
              }),
              wallpaper: makeWallpaperTopic(null, 1),
              "desktop.notifications": makeNotificationsTopic(
                [],
                [
                  makeNotification(1, {
                    app_name: "Shoji",
                    actions: [
                      { key: "default", label: "" },
                      { key: "open", label: "Open" },
                    ],
                  }),
                  makeNotification(2, { app_name: "Shoji" }),
                ],
              ),
              "desktop.media": makeMediaTopic([
                makeMediaPlayer("nujabes", {
                  identity: "Nujabes",
                  position_us: 42_000_000,
                  metadata: {
                    track_id: "feather",
                    title: "Feather",
                    album: "Modal Soul",
                    artists: ["Nujabes"],
                    length_us: 174_000_000,
                  },
                }),
              ]),
              clipboard: makeClipboardTopic([
                makeClipboardEntry(11, "Pinned launch note", { pinned: true, byte_len: 17 }),
                makeClipboardEntry(12, "green.png", {
                  kind: "image",
                  mime: "image/png",
                  byte_len: 70,
                  dimensions: { width: 1, height: 1 },
                  media: makeBlobHandle("clipboard-green", 70),
                }),
              ]),
            },
            commands,
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 6, 4);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const [qs, settings, cal, media, battery, clip] = [
          cap("panel-quick-settings", "qs"),
          cap("settings-window", "settings"),
          cap("panel-calendar", "cal"),
          cap("panel-media", "media"),
          cap("panel-battery", "battery"),
          cap("clipboard-overlay", "clipboard"),
        ];
        expect([qs.frame.windowGeometry?.width, qs.image.width]).toEqual([396, 396 + 56]);
        expect(pixel(qs.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expect(hasText(qs.tree, "hewel") && hasText(qs.tree, "84%")).toBe(true);
        expectNodes(settings.tree, ["settings-wallpaper-library", "wp-lib-item-aurora"]);
        expect(
          centerPixel(settings.image, treeNode(settings.tree, "wp-lib-item-aurora").boundsDevice),
        ).toEqual([0x7c, 0xd4, 0xff, 255]);
        for (const c of [cal, media, battery]) {
          expect(c.frame.renderer.alphaMode).toBe("PreMultiplied");
          expect(pixel(c.image, 0, 0)).toEqual([0, 0, 0, 0]);
        }
        expect([
          treeNode(cal.tree, "cal-month-title").text,
          treeNode(cal.tree, "cal-today-cell").text,
          treeNode(cal.tree, "cal-notif-count").text,
        ]).toEqual(["November 2023", "14", "2"]);
        expectNodes(cal.tree, ["cal-notif-default-1", "cal-notif-action-1-open"]);
        expect(hasNode(cal.tree, "cal-notif-default-2") || hasText(cal.tree, "46°C")).toBe(false);
        expect([
          treeNode(media.tree, "media-title").text,
          treeNode(battery.tree, "battery-percent").text,
        ]).toEqual(["Feather", "84%"]);

        expect([clip.image.width, clip.image.height]).toEqual([1440, 900]);
        expect(Math.round(treeNode(clip.tree, "clipboard-card").boundsLogical!.width)).toBe(760);
        expect(Math.round(treeNode(clip.tree, "clipboard-card").boundsLogical!.height)).toBe(520);
        expect(treeNode(clip.tree, "clipboard-count").text).toBe("2 kept · 1 pinned");
        expectNodes(clip.tree, ["clipboard-preview-pane", "clipboard-info-panel"]);
        expect(centerPixel(clip.image, treeNode(clip.tree, "clip-image-12").boundsDevice)).toEqual([
          0x22, 0xc5, 0x5e, 255,
        ]);
        const midY = (b: { readonly y: number; readonly height: number }) => b.y + b.height / 2;
        const [barB, escB] = [
          treeNode(clip.tree, "clipboard-search-bar").boundsLogical!,
          treeNode(clip.tree, "clipboard-esc-badge").boundsLogical!,
        ];
        expect(Math.abs(midY(escB) - midY(barB))).toBeLessThanOrEqual(1);
        expect(
          Math.abs(midY(treeNode(clip.tree, "clipboard-esc-text").boundsLogical!) - midY(escB)),
        ).toBeLessThanOrEqual(1);
      } finally {
        cleanup();
      }
    },
  );

  previewTest("Core bar panels: notification stacks, actions, long messages and age", () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-notification-groups-");
    try {
      const surface = "panel-calendar";
      const t = createVirtualTimeline();
      const head = makeNotification(8, {
        app_name: "Chat",
        created_at_ms: 1_700_000_000_000 - 120_000,
        actions: [{ key: "default", label: "Read" }],
      });
      const older = makeNotification(7, { app_name: "Chat" });
      const single = makeNotification(6, {
        app_name: "Mail",
        body: "A long message with several lines.\n".repeat(8),
        actions: [{ key: "default", label: "Read" }],
      });
      t.boot([makeMonitor()]);
      t.click("bar-dp-1", "bar-clock");
      t.capture(surface, "stack", 450);
      t.click(surface, "cal-notif-default-8");
      t.capture(surface, "open", 450);
      t.click(surface, "cal-notif-group-toggle-8");
      t.capture(surface, "folded", 450);
      t.click(surface, "cal-notif-group-toggle-8");
      t.advance("reopen", 450);
      const dismissAt = t.after(5);
      t.click(surface, "cal-notif-dismiss-7");
      const shrinkAt = t.after(20);
      t.capture(surface, "shrunk", 450);
      const growAt = t.after(20);
      t.capture(surface, "regrouped", 450);
      t.click(surface, "cal-notif-deck-peek-8");
      t.advance("open-from-peek", 450);
      const clearAt = t.after(5);
      t.click(surface, "cal-notif-group-clear-8");
      const removedAt = t.after(20);
      t.capture(surface, "single", 450);
      t.click(surface, "cal-notif-body-toggle-6");
      t.capture(surface, "full", 450);
      t.click(surface, "cal-notif-body-toggle-6");
      t.capture(surface, "compact", 450);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "notification-groups",
        {
          initialTopics: {
            "desktop.notifications": makeNotificationsTopic([], [head, older, single]),
          },
          commands: [
            { name: "notifications.dismiss", payload: { id: 7 }, atMs: dismissAt },
            ...[8, 9].map((id) => ({
              name: "notifications.dismiss",
              payload: { id },
              atMs: clearAt,
            })),
          ],
          topicUpdates: [
            {
              topic: "desktop.notifications",
              revision: 2,
              atMs: shrinkAt,
              data: makeNotificationsTopic([], [head, single]),
            },
            {
              topic: "desktop.notifications",
              revision: 3,
              atMs: growAt,
              data: makeNotificationsTopic(
                [],
                [head, makeNotification(9, { app_name: "Chat" }), single],
              ),
            },
            {
              topic: "desktop.notifications",
              revision: 4,
              atMs: removedAt,
              data: makeNotificationsTopic([], [single]),
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(fixture, scenario, out), 8, 0);
      const tree = (step: string) => readCapture(out, surface, step).tree;
      const shrunk = tree("shrunk");
      expectNodes(shrunk, ["cal-notif-default-8"]);
      expect(hasNode(shrunk, "cal-notif-group-header-8")).toBe(false);
      expectNodes(tree("regrouped"), ["cal-notif-group-count-8", "cal-notif-deck-peek-8"]);
      const { tree: stack, image } = readCapture(out, surface, "stack");
      expect(treeNode(stack, "cal-notif-time-8").text).toBe("2m ago");
      const badge = treeNode(stack, "cal-notif-group-count-8");
      expect(badge.text).toBe("2");
      // A deck painted over the head still reports correct bounds, but hides the badge.
      const { x, y, height: badgeHeight } = badge.boundsDevice!;
      expect(pixel(image, x + 3, y + Math.floor(badgeHeight / 2))[2]).toBeGreaterThan(150);
      const icon = treeNode(stack, "cal-notif-leading-8").boundsLogical!;
      expect(badge.boundsLogical!.y).toBeLessThan(icon.y);
      expect(badge.boundsLogical!.x).toBeGreaterThan(icon.x + icon.width / 2);
      expect(hasNode(stack, "cal-notif-7")).toBe(false);
      const open = tree("open");
      expectNodes(open, ["cal-notif-group-header-8", "cal-notif-7", "cal-notif-default-8"]);
      expect(hasNode(open, "cal-notif-default-7")).toBe(false);
      const first = treeNode(open, "cal-notif-8").boundsLogical!;
      const gap = treeNode(open, "cal-notif-7").boundsLogical!.y - first.y - first.height;
      expect(gap).toBeWithin(6, 9);
      expectNodes(tree("folded"), ["cal-notif-deck-peek-8", "cal-notif-group-count-8"]);
      const initial = tree("single");
      const full = tree("full");
      const height = (view: typeof full) => treeNode(view, "cal-notif-6").boundsLogical!.height;
      expect(height(full)).toBeGreaterThan(height(initial) + 60);
      expect(height(tree("compact"))).toBe(height(initial));
      expect(treeNode(full, "cal-dnd-toggle").boundsLogical).toEqual(
        treeNode(stack, "cal-dnd-toggle").boundsLogical,
      );
    } finally {
      cleanup();
    }
  });

  previewTest(
    "Overlays, toasts (+ bottom-scroll anchor), live-only Volume/IME OSD, Idle fade, and Kimpanel resize",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-overlays-");
      try {
        const dp1 = makeMonitor();
        const ime = (unique_name: string, label: string, short_label: string) =>
          makeImeTopic({
            candidate_layout: "auto",
            switch_osd: true,
            active_im: { unique_name, label, short_label, text: short_label, icon: null },
            group_ims: [
              { unique_name: "pinyin", label: "Pinyin", layout: "us" },
              { unique_name: "rime", label: "Rime", layout: "us" },
            ],
          });

        const t = createVirtualTimeline();
        t.boot([dp1]);
        t.monitors([dp1], "baseline-surfaces");
        t.capture("notification-toasts", "toasts");
        t.click("notification-toasts", "toast-action-1-open");
        t.click("notification-toasts", "toast-dismiss-1");
        t.advance("live-volume-update", 10);
        const [liveVolumeAt, setPausedAt] = [t.nowMs, t.after(10)];
        t.assert("osd-overlay", "osd-value", { property: "text", equals: "80%" });
        t.capture("osd-overlay", "osd");
        t.advance("osd-auto-dismiss", 1900);
        t.monitors([dp1], "osd-dismissed-surfaces");
        t.advance("live-ime-update", 10);
        const liveImeAt = t.nowMs;
        t.assert("osd-overlay", "osd-label", { property: "text", equals: "Rime" });
        const idleWarningAt = t.after(10);
        t.capture("idle-fade-dp-1", "idle-fade", 100);
        t.capture("kimpanel-popup", "kimpanel-h");
        t.control(
          ["layer-namespaces"],
          nsJson([
            ["bar-backdrop-dp-1", "dp-1", "z-shell-backdrop"],
            ["bar-dp-1", "dp-1", "z-shell-bar"],
            ["idle-fade-dp-1", "dp-1", "z-shell-backdrop"],
            ["kimpanel-popup", "dp-1", "z-shell-kimpanel"],
            ["notification-toasts", "dp-1", "z-shell-notifications"],
            ["osd-overlay", "dp-1", "z-shell-osd"],
          ]),
        );
        t.click("kimpanel-popup", "kimpanel-cand-1");
        t.wheel("kimpanel-popup", "kimpanel-root", 1);
        t.advance("ime-replies", 20);
        const [imeCmdAt, kimpanelResizeAt] = [t.nowMs, t.after(20)];
        t.capture("kimpanel-popup", "kimpanel-v", 30);
        const kimpanelHideAt = t.after(30);
        t.advance("kimpanel-hide", 40);
        t.monitors([dp1], "kimpanel-hidden-surfaces");

        const run1 = writePreviewScenario(
          workspace,
          "z-shell-overlays",
          {
            initialTopics: {
              settings: makeSettings({ theme: { backdrop_blur: true } }),
              "desktop.notifications": makeNotificationsTopic(
                [1, 2].map((id) =>
                  makeNotification(id, {
                    app_name: "Shoji",
                    actions: [{ key: "open", label: "Open" }],
                  }),
                ),
              ),
              "desktop.ime": ime("pinyin", "Pinyin", "拼"),
              "desktop.ime.panel": makeKimpanel(true, "horizontal", {
                preedit: "nihao",
                lookup_table: {
                  labels: ["1", "2", "3"],
                  texts: ["你好", "拟好", "泥蒿"],
                  attrs: ["", "", ""],
                  has_prev: false,
                  has_next: true,
                  cursor: 0,
                  layout: "horizontal",
                },
              }),
              "system.audio": makeAudioTopic(0.65),
            },
            topicUpdates: [
              { topic: "system.audio", atMs: liveVolumeAt, revision: 2, data: makeAudioTopic(0.8) },
              {
                topic: "desktop.ime",
                atMs: liveImeAt,
                revision: 2,
                data: ime("rime", "Rime", "R"),
              },
              {
                topic: "session.idle",
                atMs: idleWarningAt,
                revision: 2,
                data: makeIdleTopic({ warning: { token: 1, fade_seconds: 5, rules: ["lock"] } }),
              },
              {
                topic: "desktop.ime.panel",
                atMs: kimpanelResizeAt,
                revision: 2,
                data: makeKimpanel(true, "vertical", {
                  aux: "Rime",
                  preedit: "nihao",
                  caret: 5,
                  lookup_table: {
                    labels: ["1", "2", "3", "4", "5"],
                    texts: ["你好", "拟好", "泥蒿", "逆号", "你号"],
                    attrs: ["", "", "", "", ""],
                    has_prev: false,
                    has_next: true,
                    cursor: 1,
                    layout: "vertical",
                  },
                }),
              },
              {
                topic: "desktop.ime.panel",
                atMs: kimpanelHideAt,
                revision: 3,
                data: makeKimpanel(false, "horizontal"),
              },
            ],
            commands: [
              {
                name: "notifications.invoke-action",
                payload: { id: 1, action_key: "open" },
                atMs: liveVolumeAt,
              },
              {
                name: "notifications.dismiss-popups",
                payload: {
                  items: [
                    { id: 1, revision: 1 },
                    { id: 2, revision: 1 },
                  ],
                },
                atMs: liveVolumeAt,
              },
              { name: "notifications.set-paused", payload: { paused: true }, atMs: setPausedAt },
              { name: "ime.select-candidate", payload: { index: 1 }, atMs: imeCmdAt },
              { name: "ime.page-down", payload: {}, atMs: imeCmdAt },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(run1.fixture, run1.scenario, out), 5, 2);
        expect(previewSurfaces(out, "baseline-surfaces")).not.toContain("osd-overlay");
        expect(previewSurfaces(out, "osd-dismissed-surfaces")).not.toContain("osd-overlay");
        expect(previewSurfaces(out, "kimpanel-hidden-surfaces")).not.toContain("kimpanel-popup");

        const [toasts, osd, idle, kimH, kimV] = [
          readCapture(out, "notification-toasts", "toasts"),
          readCapture(out, "osd-overlay", "osd"),
          readCapture(out, "idle-fade-dp-1", "idle-fade"),
          readCapture(out, "kimpanel-popup", "kimpanel-h"),
          readCapture(out, "kimpanel-popup", "kimpanel-v"),
        ];
        expect([
          toasts.frame.layer?.namespace,
          osd.frame.layer?.namespace,
          idle.frame.layer?.namespace,
          kimH.frame.layer?.namespace,
        ]).toEqual([
          "z-shell-notifications",
          "z-shell-osd",
          "z-shell-backdrop",
          "z-shell-kimpanel",
        ]);
        expect(idle.frame.blurRegion).toBe("none");
        expect(pixel(toasts.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expectNodes(toasts.tree, ["toast-deck-peek-1"]);
        expect(treeNode(toasts.tree, "toast-group-count-1").text).toBe("2");
        expect(treeNode(osd.tree, "osd-value").text).toBe("80%");

        const scrim = pixel(idle.image, 0, 0)[3]!;
        expect(scrim).toBeGreaterThan(0);
        expect(scrim).toBeLessThan(255);
        const pill = treeNode(idle.tree, "idle-warning-dp-1").boundsDevice!;
        expect(
          pixel(idle.image, Math.round(pill.x + 8), Math.round(pill.y + pill.height / 2))[3]!,
        ).toBeGreaterThan(scrim);
        expect(hasText(idle.tree, "lock")).toBe(true);

        expect(treeNode(kimH.tree, "kimpanel-cand-1").boundsDevice!.x).toBeGreaterThan(
          treeNode(kimH.tree, "kimpanel-cand-0").boundsDevice!.x,
        );
        const [kimHBounds, kimVBounds] = [
          treeNode(kimH.tree, "kimpanel-root").boundsLogical!,
          treeNode(kimV.tree, "kimpanel-root").boundsLogical!,
        ];
        assertRoundedBlurStrips(kimH.frame.blurRegion, kimHBounds, 16, "kimpanel horizontal blur");
        expect(kimVBounds.height).toBeGreaterThan(kimHBounds.height);
        assertRoundedBlurStrips(kimV.frame.blurRegion, kimVBounds, 16, "kimpanel vertical blur");

        const outScroll = join(workspace, "scroll-out");
        const popups = Array.from({ length: 12 }, (_, i) =>
          makeNotification(100 - i, { app_name: "Chat", summary: `Message ${100 - i}` }),
        );
        const ts = createVirtualTimeline();
        ts.monitors([makeMonitor("DP-1", "DP-1", 800, 500)]);
        ts.capture("notification-toasts", "collapsed", 450);
        const pauseAt = ts.after(20);
        ts.click("notification-toasts", "toast-group-toggle-100");
        ts.capture("notification-toasts", "expanded", 450);
        ts.wheel("notification-toasts", "toast-card-100", -360);
        ts.capture("notification-toasts", "scrolled-away", 450);
        const deliverAt = ts.after(20);
        ts.capture("notification-toasts", "scrolled-after-update", 450);
        ts.wheel("notification-toasts", "toast-expanded-scroll", 720);
        ts.capture("notification-toasts", "returned-to-bottom", 450);
        ts.click("notification-toasts", "toast-group-toggle-101");
        ts.capture("notification-toasts", "closed-again", 450);
        const [clearAt, resumeAt] = [ts.after(10), ts.after(20)];
        ts.advance("clear", 300);

        const run2 = writePreviewScenario(
          workspace,
          "z-shell-bottom-scroll",
          {
            initialTopics: {
              settings: makeSettings({
                notifications: { position: "bottom-right" },
                theme: { backdrop_blur: true },
              }),
              "desktop.notifications": makeNotificationsTopic(popups),
            },
            topicUpdates: [
              {
                topic: "desktop.notifications",
                atMs: deliverAt,
                revision: 2,
                data: makeNotificationsTopic([
                  makeNotification(101, { app_name: "Chat", summary: "Message 101" }),
                  ...popups,
                ]),
              },
              {
                topic: "desktop.notifications",
                atMs: clearAt,
                revision: 3,
                data: makeNotificationsTopic(),
              },
            ],
            commands: [
              { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseAt },
              { name: "notifications.set-paused", payload: { paused: false }, atMs: resumeAt },
            ],
          },
          ts.steps,
          { fixtureName: "scroll-fixture.json", scenarioName: "scroll-scenario.json" },
        );
        expectCleanPreview(runPreview(run2.fixture, run2.scenario, outScroll), 6, 0);

        const [collapsed, expanded, scrolled, updated, returned] = [
          "collapsed",
          "expanded",
          "scrolled-away",
          "scrolled-after-update",
          "returned-to-bottom",
        ].map((id) => readCapture(outScroll, "notification-toasts", id));
        const sm = (c: typeof expanded) =>
          treeNode(c!.tree, "toast-expanded-scroll").scrollMetrics!;
        const headGap = (c: typeof expanded, id: number) =>
          c!.image.height -
          treeNode(c!.tree, `toast-card-${id}`).boundsLogical!.y -
          treeNode(c!.tree, `toast-card-${id}`).boundsLogical!.height;
        expectNodes(expanded!.tree, ["toast-group-header-100", "toast-group-clear-100"]);
        for (const id of ["toast-group-header-100", "toast-card-100", "toast-card-99"]) {
          const bounds = treeNode(expanded!.tree, id).boundsDevice!;
          expect(
            blurRegionCoversPoint(
              expanded!.frame.blurRegion,
              bounds.x + bounds.width / 2,
              bounds.y + bounds.height / 2,
            ),
            id,
          ).toBe(true);
        }
        const older = treeNode(expanded!.tree, "toast-card-99").boundsLogical!;
        const newest = treeNode(expanded!.tree, "toast-card-100").boundsLogical!;
        expect(newest.y - older.y - older.height).toBeWithin(6, 11);
        expect(treeNode(expanded!.tree, "toast-group-header-100").boundsLogical!.y).toBeGreaterThan(
          newest.y + newest.height,
        );
        expect(sm(expanded).overflowY).toBe(true);
        expect(sm(expanded).offsetY!).toBeGreaterThan(0);
        const baseGap = headGap(collapsed, 100);
        expect(Math.abs(headGap(expanded, 100) - baseGap)).toBeLessThanOrEqual(1);
        expect(sm(scrolled).offsetY!).toBeLessThan(sm(expanded).offsetY! - 100);
        expect(sm(updated).contentHeight!).toBeGreaterThan(sm(scrolled).contentHeight!);
        expect(
          Math.abs(
            treeNode(updated!.tree, "toast-card-95").boundsLogical!.y -
              treeNode(scrolled!.tree, "toast-card-95").boundsLogical!.y,
          ),
        ).toBeLessThanOrEqual(1);
        expect(Math.abs(headGap(returned, 101) - baseGap)).toBeLessThanOrEqual(1);
        const closed = readCapture(outScroll, "notification-toasts", "closed-again");
        expect(sm(closed).overflowY).toBe(false);
        expect(hasNode(closed.tree, "toast-group-header-101")).toBe(false);
        expectNodes(closed.tree, ["toast-deck-peek-101", "toast-group-count-101"]);
        expect(Math.abs(headGap(closed, 101) - baseGap)).toBeLessThanOrEqual(1);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Dock (pinned + running apps) and Launcher (query_id correlation, keyboard activation & Niri prefixed providers)",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-dock-launcher-");
      try {
        const dp1 = makeMonitor();
        const alacritty = {
          provider_id: "desktop",
          item_id: "alacritty.desktop",
          title: "Alacritty",
          actions: [],
          score: 100,
        };
        const zen = {
          provider_id: "desktop",
          item_id: "zen.desktop",
          title: "Zen Browser",
          actions: [],
          score: 90,
        };
        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        const addQuery = (
          query_id: number,
          query: string,
          items: readonly Record<string, unknown>[],
        ) => {
          commands.push({
            name: "launcher.query",
            payload: { query, query_id, limit: 48 },
            atMs: t.after(5),
            result: { data: { query_id, items } },
          });
          t.advance(`query-${query_id}`, 10);
        };

        t.boot([dp1]);
        t.capture("dock-dp-1", "dock");
        t.control(
          ["layer-namespaces"],
          nsJson([
            ["bar-backdrop-dp-1", "dp-1", "z-shell-backdrop"],
            ["bar-dp-1", "dp-1", "z-shell-bar"],
            ["dock-dp-1", "dp-1", "z-shell-dock"],
          ]),
        );

        commands.push({ name: "apps.launch", payload: { id: "zen.desktop" }, atMs: t.after(5) });
        t.click("dock-dp-1", "dock-app-zen.desktop");
        commands.push({
          name: "wayland.window.activate",
          payload: { window_id: 41 },
          atMs: t.after(8),
        });
        t.click("dock-dp-1", "dock-app-alacritty.desktop");
        t.advance("dock-clicks", 10);

        t.click("dock-dp-1", "dock-launcher");
        addQuery(1, "", [zen, alacritty]);
        t.capture("launcher-overlay", "launcher");
        t.click("launcher-overlay", "launcher-search");
        t.text("launcher-overlay", "ala");
        addQuery(2, "ala", [alacritty]);
        commands.push({
          name: "launcher.activate",
          payload: { query_id: 2, provider_id: "desktop", item_id: "alacritty.desktop" },
          atMs: t.after(5),
        });
        t.key("launcher-overlay", "Enter");
        t.advance("launcher-exit", 240);
        t.settle();
        commands.push({ name: "apps.launch", payload: { id: "zen.desktop" }, atMs: t.after(5) });
        t.click("dock-dp-1", "dock-app-zen.desktop");
        t.advance("post-filter-launch", 15);
        t.monitors([dp1], "launcher-closed");

        const provider_id = "provider-1";
        t.click("bar-dp-1", "bar-launcher");
        addQuery(3, "", []);
        t.text("launcher-overlay", "? overview");
        addQuery(4, "? overview", [
          { provider_id, item_id: "bind:overview", title: "Toggle overview hotkey" },
        ]);
        t.assert("launcher-overlay", `launcher-item-${provider_id}-bind:overview`, {
          property: "exists",
          equals: true,
        });
        t.key("launcher-overlay", "Escape");
        t.advance("hotkeys-exit", 250);
        t.click("bar-dp-1", "bar-launcher");
        addQuery(5, "", []);
        t.text("launcher-overlay", "> terminal");
        addQuery(6, "> terminal", [{ provider_id, item_id: "window:42", title: "Terminal" }]);
        t.assert("launcher-overlay", `launcher-item-${provider_id}-window:42`, {
          property: "exists",
          equals: true,
        });
        t.advance("tile-enter", 180);
        commands.push({
          name: "launcher.activate",
          payload: { query_id: 6, provider_id, item_id: "window:42" },
          atMs: t.after(5),
        });
        t.click("launcher-overlay", `launcher-item-${provider_id}-window:42`);
        t.advance("niri-exit", 250);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-dock-launcher",
          {
            initialTopics: {
              "desktop.apps": {
                available: true,
                count: 2,
                pinned_apps: ["alacritty.desktop", "zen.desktop"],
              },
              "wayland.windows": {
                capability: "controllable",
                windows: [
                  makeWindow(41, "Alacritty", "Terminal — Alacritty", { activated: true }),
                  makeWindow(42, "firefox", "Firefox"),
                ],
              },
            },
            commands,
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 2, 2);
        expect(previewSurfaces(out, "launcher-closed")).not.toContain("launcher-overlay");
        const [dock, launcher] = [
          readCapture(out, "dock-dp-1", "dock"),
          readCapture(out, "launcher-overlay", "launcher"),
        ];
        expect([dock.frame.layer?.namespace, launcher.frame.layer?.namespace]).toEqual([
          "z-shell-dock",
          "z-shell-overlay",
        ]);
        expect(pixel(dock.image, 0, 0)).toEqual([0, 0, 0, 0]);
        expectNodes(dock.tree, [
          "dock-app-alacritty.desktop",
          "dock-app-zen.desktop",
          "dock-running-firefox",
        ]);
        expectNodes(launcher.tree, [
          "launcher-item-desktop-zen.desktop",
          "launcher-item-desktop-alacritty.desktop",
        ]);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Launcher Raycast list: grouped sections, Actions menu (Esc layering, pin toggle, secondary action) & command mode",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-launcher-raycast-",
      );
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const zenPinned = {
          provider_id: "desktop",
          item_id: "zen.desktop",
          title: "Zen Browser",
          subtitle: "Fast privacy-focused web browser",
          pinned: true,
          actions: [
            { action_id: "new-window", title: "New Window" },
            { action_id: "new-private", title: "New Private Window" },
          ],
          score: 0,
        };
        const alacrittyUnpinned = {
          provider_id: "desktop",
          item_id: "alacritty.desktop",
          title: "Alacritty",
          subtitle: "GPU-accelerated terminal emulator",
          pinned: false,
          actions: [{ action_id: "new-window", title: "New Terminal" }],
          score: 0,
        };
        const filesUnpinned = {
          provider_id: "desktop",
          item_id: "org.gnome.Nautilus.desktop",
          title: "Files",
          subtitle: "Access and organize local files",
          pinned: false,
          actions: [],
          score: 0,
        };
        const providerId = "provider-1";
        const cmdReload = {
          provider_id: providerId,
          item_id: "reload-config",
          title: "Reload Config",
          subtitle: "Compositor action",
          actions: [],
          score: 0,
        };
        const winTerminal = {
          provider_id: providerId,
          item_id: "window:42",
          title: "Alacritty — ~/Codes/z-shell",
          subtitle: "Alacritty",
          actions: [{ action_id: "close", title: "Close window" }],
          score: 0,
        };
        const wsMain = {
          provider_id: providerId,
          item_id: "workspace:2",
          title: "Workspace 2",
          subtitle: "DP-1",
          actions: [],
          score: 0,
        };

        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        const addQuery = (
          query_id: number,
          query: string,
          items: readonly Record<string, unknown>[],
        ) => {
          commands.push({
            name: "launcher.query",
            payload: { query, query_id, limit: 48 },
            atMs: t.after(5),
            result: { data: { query_id, items } },
          });
          t.advance(`query-${query_id}`, 10);
        };

        t.boot([dp1]);
        t.click("bar-dp-1", "bar-launcher");
        addQuery(1, "", [zenPinned, alacrittyUnpinned, filesUnpinned]);
        t.capture("launcher-overlay", "raycast-default", 350);

        // Open Actions menu from footer button, then verify Escape closes only the Actions panel.
        t.click("launcher-overlay", "launcher-actions-toggle");
        t.capture("launcher-overlay", "raycast-actions", 220);
        t.assert("launcher-overlay", "launcher-actions-panel", {
          property: "exists",
          equals: true,
        });
        t.key("launcher-overlay", "Escape");
        t.advance("actions-close", 220);
        t.assert("launcher-overlay", "launcher-actions-panel", {
          property: "exists",
          equals: false,
        });
        t.assert("launcher-overlay", "launcher-card", { property: "exists", equals: true });

        // Re-open Actions menu and toggle pin -> triggers host apps.pin and live re-query.
        t.click("launcher-overlay", "launcher-actions-toggle");
        t.advance("actions-reopen", 200);
        commands.push({
          socket: "host",
          name: "apps.pin",
          payload: { id: "zen.desktop", pinned: false },
          atMs: t.after(5),
          result: { data: { id: "zen.desktop", pinned: false } },
        });
        t.click("launcher-overlay", "launcher-action-toggle-pin");
        t.advance("pin-reply", 15);
        addQuery(2, "", [{ ...zenPinned, pinned: false }, alacrittyUnpinned, filesUnpinned]);
        t.advance("after-unpin", 180);
        t.assert("launcher-overlay", "launcher-section-pinned", {
          property: "exists",
          equals: false,
        });

        // Switch to command mode (`> `), capture grouped sections, and invoke destructive Close window action.
        t.click("launcher-overlay", "launcher-search");
        t.text("launcher-overlay", "> ");
        addQuery(3, "> ", [cmdReload, winTerminal, wsMain]);
        t.capture("launcher-overlay", "raycast-commands", 220);
        t.key("launcher-overlay", "ArrowDown");
        t.advance("select-window", 120);
        t.click("launcher-overlay", "launcher-actions-toggle");
        t.capture("launcher-overlay", "raycast-window-actions", 220);
        commands.push({
          name: "launcher.activate",
          payload: {
            query_id: 3,
            provider_id: providerId,
            item_id: "window:42",
            action_id: "close",
          },
          atMs: t.after(5),
        });
        t.click("launcher-overlay", "launcher-action-action-close");
        t.advance("after-close-action", 260);
        t.monitors([dp1], "after-secondary-activate");

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-launcher-raycast",
          { commands },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 4, 4);
        expect(previewSurfaces(out, "after-secondary-activate")).not.toContain("launcher-overlay");

        const def = readCapture(out, "launcher-overlay", "raycast-default");
        expectNodes(def.tree, [
          "launcher-section-pinned",
          "launcher-section-applications",
          "launcher-item-desktop-zen.desktop",
          "launcher-item-desktop-alacritty.desktop",
          "launcher-primary-action",
          "launcher-actions-toggle",
        ]);
        const alacritty = treeNode(
          def.tree,
          "launcher-item-desktop-alacritty.desktop",
        ).boundsLogical!;
        const files = treeNode(
          def.tree,
          "launcher-item-desktop-org.gnome.Nautilus.desktop",
        ).boundsLogical!;
        expect(Math.round(alacritty.height)).toBe(42);
        expect(Math.round(files.height)).toBe(42);
        expect(Math.round(files.y - alacritty.y)).toBe(44);
        const acts = readCapture(out, "launcher-overlay", "raycast-actions");
        expectNodes(acts.tree, [
          "launcher-actions-panel",
          "launcher-action-primary",
          "launcher-action-action-new-window",
          "launcher-action-action-new-private",
          "launcher-action-toggle-pin",
        ]);
        const cmds = readCapture(out, "launcher-overlay", "raycast-commands");
        const winActs = readCapture(out, "launcher-overlay", "raycast-window-actions");
        expect(
          treeNode(cmds.tree, `launcher-item-${providerId}-reload-config`).boundsLogical!.y,
        ).toBe(
          treeNode(winActs.tree, `launcher-item-${providerId}-reload-config`).boundsLogical!.y,
        );
        expectNodes(cmds.tree, [
          "launcher-mode-badge",
          "launcher-section-commands",
          "launcher-section-windows",
          "launcher-section-workspaces",
          "launcher-clear",
        ]);
      } finally {
        cleanup();
      }
    },
  );

  previewTest("Session Lock: ambient transport, output handoff, Escape and inactivity", () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-gallery-");
    try {
      const t = createVirtualTimeline();
      const main = "lock-dp-1";
      const other = "lock-hdmi-1";
      t.boot([
        makeMonitor("dp-1", "DP-1", 1440, 900),
        makeMonitor("hdmi-1", "HDMI-1", 1280, 720, { x: 1440 }),
      ]);
      const atMs = t.after(10);
      // Desktop and lock surfaces each acquire their own wallpaper handle.
      const commands = [5, 25].map((delay) =>
        hostCmd("wallpaper.fetch-blob", { token: "gallery-sky" }, t.after(delay), {
          result: { data: { bytes: makeTinyPngBytes(124, 212, 255) } },
        }),
      );
      t.advance("locked", 30);
      for (const action of ["previous", "play-pause", "next"]) {
        commands.push({
          name: `media.${action}`,
          payload: { player_id: "spotify" },
          atMs: t.after(5),
        });
        t.click(main, `lock-media-${action}`);
        t.advance(`media-${action}`, 10);
      }
      t.capture(main, "gallery", 350);
      t.click(other, "lock-wake");
      t.capture(other, "secondary-waking", 60);
      t.capture(other, "secondary-auth", 400);
      t.capture(main, "primary-idle");
      t.text(other, "1234567890123456");
      t.capture(other, "nonempty", 15_100);
      t.key(other, "Escape");
      t.capture(other, "escaping", 60);
      t.capture(other, "escaped", 400);
      t.click(main, "lock-clock-dp-1");
      t.advance("waiting", 10_000);
      t.move(main, "lock-clock-dp-1");
      t.capture(main, "still-awake", 6000);
      t.capture(main, "idle-again", 9500);
      const sleepAt = t.after(10);
      t.capture(main, "sleep-hold", 400);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "z-shell-gallery",
        {
          sessionLock: { outcome: "locked" },
          initialTopics: {
            settings: makeSettings({ bar: { clock_24h: false, clock_seconds: true } }),
            wallpaper: makeWallpaperTopic(null, 1, {
              per_output: {
                "DP-1": {
                  source_path: "/sky.png",
                  media: makeBlobHandle("gallery-sky", 70),
                  width: 1,
                  height: 1,
                  fit: "cover",
                },
              },
            }),
            "desktop.media": makeMediaTopic([
              makeMediaPlayer("spotify", { playback_status: "paused" }),
            ]),
            "desktop.notifications": makeNotificationsTopic(
              [],
              [makeNotification(1, { summary: "Private subject" })],
              { history_count: 3 },
            ),
          },
          topicUpdates: [
            { topic: "session.lock", atMs, revision: 2, data: makeLockTopic("locked", 31) },
            {
              topic: "session.lock",
              atMs: sleepAt,
              revision: 3,
              data: makeLockTopic("locked", 31, { sleep_hold: true }),
            },
          ],
          commands,
        },
        t.steps,
      );
      expectCleanPreview(runPreview(fixture, scenario, out), 10, 0);
      const { tree: gallery, image } = readCapture(out, main, "gallery");
      const sleeping = readCapture(out, main, "sleep-hold");
      expectNodes(sleeping.tree, ["lock-sleep-hold"]);
      expect(treeNode(sleeping.tree, "lock-password").state?.enabled).toBe(false);
      const sky = pixel(image, 100, 210)[2]!;
      expect(sky).toBeGreaterThan(pixel(image, 100, 850)[2]!);
      expect(sky).toBeGreaterThan(pixel(sleeping.image, 100, 210)[2]!);
      expect(treeNode(gallery, "lock-clock-dp-1").text).toMatch(/^\d{1,2}:\d\d:\d\d [AP]M$/);
      const nonempty = readCapture(out, other, "nonempty").tree;
      expect(treeNode(nonempty, "lock-submit").state?.enabled).toBe(true);
      expectNodes(gallery, ["lock-wake", "lock-media-next"]);
      expect(hasText(gallery, "3 unread notifications · Content hidden while locked")).toBe(true);
      expect(hasText(gallery, "Private subject")).toBe(false);
      const waking = readCapture(out, other, "secondary-waking").tree;
      expectNodes(waking, ["lock-ambient-hero", "lock-auth-stage", "lock-password-capsule"]);
      const auth = readCapture(out, other, "secondary-auth").tree;
      expectNodes(auth, ["lock-password", "lock-power-rail"]);
      expect(hasNode(auth, "lock-ambient-hero")).toBe(false);
      // Auth stage glides upward from mid-flight into its settled center position.
      expect(treeNode(waking, "lock-password-capsule").boundsDevice!.y).toBeGreaterThan(
        treeNode(auth, "lock-password-capsule").boundsDevice!.y + 2,
      );
      const clock = treeNode(auth, "lock-clock-hdmi-1").boundsDevice!;
      expect(Math.abs(clock.x + clock.width / 2 - 640)).toBeLessThanOrEqual(1);
      expectNodes(readCapture(out, main, "primary-idle").tree, ["lock-wake"]);
      const escaping = readCapture(out, other, "escaping").tree;
      expectNodes(escaping, ["lock-ambient-hero", "lock-auth-stage"]);
      const escaped = readCapture(out, other, "escaped").tree;
      expectNodes(escaped, ["lock-wake"]);
      expect(hasNode(escaped, "lock-power-rail")).toBe(false);
      expectNodes(readCapture(out, main, "still-awake").tree, ["lock-power-rail"]);
      expectNodes(readCapture(out, main, "idle-again").tree, ["lock-wake"]);
    } finally {
      cleanup();
    }
  });

  previewTest(
    "Session Lock: privileged IME, Display Off, Suspend and inline power confirmations",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-lock-actions-");
      try {
        const t = createVirtualTimeline();
        const surface = "lock-dp-1";
        t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);
        const atMs = t.after(10);
        t.advance("locked", 30);
        t.click(surface, "lock-wake");
        t.advance("awake", 400);
        const commands: FixtureCommandExpectation[] = [hostCmd("ime.toggle", {}, t.after(5))];
        t.click(surface, "lock-ime-toggle");
        t.advance("ime", 10);
        commands.push({
          name: "wayland.display_power.set",
          payload: { output_instance_id: "all", mode: "off" },
          atMs: t.after(5),
        });
        t.click(surface, "lock-display-off");
        t.advance("display", 10);
        commands.push(hostCmd("host.suspend", {}, t.after(5)));
        t.click(surface, "lock-suspend");
        t.advance("suspend", 10);
        t.click(surface, "lock-reboot");
        t.key(surface, "Escape");
        t.click(surface, "lock-poweroff");
        t.advance("expired", 6100);
        for (const action of ["reboot", "poweroff"]) {
          t.click(surface, `lock-${action}`);
          t.capture(surface, action);
          commands.push(hostCmd(`power.${action}`, {}, t.after(5)));
          t.click(surface, "lock-power-confirm");
          t.advance(`confirmed-${action}`, 10);
        }
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-lock-actions",
          {
            sessionLock: { outcome: "locked" },
            topicUpdates: [
              { topic: "session.lock", atMs, revision: 2, data: makeLockTopic("locked", 32) },
            ],
            commands,
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 2, 0);
        expect(hasText(readCapture(out, surface, "reboot").tree, "Reboot?")).toBe(true);
        expect(hasText(readCapture(out, surface, "poweroff").tree, "Power off?")).toBe(true);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "ADR-0004 Session Lock: multi-output opaque lock, PAM fail/retry/unlock, compositor refusal, and unsettled user",
    () => {
      const { workspace, cleanup } = createPreviewWorkspace("z-shell-preview-session-lock-");
      const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
      const hdmi1 = makeMonitor("hdmi-1", "HDMI-A-1", 1280, 720, { x: 1440 });
      try {
        const t = createVirtualTimeline();
        t.boot([dp1, hdmi1]);
        const [engageAt, hostRegAt, lockedAt] = [t.after(10), t.after(13), t.after(15)];
        t.capture("lock-dp-1", "lock-dp-1", 20);
        t.capture("lock-hdmi-1", "lock-hdmi-1");
        // The host expectation checks that the first ambient commit survived wake.
        t.text("lock-dp-1", "w");
        t.advance("wake-commit", 1);
        t.text("lock-dp-1", "rong");
        t.advance("wrong-commit", 1);
        const wrongAt = t.after(9);
        t.click("lock-dp-1", "lock-submit");
        t.advance("wrong-reply", 10);
        t.settle();
        t.assert("lock-dp-1", "lock-error", {
          property: "text",
          equals: "permission_denied: Authentication failed",
        });
        t.monitors([dp1, hdmi1], "locked-after-wrong-auth");
        t.click("lock-dp-1", "lock-password");
        t.text("lock-dp-1", "correct");
        t.advance("right-commit", 1);
        const [rightAt, unlockingAt, consumeAt, unlockedAt] = [
          t.after(8),
          t.after(13),
          t.after(18),
          t.after(23),
        ];
        t.click("lock-dp-1", "lock-submit");
        t.advance("right-reply", 15);
        t.monitors([dp1, hdmi1], "before-native-unlock");
        t.advance("native-complete", 15);
        t.settle();
        t.monitors([dp1, hdmi1], "after-unlock");

        const cycle = makeLockCycle(
          7,
          { engageAt, lockedAt, wrongAt, rightAt, unlockingAt, consumeAt, unlockedAt },
          "wrong",
        );
        const lockedOut = join(workspace, "locked-out");
        const lockedRun = writePreviewScenario(
          workspace,
          "z-shell-session-lock",
          {
            sessionLock: { outcome: "locked" },
            hostRegisterAtMs: hostRegAt,
            topicUpdates: cycle.updates,
            commands: cycle.commands,
          },
          t.steps,
          {
            fixtureName: "locked-fixture.json",
            scenarioName: "locked-scenario.json",
            requiredCapabilities: ["session-lock", "pixels", "surface.multiple", "virtual-time"],
            mutateFixture: (f) =>
              failHostCommand(f, 4, "permission_denied", "Authentication failed"),
          },
        );
        expectCleanPreview(runPreview(lockedRun.fixture, lockedRun.scenario, lockedOut), 2, 1);
        expect([
          previewSessionLock(lockedOut, "locked-after-wrong-auth").state,
          previewSessionLock(lockedOut, "before-native-unlock").state,
          previewSessionLock(lockedOut, "after-unlock").state,
        ]).toEqual(["locked", "locked", "unlocked"]);
        expect(sessionLockTrace(lockedOut)).toMatchObject({ state: "unlocked", unlockCount: 1 });
        for (const s of ["lock-dp-1", "lock-hdmi-1"])
          expect(previewSurfaces(lockedOut, "after-unlock")).not.toContain(s);
        for (const [surface, w, h] of [
          ["lock-dp-1", 1440, 900],
          ["lock-hdmi-1", 1280, 720],
        ] as const) {
          const cap = readCapture(lockedOut, surface, surface);
          expect([cap.image.width, cap.image.height]).toEqual([w, h]);
          expect([
            pixel(cap.image, 4, 4)[3],
            pixel(cap.image, Math.floor(w / 2), Math.floor(h / 2))[3],
          ]).toEqual([255, 255]);
        }

        for (const phase of ["engaging", "locked"] as const) {
          const tr = createVirtualTimeline();
          tr.boot([dp1]);
          const [lockAt, failAt] = [tr.after(10), tr.after(20)];
          tr.advance("engage-refused", 20);
          tr.monitors([dp1], "refused");
          if (phase === "locked") {
            tr.advance("retry", 1050);
            tr.monitors([dp1], "recovered");
          }
          const outRef = join(workspace, `refused-${phase}-out`);
          const refRun = writePreviewScenario(
            workspace,
            `z-shell-lock-refusal-${phase}`,
            {
              sessionLock: { outcome: "finished" },
              topicUpdates: [
                { topic: "session.lock", atMs: lockAt, revision: 2, data: makeLockTopic(phase, 9) },
              ],
              commands:
                phase === "engaging"
                  ? [
                      hostCmd(
                        "host.lock-failed",
                        { lock_id: 9, reason: "compositor lock refused" },
                        failAt,
                      ),
                    ]
                  : [],
            },
            tr.steps,
            {
              fixtureName: `refused-${phase}-fixture.json`,
              scenarioName: `refused-${phase}-scenario.json`,
              requiredCapabilities: ["session-lock", "surface.multiple", "virtual-time"],
            },
          );
          expectCleanPreview(runPreview(refRun.fixture, refRun.scenario, outRef), 0, 0);
          expect(sessionLockTrace(outRef).unlockCount).toBe(0);
          expect(previewSessionLock(outRef, "refused").state).toBe("refused");
          expect(previewSurfaces(outRef, "refused")).not.toContain("lock-dp-1");
          if (phase === "locked") {
            expect(previewSessionLock(outRef, "recovered").state).toBe("locked");
            expect(previewSurfaces(outRef, "recovered")).toContain("lock-dp-1");
          }
        }

        const tu = createVirtualTimeline();
        tu.boot([dp1]);
        const [uLockedAt, uHostRegAt] = [tu.after(10), tu.after(13)];
        tu.advance("recovered-lock", 20);
        tu.click("lock-dp-1", "lock-wake");
        tu.assert("lock-dp-1", "lock-user-dp-1", { property: "text", equals: "Ada Lovelace" });
        tu.click("lock-dp-1", "lock-password");
        tu.text("lock-dp-1", "correct");
        tu.advance("pw-commit", 1);
        const [uAuthAt, uAuthTopicAt, uConsumeAt, uUnlockingAt, uDoneAt] = [
          tu.after(9),
          tu.after(14),
          tu.after(19),
          tu.after(22),
          tu.after(25),
        ];
        tu.click("lock-dp-1", "lock-submit");
        tu.advance("unlock-flow", 30);
        tu.settle();
        tu.monitors([dp1], "after-unlock");

        const outUnsettled = join(workspace, "unsettled-out");
        const uRun = writePreviewScenario(
          workspace,
          "z-shell-lock-unsettled-user",
          {
            sessionLock: { outcome: "locked" },
            hostRegisterAtMs: uHostRegAt,
            initialTopics: {
              "system.user": {
                uid: 1000,
                username: null,
                display_name: "Ada Lovelace",
                avatar: null,
              },
            },
            topicUpdates: [
              {
                topic: "session.lock",
                atMs: uLockedAt,
                revision: 2,
                data: makeLockTopic("locked", 8),
              },
              {
                topic: "session.lock",
                atMs: uAuthTopicAt,
                revision: 3,
                data: makeLockTopic("locked", 8),
              },
              {
                topic: "session.lock",
                atMs: uUnlockingAt,
                revision: 4,
                data: makeLockTopic("unlocking", 8),
              },
              {
                topic: "session.lock",
                atMs: uDoneAt,
                revision: 5,
                data: makeLockTopic("unlocked", null),
              },
            ],
            commands: [
              hostCmd(
                "host.lock-authenticate",
                { password: "correct", lock_id: 8, ui_session_generation: 1 },
                uAuthAt,
                {
                  result: {
                    data: {
                      token: "unlock-8",
                      daemon_instance_id: "preview-daemon",
                      ui_session_generation: 1,
                      lock_id: 8,
                      auth_attempt_id: 1,
                    },
                  },
                },
              ),
              hostCmd(
                "host.lock-consume-unlock",
                { token: "unlock-8", lock_id: 8, ui_session_generation: 1 },
                uConsumeAt,
                { result: { data: makeLockTopic("unlocking", 8, { revision: 4 }) } },
              ),
              hostCmd(
                "host.lock-unlock-complete",
                { lock_id: 8, ui_session_generation: 1 },
                uDoneAt,
              ),
            ],
          },
          tu.steps,
          {
            fixtureName: "unsettled-fixture.json",
            scenarioName: "unsettled-scenario.json",
            requiredCapabilities: ["session-lock", "surface.multiple", "virtual-time"],
          },
        );
        expectCleanPreview(runPreview(uRun.fixture, uRun.scenario, outUnsettled), 0, 1);
        expect(previewSessionLock(outUnsettled, "after-unlock").state).toBe("unlocked");
        expect(sessionLockTrace(outUnsettled)).toMatchObject({ state: "unlocked", unlockCount: 1 });

        // A post-consume topic revision superseding the consumed snapshot must still fail closed.
        const ts = createVirtualTimeline();
        ts.boot([dp1]);
        const [sLockedAt, sHostRegAt] = [ts.after(10), ts.after(13)];
        ts.advance("superseded-lock", 20);
        ts.click("lock-dp-1", "lock-wake");
        ts.text("lock-dp-1", "correct");
        ts.advance("superseded-pw-commit", 1);
        const [sAuthAt, sAuthTopicAt, sUnlockingAt, sSupersedeAt, sConsumeAt, sFailAt] = [
          ts.after(9),
          ts.after(12),
          ts.after(14),
          ts.after(16),
          ts.after(19),
          ts.after(23),
        ];
        ts.click("lock-dp-1", "lock-submit");
        ts.advance("superseded-flow", 30);
        ts.settle();
        ts.assert("lock-dp-1", "lock-error", {
          property: "text",
          equals: "Session changed before native unlock · Try again",
        });
        ts.monitors([dp1], "still-locked");

        const outSuperseded = join(workspace, "superseded-out");
        const sRun = writePreviewScenario(
          workspace,
          "z-shell-lock-superseded-consume",
          {
            sessionLock: { outcome: "locked" },
            hostRegisterAtMs: sHostRegAt,
            topicUpdates: [
              {
                topic: "session.lock",
                atMs: sLockedAt,
                revision: 2,
                data: makeLockTopic("locked", 10),
              },
              {
                topic: "session.lock",
                atMs: sAuthTopicAt,
                revision: 3,
                data: makeLockTopic("locked", 10),
              },
              {
                topic: "session.lock",
                atMs: sUnlockingAt,
                revision: 4,
                data: makeLockTopic("unlocking", 10),
              },
              {
                topic: "session.lock",
                atMs: sSupersedeAt,
                revision: 5,
                data: makeLockTopic("locked", 10, { last_error: "Unlock interrupted" }),
              },
            ],
            commands: [
              hostCmd(
                "host.lock-authenticate",
                { username: "hewel", password: "correct", lock_id: 10, ui_session_generation: 1 },
                sAuthAt,
                {
                  result: {
                    data: {
                      token: "unlock-10",
                      daemon_instance_id: "preview-daemon",
                      ui_session_generation: 1,
                      lock_id: 10,
                      auth_attempt_id: 1,
                    },
                  },
                },
              ),
              hostCmd(
                "host.lock-consume-unlock",
                { token: "unlock-10", lock_id: 10, ui_session_generation: 1 },
                sConsumeAt,
                { result: { data: makeLockTopic("unlocking", 10, { revision: 4 }) } },
              ),
              hostCmd(
                "host.lock-unlock-failed",
                {
                  lock_id: 10,
                  ui_session_generation: 1,
                  reason: "Session changed before native unlock · Try again",
                },
                sFailAt,
              ),
            ],
          },
          ts.steps,
          {
            fixtureName: "superseded-fixture.json",
            scenarioName: "superseded-scenario.json",
            requiredCapabilities: ["session-lock", "surface.multiple", "virtual-time"],
          },
        );
        expectCleanPreview(runPreview(sRun.fixture, sRun.scenario, outSuperseded), 0, 1);
        expect(previewSessionLock(outSuperseded, "still-locked").state).toBe("locked");
        expect(sessionLockTrace(outSuperseded)).toMatchObject({ state: "locked", unlockCount: 0 });
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Polkit dialog, Power confirmation, and instantExit lock suppression of toasts, Calendar & Polkit",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-polkit-lock-");
      try {
        const dp1 = makeMonitor();
        const prompt = (id: number) =>
          makePolkitPrompt(id, {
            identities: [
              { uid: 1000, username: "hewel" },
              { uid: 0, username: "root" },
            ],
          });
        const t = createVirtualTimeline();
        const updates: FixtureTopicUpdate[] = [];
        const commands: FixtureCommandExpectation[] = [];
        let [lockRev, polkitRev] = [1, 1];

        t.boot([dp1]);
        t.monitors([dp1], "before-calendar");
        t.click("bar-dp-1", "bar-clock");
        t.advance("cal-open", 60);
        t.monitors([dp1], "before-lock");
        updates.push({
          topic: "session.lock",
          atMs: t.after(2),
          revision: ++lockRev,
          data: makeLockTopic("unlocked", null, { sleep_hold: true }),
        });
        t.advance("sleep-hold", 5);
        t.monitors([dp1], "during-sleep-hold");
        t.click("bar-dp-1", "bar-clock");
        t.advance("suppressed-check", 20);
        t.monitors([dp1], "suppressed-while-held");

        updates.push(
          {
            topic: "session.lock",
            atMs: t.after(2),
            revision: ++lockRev,
            data: makeLockTopic("unlocked", null),
          },
          {
            topic: "desktop.notifications",
            atMs: t.after(2),
            revision: 2,
            data: makeNotificationsTopic(
              [makeNotification(2)],
              [makeNotification(2), makeNotification(1)],
            ),
          },
        );
        t.advance("wake", 10);
        t.monitors([dp1], "after-wake");
        t.click("bar-dp-1", "bar-clock");
        t.advance("reopen-cal", 60);
        t.monitors([dp1], "reopened-unlocked");

        updates.push({
          topic: "session.polkit",
          atMs: t.after(5),
          revision: ++polkitRev,
          data: makePolkitTopic(prompt(41)),
        });
        t.capture("polkit-dialog", "polkit", 10);
        commands.push(
          hostCmd("host.polkit-select-identity", { request_id: 41, uid: 0 }, t.after(5)),
        );
        t.click("polkit-dialog", "polkit-identity-0");
        t.advance("id-reply", 10);
        t.click("polkit-dialog", "polkit-input");
        t.text("polkit-dialog", "shoji-secret");
        commands.push(
          hostCmd("host.polkit-respond", { request_id: 41, response: "shoji-secret" }, t.after(5)),
        );
        updates.push({
          topic: "session.polkit",
          atMs: t.after(15),
          revision: ++polkitRev,
          data: makePolkitTopic(null),
        });
        t.click("polkit-dialog", "polkit-submit");
        t.advance("respond-clear", 20);

        updates.push({
          topic: "session.polkit",
          atMs: t.after(5),
          revision: ++polkitRev,
          data: makePolkitTopic(prompt(42)),
        });
        t.advance("polkit-42", 10);
        commands.push(hostCmd("host.polkit-cancel", { request_id: 42 }, t.after(5)));
        updates.push({
          topic: "session.polkit",
          atMs: t.after(15),
          revision: ++polkitRev,
          data: makePolkitTopic(null),
        });
        t.click("polkit-dialog", "polkit-cancel");
        t.advance("cancel-clear", 20);

        updates.push(
          {
            topic: "session.polkit",
            atMs: t.after(5),
            revision: ++polkitRev,
            data: makePolkitTopic(prompt(43)),
          },
          {
            topic: "session.lock",
            atMs: t.after(12),
            revision: ++lockRev,
            data: makeLockTopic("engaging", 11),
          },
        );
        t.advance("lock-suppress", 17);
        t.monitors([dp1], "during-engaging");
        commands.push(
          hostCmd(
            "host.lock-failed",
            { lock_id: 11, reason: "compositor lock refused" },
            t.after(5),
          ),
        );
        updates.push(
          {
            topic: "session.polkit",
            atMs: t.after(15),
            revision: ++polkitRev,
            data: makePolkitTopic(null),
          },
          {
            topic: "session.lock",
            atMs: t.after(15),
            revision: ++lockRev,
            data: makeLockTopic("unlocked", null),
          },
        );
        t.advance("unlock-and-clear", 20);

        t.control(["power", "poweroff"], '{"pendingPowerAction":"poweroff"}');
        t.capture("power-dialog", "power");
        t.assert("power-dialog", "power-dialog-title", { property: "text", equals: "Shut down?" });
        commands.push({ socket: "host", name: "power.poweroff", atMs: t.after(10) });
        t.click("power-dialog", "power-dialog-confirm");
        t.advance("power-exit", 260);
        t.monitors([dp1], "power-closed");

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-polkit-power-lock",
          {
            sessionLock: { outcome: "finished" },
            initialTopics: {
              "desktop.notifications": makeNotificationsTopic(
                [makeNotification(1)],
                [makeNotification(1)],
              ),
            },
            topicUpdates: updates,
            commands,
          },
          t.steps,
          {
            requiredCapabilities: [
              "session-lock",
              "pixels",
              "capture.transparent",
              "surface.multiple",
              "virtual-time",
            ],
          },
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 2, 1);

        for (const step of ["before-calendar", "after-wake"]) {
          expect(previewSurfaces(out, step)).toContain("notification-toasts");
        }
        for (const step of ["before-lock", "reopened-unlocked"]) {
          expect(previewSurfaces(out, step)).toContain("panel-calendar");
          expect(previewSurfaces(out, step)).not.toContain("notification-toasts");
        }
        for (const step of ["during-sleep-hold", "suppressed-while-held", "during-engaging"]) {
          const s = previewSurfaces(out, step);
          expect(s, step).not.toContain("notification-toasts");
          expect(s, step).not.toContain("panel-calendar");
        }
        expect(previewSurfaces(out, "during-engaging")).not.toContain("polkit-dialog");
        expect(previewSurfaces(out, "during-engaging")).not.toContain("lock-dp-1");
        expect(previewSurfaces(out, "power-closed")).not.toContain("power-dialog");
        expect(sessionLockTrace(out).unlockCount).toBe(0);

        const polkit = readCapture(out, "polkit-dialog", "polkit").tree;
        expect([
          treeNode(polkit, "polkit-identity-1000").text,
          treeNode(polkit, "polkit-identity-0").text,
          treeNode(polkit, "polkit-action-id").text,
        ]).toEqual(["hewel", "root", "org.zshell.preview.authorize"]);
        expect(
          treeNode(readCapture(out, "power-dialog", "power").tree, "power-dialog-title").text,
        ).toBe("Shut down?");
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Notification display preference survives hotplug, splits fullscreen layers, and honors fixed positions",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-toast-routing-");
      try {
        const internal = makeMonitor("internal", "eDP-1", 1280, 800);
        const external = makeMonitor("external", "HDMI-A-1", 1280, 800, { x: 1280 });
        const prefs = (policy: string, position: BarPosition = "top", toastPos?: string) =>
          makeSettings({
            bar: { position },
            notifications: {
              output: "HDMI-A-1",
              show_over_fullscreen: policy,
              ...(toastPos ? { position: toastPos } : {}),
            },
          });
        const batch = makeNotificationsTopic([
          makeNotification(1, {
            app_name: "Power",
            summary: "Charge estimate",
            body: "",
            urgency: 1,
          }),
          makeNotification(2, {
            app_name: "Power",
            summary: "Battery critical",
            body: "",
            urgency: 2,
          }),
        ]);
        const [normal, urgent] = ["notification-toasts", "notification-toasts-critical"];
        const fixedPositions = [
          "top-left",
          "top-center",
          "top-right",
          "bottom-left",
          "bottom-center",
          "bottom-right",
        ] as const;

        const t = createVirtualTimeline();
        const updates: FixtureTopicUpdate[] = [];
        let settingsRev = 1;
        t.monitors([internal, external]);
        t.capture(normal, "quiet", 450);
        t.capture("bar-external", "clock");
        updates.push({
          topic: "settings",
          atMs: t.after(5),
          revision: ++settingsRev,
          data: prefs("critical"),
        });
        t.capture(normal, "ordinary", 450);
        t.capture(urgent, "critical");
        t.monitors([internal], "unplug");
        t.capture(urgent, "unplugged", 450);
        t.monitors([internal, external], "reconnect");
        t.capture(urgent, "reconnected", 450);
        updates.push({
          topic: "desktop.notifications",
          atMs: t.after(5),
          revision: 2,
          data: { ...batch, dnd: true },
        });
        t.advance("dnd", 30);
        t.settle("suppressed");
        updates.push(
          {
            topic: "settings",
            atMs: t.after(5),
            revision: ++settingsRev,
            data: prefs("all", "left"),
          },
          { topic: "desktop.notifications", atMs: t.after(10), revision: 3, data: batch },
        );
        t.capture(normal, "all", 450);
        updates.push({
          topic: "desktop.notifications",
          atMs: t.after(5),
          revision: 4,
          data: makeNotificationsTopic([
            ...batch.popups,
            makeNotification(3, { app_name: "Mail", summary: "Charge estimate", body: "" }),
          ]),
        });
        for (const pos of fixedPositions) {
          updates.push({
            topic: "settings",
            atMs: t.after(10),
            revision: ++settingsRev,
            data: prefs("critical", pos === "bottom-right" ? "right" : "top", pos),
          });
          t.capture(normal, pos, 450);
          if (pos === "top-left") t.capture(urgent, "top-critical");
          if (pos === "bottom-right") {
            t.capture(urgent, "side-critical");
            t.capture("bar-external", "side-bar");
          }
          if (pos === "bottom-left") t.capture(urgent, "bottom-critical");
        }

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-toast-routing",
          {
            initialTopics: { settings: prefs("none"), "desktop.notifications": batch },
            topicUpdates: updates,
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 17, 0);

        const cap = (s: string, id: string) => readCapture(out, s, id);
        const quiet = cap(normal, "quiet");
        expect(quiet.frame.layer).toMatchObject({ output: "external", layer: "top" });
        const topBar = cap("bar-external", "clock");
        const clock = treeNode(topBar.tree, "bar-clock").boundsLogical!;
        expect(
          Math.abs(
            quiet.frame.layer!.margin.left + quiet.image.width / 2 - (clock.x + clock.width / 2),
          ),
        ).toBeLessThan(2);

        const [critical, ordinary] = [cap(urgent, "critical"), cap(normal, "ordinary")];
        expect(critical.frame.layer).toMatchObject({ output: "external", layer: "overlay" });
        expect(ordinary.frame.layer).toMatchObject({ output: "external", layer: "top" });
        expect(
          hasText(critical.tree, "Battery critical") &&
            !hasText(critical.tree, "Charge estimate") &&
            hasText(ordinary.tree, "Charge estimate"),
        ).toBe(true);
        const critCard = treeNode(critical.tree, "toast-shell-2").boundsLogical!;
        expect(ordinary.frame.layer!.margin.top).toBeGreaterThanOrEqual(
          critical.frame.layer!.margin.top + critCard.y + critCard.height,
        );
        for (const id of ["unplugged", "reconnected"])
          expect(cap(urgent, id).frame.layer?.output).toBe("internal");
        for (const s of [urgent, normal])
          expect(previewSurfaces(out, "suppressed")).not.toContain(s);

        const next = cap(normal, "all");
        expect(next.frame.layer).toMatchObject({ output: "external", layer: "overlay" });
        expect(next.frame.layer!.margin.left).toBeLessThan(100);
        expect(next.frame.layer!.margin.top).toBeGreaterThan(quiet.frame.layer!.margin.top);

        const topCrit = cap(urgent, "top-critical");
        expect(
          topCrit.frame.layer!.margin.top +
            treeNode(topCrit.tree, "toast-shell-2").boundsLogical!.y,
        ).toBeGreaterThanOrEqual(topBar.frame.layer!.exclusiveZone);
        const sideCrit = cap(urgent, "side-critical");
        const sideCard = treeNode(sideCrit.tree, "toast-shell-2").boundsLogical!;
        const sideBar = cap("bar-external", "side-bar").frame.layer!;
        expect(sideCrit.frame.layer!.anchor).toContain("right");
        expect(
          sideCrit.frame.layer!.margin.right + sideCrit.image.width - sideCard.x - sideCard.width,
        ).toBeGreaterThanOrEqual(sideBar.exclusiveZone);

        for (const pos of fixedPositions) {
          const { frame, image, tree } = cap(normal, pos);
          const { anchor, margin } = frame.layer!;
          const [first, second] = [
            treeNode(tree, "toast-shell-1").boundsLogical!,
            treeNode(tree, "toast-shell-3").boundsLogical!,
          ];
          const left =
            (anchor.includes("right") ? external.width - margin.right - image.width : margin.left) +
            first.x;
          const right = external.width - (left + first.width);
          if (pos.endsWith("left")) expect(left).toBeLessThan(50);
          else if (pos.endsWith("right")) {
            const reserved = pos === "bottom-right" ? sideBar.exclusiveZone : 0;
            expect(right).toBeGreaterThanOrEqual(reserved);
            expect(right).toBeLessThan(reserved + 50);
          } else expect(Math.abs(right - left)).toBeLessThan(12);

          if (pos.startsWith("top")) {
            expect(anchor).toContain("top");
            expect(first.y + first.height).toBeLessThanOrEqual(second.y);
          } else {
            expect(anchor).toContain("bottom");
            expect(second.y + second.height).toBeLessThanOrEqual(first.y);
            if (pos === "bottom-left") {
              const botCrit = cap(urgent, "bottom-critical");
              const head = treeNode(botCrit.tree, "toast-shell-2").boundsLogical!;
              const edgeGap =
                botCrit.frame.layer!.margin.bottom + botCrit.image.height - head.y - head.height;
              expect(edgeGap).toBeGreaterThanOrEqual(0);
              expect(edgeGap).toBeLessThan(50);
              expect(margin.bottom + image.height - first.y - first.height).toBeGreaterThanOrEqual(
                edgeGap + head.height,
              );
            }
          }
        }
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Multi-output bar focus, overlay pinning (HiDPI scale) and primary output hotplug retargeting",
    () => {
      const { workspace, cleanup } = createPreviewWorkspace("z-shell-preview-multi-output-");
      try {
        const outPin = join(workspace, "pin-out");
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const hdmi2x = makeMonitor("hdmi-1", "HDMI-A-1", 2560, 1440, { x: 1440, scale: 2 });
        const windows = (activeId: number) => ({
          capability: "controllable",
          windows: [1, 2].map((id) =>
            makeWindow(id, "terminal", `Window ${id}`, {
              output_instance_ids: [id],
              activated: id === activeId,
            }),
          ),
        });
        const notifs = (...ids: number[]) =>
          makeNotificationsTopic(ids.map((id) => makeNotification(id, { app_name: "Preview" })));
        const overlays = ["notification-toasts", "osd-overlay", "polkit-dialog"] as const;
        const bars = ["bar-dp-1", "bar-hdmi-1"];
        const tp = createVirtualTimeline();
        tp.monitors([dp1, hdmi2x]);
        tp.advance("ready", 30);
        const firstAt = tp.after(10);
        tp.advance("start-entry", 24);
        tp.capture("osd-overlay", "osd-overlay-entering", 32);
        tp.advance("open", 450);
        const pauseAt = tp.after(20);
        tp.click("notification-toasts", "toast-group-toggle-2");
        tp.advance("expanded", 250);
        for (const s of [...overlays, ...bars]) tp.capture(s, `${s}-initial`);
        tp.click("polkit-dialog", "polkit-input");
        tp.text("polkit-dialog", "preview-secret");
        const focusAt = tp.after(10);
        tp.advance("focus-hdmi", 30);
        const mergeAt = tp.after(10);
        tp.advance("merge", 450);
        for (const s of [...overlays, ...bars]) tp.capture(s, `${s}-pinned`);
        const respondAt = tp.after(10);
        tp.click("polkit-dialog", "polkit-submit");
        tp.advance("respond", 20);
        const [clearAt, resumeAt] = [tp.after(10), tp.after(20)];
        tp.advance("expire", 1800);
        tp.monitors([dp1, hdmi2x], "between-sessions");
        const nextAt = tp.after(10);
        tp.advance("next-session", 450);
        for (const s of overlays) tp.capture(s, `${s}-next`);

        const pinRun = writePreviewScenario(
          workspace,
          "z-shell-pinned-overlays",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(
                makeOutput(1, "DP-1", 1440, 900),
                makeOutput(2, "HDMI-A-1", 1280, 720, {
                  x: 1440,
                  mode_width: 2560,
                  mode_height: 1440,
                  scale: 2,
                }),
              ),
              "wayland.windows": windows(1),
              "system.audio": makeAudioTopic(0.5),
            },
            topicUpdates: [
              { topic: "desktop.notifications", atMs: firstAt, revision: 2, data: notifs(2, 1) },
              { topic: "system.audio", atMs: firstAt, revision: 2, data: makeAudioTopic(0.6) },
              {
                topic: "session.polkit",
                atMs: firstAt,
                revision: 2,
                data: makePolkitTopic(makePolkitPrompt(41)),
              },
              { topic: "wayland.windows", atMs: focusAt, revision: 2, data: windows(2) },
              { topic: "desktop.notifications", atMs: mergeAt, revision: 3, data: notifs(3, 2, 1) },
              { topic: "system.audio", atMs: mergeAt, revision: 3, data: makeAudioTopic(0.7) },
              { topic: "desktop.notifications", atMs: clearAt, revision: 4, data: notifs() },
              { topic: "session.polkit", atMs: clearAt, revision: 3, data: makePolkitTopic(null) },
              { topic: "desktop.notifications", atMs: nextAt, revision: 5, data: notifs(4) },
              { topic: "system.audio", atMs: nextAt, revision: 4, data: makeAudioTopic(0.8) },
              {
                topic: "session.polkit",
                atMs: nextAt,
                revision: 4,
                data: makePolkitTopic(makePolkitPrompt(42)),
              },
            ],
            commands: [
              { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseAt },
              { name: "notifications.set-paused", payload: { paused: false }, atMs: resumeAt },
              hostCmd(
                "host.polkit-respond",
                { request_id: 41, response: "preview-secret" },
                respondAt,
              ),
            ],
          },
          tp.steps,
          { fixtureName: "pin-fixture.json", scenarioName: "pin-scenario.json" },
        );
        expectCleanPreview(runPreview(pinRun.fixture, pinRun.scenario, outPin), 14, 0);
        const titles = (stage: string) =>
          bars.map((bar) => {
            const { tree } = readCapture(outPin, bar, `${bar}-${stage}`);
            return hasNode(tree, "bar-active-window")
              ? treeNode(tree, "bar-active-window-title").text
              : null;
          });
        expect(titles("initial")).toEqual(["Window 1", null]);
        expect(titles("pinned")).toEqual([null, "Window 2"]);
        for (const s of overlays)
          expect(previewSurfaces(outPin, "between-sessions")).not.toContain(s);
        const checkSize = (surface: string, stage: string, w: number, h: number) => {
          const c = readCapture(outPin, surface, `${surface}-${stage}`);
          expect([c.image.width, c.image.height], `${surface} ${stage}`).toEqual([w, h]);
          return c.tree;
        };
        expectNodes(checkSize("notification-toasts", "initial", 416, 864), [
          "toast-expanded-scroll",
        ]);
        expectNodes(checkSize("notification-toasts", "pinned", 416, 864), ["toast-card-3"]);
        expectNodes(checkSize("notification-toasts", "next", 832, 912), ["toast-card-4"]);
        for (const [stage, scale, value] of [
          ["entering", 1, "60%"],
          ["initial", 1, "60%"],
          ["pinned", 1, "70%"],
          ["next", 2, "80%"],
        ] as const) {
          const { image, frame, tree } = readCapture(outPin, "osd-overlay", `osd-overlay-${stage}`);
          expect(treeNode(tree, "osd-value").text).toBe(value);
          expect([image.width, image.height]).toEqual([376 * scale, 138 * scale]);
          expect(maxRowAlpha(image, 0), `${stage} top`).toBeLessThanOrEqual(2);
          expect(maxRowAlpha(image, image.height - 1), `${stage} bottom`).toBeLessThanOrEqual(2);
          expect(maxColAlpha(image, 0), `${stage} left`).toBeLessThanOrEqual(2);
          expect(maxColAlpha(image, image.width - 1), `${stage} right`).toBeLessThanOrEqual(2);
          if (stage !== "entering") {
            const pill = treeNode(tree, "osd-pill").boundsLogical!;
            expect(frame.layer!.margin.bottom + image.height / scale - pill.y - pill.height).toBe(
              80,
            );
          }
        }
        checkSize("polkit-dialog", "initial", 1440, 900);
        checkSize("polkit-dialog", "pinned", 1440, 900);
        checkSize("polkit-dialog", "next", 2560, 1440);

        const outHot = join(workspace, "hotplug-out");
        const hdmi1 = makeMonitor("hdmi-1", "HDMI-A-1", 1280, 720, { x: 1440 });
        const th = createVirtualTimeline();
        th.boot([dp1, hdmi1]);
        const volAt = th.after(10);
        th.advance("live-osd", 10);
        const q1At = th.after(10);
        th.click("bar-dp-1", "bar-launcher");
        th.advance("launcher-ready", 550);
        th.assert("notification-toasts", "toast-card-1", { property: "exists", equals: true });
        th.assert("osd-overlay", "osd-value", { property: "text", equals: "80%" });
        th.control(
          ["layer-namespaces"],
          nsJson([
            ["bar-backdrop-dp-1", "dp-1", "z-shell-backdrop"],
            ["bar-backdrop-hdmi-1", "hdmi-1", "z-shell-backdrop"],
            ["bar-dp-1", "dp-1", "z-shell-bar"],
            ["bar-hdmi-1", "hdmi-1", "z-shell-bar"],
            ["launcher-overlay", "dp-1", "z-shell-overlay"],
            ["notification-toasts", "dp-1", "z-shell-notifications"],
            ["osd-overlay", "dp-1", "z-shell-osd"],
          ]),
        );
        const q2At = th.after(10);
        th.monitors([hdmi1], "remove-primary-output");
        th.advance("retarget-reply", 550);
        th.settle();
        th.control(
          ["layer-namespaces"],
          nsJson([
            ["bar-backdrop-hdmi-1", "hdmi-1", "z-shell-backdrop"],
            ["bar-hdmi-1", "hdmi-1", "z-shell-bar"],
            ["launcher-overlay", "hdmi-1", "z-shell-overlay"],
            ["notification-toasts", "hdmi-1", "z-shell-notifications"],
            ["osd-overlay", "hdmi-1", "z-shell-osd"],
          ]),
        );
        th.assert("notification-toasts", "toast-card-1", { property: "exists", equals: true });
        th.assert("osd-overlay", "osd-value", { property: "text", equals: "80%" });
        th.assert("bar-hdmi-1", "bar-launcher", { property: "exists", equals: true });
        th.capture("launcher-overlay", "launcher");
        th.capture("osd-overlay", "osd");
        th.capture("notification-toasts", "toasts");

        const item = {
          provider_id: "desktop",
          item_id: "alacritty.desktop",
          title: "Alacritty",
          actions: [],
          score: 100,
        };
        const hotRun = writePreviewScenario(
          workspace,
          "z-shell-hotplug",
          {
            initialTopics: {
              "desktop.notifications": makeNotificationsTopic([makeNotification(1)]),
              "system.audio": makeAudioTopic(0.65),
            },
            topicUpdates: [
              { topic: "system.audio", atMs: volAt, revision: 2, data: makeAudioTopic(0.8) },
            ],
            commands: [
              {
                name: "launcher.query",
                payload: { query: "", query_id: 1, limit: 48 },
                atMs: q1At,
                result: { data: { query_id: 1, items: [item] } },
              },
              {
                name: "launcher.query",
                payload: { query: "", query_id: 2, limit: 48 },
                atMs: q2At,
                result: { data: { query_id: 2, items: [item] } },
              },
            ],
          },
          th.steps,
          { fixtureName: "hotplug-fixture.json", scenarioName: "hotplug-scenario.json" },
        );
        expectCleanPreview(runPreview(hotRun.fixture, hotRun.scenario, outHot), 3, 5);
        const afterHot = previewSurfaces(outHot, "remove-primary-output");
        for (const gone of ["bar-dp-1", "wallpaper-dp-1", "dock-dp-1"])
          expect(afterHot).not.toContain(gone);
        expect(afterHot).toEqual(
          expect.arrayContaining([
            "bar-hdmi-1",
            "notification-toasts",
            "osd-overlay",
            "launcher-overlay",
          ]),
        );
        const lCap = readCapture(outHot, "launcher-overlay", "launcher");
        expect([lCap.image.width, lCap.image.height]).toEqual([1280, 720]);
        expect(treeNode(readCapture(outHot, "osd-overlay", "osd").tree, "osd-value").text).toBe(
          "80%",
        );
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Quick Settings reflows the visible popup, interrupts navigation and settles immediately on reduced motion",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-motion-quick-settings-");
      try {
        const t = createVirtualTimeline();
        const surface = "panel-quick-settings";
        t.boot([makeMonitor()]);
        t.step({ id: "enable-blur", op: "setBackgroundBlurSupported", supported: true });
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture(surface, "collapsed", 500);
        t.click(surface, "qs-power-toggle");
        t.capture(surface, "opening");
        t.capture(surface, "expanding", 48);
        t.capture(surface, "expanded", 500);
        t.click(surface, "qs-power-toggle");
        t.capture(surface, "collapsing", 48);
        t.capture(surface, "closed", 500);

        // Interrupt a drill-down twice, before either the spatial or content effect finishes.
        t.click("bar-dp-1", "bar-network");
        t.capture(surface, "network", 55);
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture(surface, "reverse");
        t.click("bar-dp-1", "bar-audio");
        t.capture(surface, "sound", 40);
        const reduceAt = t.after(5);
        t.capture(surface, "reduced", 15);
        t.capture(surface, "settled", 600);
        t.click(surface, "qs-back");
        t.capture(surface, "instant");
        t.capture(surface, "rest", 400);

        const theme = { backdrop_blur: true, motion_scheme: "expressive" };
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-motion-qs",
          {
            initialTopics: {
              settings: makeSettings({ theme }),
              "system.network": makeNetworkTopic(),
              "system.audio": makeAudioTopic(0.6),
            },
            topicUpdates: [
              {
                topic: "settings",
                revision: 2,
                atMs: reduceAt,
                data: makeSettings({ theme: { ...theme, motion_scheme: "reduced" } }),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 13, 0);
        const cap = (name: string) => readCapture(out, surface, name);
        const height = (name: string) =>
          readCaptureFrame(out, surface, name).windowGeometry!.height;
        const short = height("collapsed");
        const tall = height("expanded");
        expect(height("opening")).toBe(short);
        expect(height("closed")).toBe(short);
        for (const name of ["expanding", "collapsing"]) {
          const { frame, tree } = cap(name);
          const bounds = frame.windowGeometry!;
          expect(bounds.height).toBeGreaterThan(short);
          expect(bounds.height).toBeLessThan(tall);
          expect(hasNode(tree, "qs-power-menu")).toBe(name === "expanding");
          expect(Array.isArray(frame.blurRegion)).toBe(true);
          if (Array.isArray(frame.blurRegion)) {
            const bottom = Math.max(...frame.blurRegion.map((rect) => rect.y + rect.height));
            expect(Math.abs(bottom - bounds.y - bounds.height)).toBeLessThanOrEqual(1);
          }
        }
        expect(height("reverse")).toBe(height("network"));
        expect(hasNode(cap("network").tree, "qs-main")).toBe(false);
        expect(hasNode(cap("reverse").tree, "qs-main")).toBe(true);
        const sound = cap("sound").tree;
        expectNodes(sound, ["qs-page-sound"]);
        expect(hasNode(sound, "qs-page-wifi") || hasNode(sound, "qs-main")).toBe(false);
        expect(height("reduced")).toBe(height("settled"));
        expect(height("instant")).toBe(height("rest"));
        expect(height("instant")).toBe(short);
        expectNodes(cap("instant").tree, ["qs-main"]);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Media opens Sound on its live popup and drops the old controls before compositor dismissal",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-motion-media-");
      try {
        const t = createVirtualTimeline();
        const monitors = [makeMonitor()];
        const surface = "panel-media";
        t.boot(monitors);
        t.control(["panel", "media"], '{"activePanel":"media"}');
        t.advance("open-media", 400);
        t.click(surface, "media-sink-toggle");
        t.capture(surface, "drawer", 450);
        t.click(surface, "media-sound-settings");
        t.capture(surface, "handoff");
        t.capture(surface, "sound", 450);
        t.click(surface, "qs-back");
        t.capture(surface, "main", 400);
        t.control(["panel", "battery"], '{"activePanel":"battery"}');
        t.capture(surface, "battery", 50);
        t.step({ id: "dismiss", op: "popupDone", surface });
        t.monitors(monitors, "after-dismiss");
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-motion-media",
          {
            initialTopics: { "system.audio": makeAudioTopic(0.5) },
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 5, 0);
        const before = readCapture(out, surface, "drawer");
        const start = readCapture(out, surface, "handoff");
        expect(start.frame.windowGeometry).toEqual(before.frame.windowGeometry);
        expect(hasNode(start.tree, "media-sink-drawer")).toBe(false);
        expectNodes(readCapture(out, surface, "sound").tree, ["qs-page-sound", "qs-back"]);
        expectNodes(readCapture(out, surface, "main").tree, ["qs-main"]);
        expect(hasNode(readCapture(out, surface, "battery").tree, "qs-main")).toBe(false);
        expect(previewSurfaces(out, "after-dismiss")).not.toContain(surface);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Dock input and blur grow from the center rather than jumping to the new app count",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-motion-dock-");
      try {
        const t = createVirtualTimeline();
        const surface = "dock-dp-1";
        t.boot([makeMonitor("dp-1", "DP-1", 1000, 800)]);
        t.step({ id: "enable-blur", op: "setBackgroundBlurSupported", supported: true });
        t.capture(surface, "small", 300);
        const expandAt = t.after(10);
        t.capture(surface, "growing", 48);
        for (const [id, x] of [
          ["outside", 640],
          ["inside", 550],
        ] as const) {
          t.step({ id, op: "pointer.click", surface, position: { x, y: 80 }, button: "primary" });
        }
        const launchAt = t.after(5);
        t.capture(surface, "large", 650);
        const apps = (count: number) => ({
          available: true,
          count,
          pinned_apps: Array.from({ length: count }, (_, i) => `app${i}.desktop`),
        });
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-motion-dock",
          {
            initialTopics: {
              settings: makeSettings({ theme: { backdrop_blur: true } }),
              "desktop.apps": apps(1),
            },
            topicUpdates: [{ topic: "desktop.apps", revision: 2, atMs: expandAt, data: apps(6) }],
            commands: [{ name: "apps.launch", payload: { id: "app1.desktop" }, atMs: launchAt }],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 3, 0);
        const width = (id: string) => {
          const { blurRegion } = readCaptureFrame(out, surface, id);
          if (!Array.isArray(blurRegion)) throw new Error(`Missing dock blur in ${id}`);
          const left = Math.min(...blurRegion.map((rect) => rect.x));
          const right = Math.max(...blurRegion.map((rect) => rect.x + rect.width));
          expect(Math.abs((left + right) / 2 - 500), id).toBeLessThanOrEqual(1);
          return right - left;
        };
        const moving = width("growing");
        expect(moving).toBeGreaterThan(width("small"));
        expect(moving).toBeLessThan(width("large"));
        expect(previewStep(out, "outside").result?.inputRegionAccepted).toBe(false);
        expect(previewStep(out, "inside").result?.inputRegionAccepted).toBe(true);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Bar popup handoffs, same-trigger reopen suppression, and multi-output ungrabbed backdrop dismiss",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-popup-handoff-");
      try {
        const monitors = [
          makeMonitor("dp-1", "DP-1", 1440, 900),
          makeMonitor("hdmi-1", "HDMI-A-1", 1280, 720, { x: 1440 }),
        ];
        const t = createVirtualTimeline();
        t.boot(monitors);

        t.click("bar-dp-1", "bar-clock");
        t.advance("cal-open", 250);
        t.monitors(monitors, "after-open-cal");
        t.click("bar-dp-1", "bar-ime", "secondary");
        t.advance("ime-15", 15);
        t.monitors(monitors, "after-ime-15ms");
        t.advance("ime-250", 250);
        t.monitors(monitors, "after-ime-250ms");
        t.key("ime-menu", "Escape");
        t.advance("dismiss-ime", 250);
        t.monitors(monitors, "after-dismiss-ime");

        t.click("bar-dp-1", "bar-clock");
        t.advance("reopen-cal", 250);
        t.step({ id: "compositor-dismiss-cal", op: "popupDone", surface: "panel-calendar" });
        t.advance("popup-done-gap", 10);
        t.click("bar-dp-1", "bar-quick-settings");
        t.advance("qs-open", 250);
        t.monitors(monitors, "after-compositor-qs");
        t.click("bar-dp-1", "bar-sysmon");
        t.advance("sysmon-15", 15);
        t.monitors(monitors, "after-sysmon-15ms");
        t.advance("sysmon-250", 250);
        t.monitors(monitors, "after-sysmon-250ms");
        t.step({
          id: "compositor-dismiss-sysmon",
          op: "popupDone",
          surface: "panel-system-monitor",
        });
        t.advance("sysmon-gap", 10);
        t.click("bar-dp-1", "bar-sysmon");
        t.advance("same-trigger-close", 250);
        t.monitors(monitors, "after-same-trigger-close");

        t.click("bar-dp-1", "bar-clock");
        t.advance("cal-dp1", 250);
        t.click("bar-dp-1", "bar-quick-settings");
        t.advance("qs-ungrabbed", 250);
        t.monitors(monitors, "while-ungrabbed");
        t.capture("bar-backdrop-dp-1", "dp1-ungrabbed");
        t.capture("bar-backdrop-hdmi-1", "hdmi1-ungrabbed");
        t.click("bar-backdrop-hdmi-1", "bar-popover-backdrop-hdmi-1");
        t.advance("secondary-dismiss", 250);
        t.monitors(monitors, "after-secondary-dismiss");
        t.click("bar-hdmi-1", "bar-clock");
        t.advance("hdmi-cal", 250);
        t.monitors(monitors, "after-hdmi-open");

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-popup-handoff",
          {
            initialTopics: {
              "desktop.ime": makeImeTopic({
                mode: "indicator_only",
                candidate_layout: "auto",
                active_im: { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                group_ims: [
                  { unique_name: "keyboard-us", label: "English", short_label: "EN" },
                  { unique_name: "rime", label: "Rime", short_label: "中" },
                ],
              }),
            },
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 2, 0);

        const surfs = (step: string) => previewSurfaces(out, step);
        expect(surfs("after-open-cal")).toContain("panel-calendar");
        expect(surfs("after-ime-15ms")).not.toContain("panel-calendar");
        expect(surfs("after-ime-15ms")).toContain("ime-menu");
        expect(surfs("after-ime-250ms")).toContain("ime-menu");
        expect(surfs("after-dismiss-ime")).not.toContain("ime-menu");
        expect(surfs("after-compositor-qs")).toContain("panel-quick-settings");
        expect(surfs("after-compositor-qs")).not.toContain("panel-calendar");
        expect(surfs("after-sysmon-15ms")).not.toContain("panel-quick-settings");
        expect(surfs("after-sysmon-15ms")).toContain("panel-system-monitor");
        expect(surfs("after-sysmon-250ms")).toContain("panel-system-monitor");
        expect(surfs("after-same-trigger-close")).not.toContain("panel-system-monitor");
        expect(surfs("while-ungrabbed")).toContain("panel-quick-settings");
        expect(
          treeNode(
            readCapture(out, "bar-backdrop-dp-1", "dp1-ungrabbed").tree,
            "bar-popover-backdrop-dp-1",
          ).state?.focused,
        ).toBe(true);
        expect(
          treeNode(
            readCapture(out, "bar-backdrop-hdmi-1", "hdmi1-ungrabbed").tree,
            "bar-popover-backdrop-hdmi-1",
          ).state?.focused ?? false,
        ).toBe(false);
        expect(surfs("after-secondary-dismiss")).not.toContain("panel-quick-settings");
        expect(surfs("after-hdmi-open")).toContain("panel-calendar");
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "SNI lazy tray menus, Activate fallback, hidden-tray right-click, batteryless QS profile drawer & focus-gated slider wheel",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-tray-interactions-",
      );
      try {
        const dp1 = makeMonitor();
        const trayItems = (
          menus: { telegram?: unknown; wine?: unknown; overflow?: unknown } = {},
        ) => [
          makeTrayItem("telegram", {
            app_id: "org.telegram.desktop",
            title: "Telegram",
            item_is_menu: true,
            has_menu: true,
            menu: menus.telegram ?? null,
          }),
          makeTrayItem("wine-app", {
            app_id: "wine-tray",
            title: "Wine App",
            has_menu: true,
            menu: menus.wine ?? null,
          }),
          makeTrayItem("legacy-overflow", {
            app_id: "legacy-indicator",
            title: "Legacy Indicator",
            has_menu: true,
            menu: menus.overflow ?? null,
          }),
          makeTrayItem("empty-lazy", {
            app_id: "empty-lazy-app",
            title: "Empty Lazy",
            item_is_menu: true,
            has_menu: true,
          }),
          makeTrayItem("dropbox-99", {
            app_id: "dropbox",
            title: "Dropbox",
            menu: makeTrayMenu(1, [makeTrayMenuNode(1, "Pause syncing")]),
          }),
          makeTrayItem("steam-42", { app_id: "steam", title: "Steam" }),
        ];
        const tgRootMenu = makeTrayMenu(1, [
          makeTrayMenuNode(10, "Open Telegram"),
          makeTrayMenuNode(20, "Accounts", { is_submenu: true, children_display: "submenu" }),
        ]);
        const tgExpandedMenu = makeTrayMenu(2, [
          makeTrayMenuNode(10, "Open Telegram"),
          makeTrayMenuNode(20, "Accounts", {
            is_submenu: true,
            children_display: "submenu",
            children: [makeTrayMenuNode(21, "Personal (@ada)")],
          }),
        ]);
        const wineMenu = makeTrayMenu(1, [makeTrayMenuNode(30, "Restore Wine Window")]);
        const overflowMenu = makeTrayMenu(1, [makeTrayMenuNode(40, "Overflow Settings")]);

        const t = createVirtualTimeline();
        const updates: FixtureTopicUpdate[] = [];
        const commands: FixtureCommandExpectation[] = [];
        let [trayRev, powerRev] = [1, 1];
        t.boot([dp1]);

        updates.push({
          topic: "desktop.tray",
          atMs: t.after(6),
          revision: ++trayRev,
          data: { available: true, items: trayItems({ telegram: tgRootMenu }) },
        });
        commands.push({ name: "tray.prepare-menu", payload: { id: "telegram" }, atMs: t.after(8) });
        t.click("bar-dp-1", "tray-item-telegram");
        t.capture("tray-menu", "tg-root", 250);

        updates.push({
          topic: "desktop.tray",
          atMs: t.after(6),
          revision: ++trayRev,
          data: { available: true, items: trayItems({ telegram: tgExpandedMenu }) },
        });
        commands.push({
          name: "tray.prepare-menu",
          payload: { id: "telegram", menu_id: 20 },
          atMs: t.after(8),
        });
        t.click("tray-menu", "tray-menu-item-20");
        t.capture("tray-menu", "tg-sub", 120);

        commands.push(
          { name: "tray.menu-item", payload: { id: "telegram", menu_id: 21 }, atMs: t.after(5) },
          { name: "tray.close-menu", payload: { id: "telegram" }, atMs: t.after(8) },
        );
        t.click("tray-menu", "tray-menu-item-21");
        t.advance("tg-close", 250);

        commands.push(
          {
            name: "tray.activate",
            payload: { id: "wine-app" },
            atMs: t.after(5),
            result: { data: { fallback_menu: true } },
          },
          { name: "tray.prepare-menu", payload: { id: "wine-app" }, atMs: t.after(10) },
        );
        updates.push({
          topic: "desktop.tray",
          atMs: t.after(8),
          revision: ++trayRev,
          data: { available: true, items: trayItems({ telegram: tgExpandedMenu, wine: wineMenu }) },
        });
        t.click("bar-dp-1", "tray-item-wine-app");
        t.capture("tray-menu", "wine-fallback", 250);
        commands.push({ name: "tray.close-menu", payload: { id: "wine-app" }, atMs: t.after(5) });
        t.key("tray-menu", "Escape");
        t.advance("wine-close", 250);

        t.click("bar-dp-1", "bar-tray-overflow-toggle");
        t.advance("ov-1", 250);
        commands.push(
          {
            name: "tray.activate",
            payload: { id: "legacy-overflow" },
            atMs: t.after(5),
            result: { data: { fallback_menu: true } },
          },
          { name: "tray.prepare-menu", payload: { id: "legacy-overflow" }, atMs: t.after(10) },
        );
        updates.push({
          topic: "desktop.tray",
          atMs: t.after(8),
          revision: ++trayRev,
          data: {
            available: true,
            items: trayItems({ telegram: tgExpandedMenu, wine: wineMenu, overflow: overflowMenu }),
          },
        });
        t.click("tray-overflow", "tray-overflow-item-legacy-overflow");
        t.capture("tray-menu", "overflow-fallback", 250);
        t.monitors([dp1], "after-overflow-handoff");
        commands.push({
          name: "tray.close-menu",
          payload: { id: "legacy-overflow" },
          atMs: t.after(5),
        });
        t.key("tray-menu", "Escape");
        t.advance("ov-close", 250);

        t.click("bar-dp-1", "bar-tray-overflow-toggle");
        t.advance("ov-2", 400);
        t.click("tray-overflow", "tray-overflow-item-dropbox-99", "secondary");
        t.capture("tray-menu", "dropbox-menu", 400);
        t.monitors([dp1], "after-right-click-dropbox");
        commands.push({
          name: "tray.menu-item",
          payload: { id: "dropbox-99", menu_id: 1 },
          atMs: t.after(10),
        });
        t.click("tray-menu", "tray-menu-item-1");
        t.advance("dropbox-close", 260);

        t.click("bar-dp-1", "bar-tray-overflow-toggle");
        t.advance("ov-3", 400);
        commands.push({
          name: "tray.context-menu",
          payload: { id: "steam-42" },
          atMs: t.after(10),
        });
        t.click("tray-overflow", "tray-overflow-item-steam-42", "secondary");
        t.advance("steam-close", 120);
        t.monitors([dp1], "after-menuless-right-click");

        commands.push(
          { name: "tray.prepare-menu", payload: { id: "empty-lazy" }, atMs: t.after(5) },
          { name: "tray.close-menu", payload: { id: "empty-lazy" }, atMs: t.after(10) },
        );
        t.click("bar-dp-1", "tray-item-empty-lazy");
        t.advance("empty-lazy", 120);
        t.monitors([dp1], "after-empty-lazy");

        const powerDesktop = (active: string | null, available = true) =>
          makePowerTopic({
            on_ac: true,
            battery: null,
            profiles: {
              available,
              active_profile: active,
              profiles: available ? ["performance", "balanced", "power-saver"] : [],
            },
          });
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture("panel-quick-settings", "qs-collapsed", 450);
        t.click("panel-quick-settings", "qs-open-profile");
        t.capture("panel-quick-settings", "qs-expanded", 450);

        commands.push({
          name: "power.set-profile",
          payload: { profile: "performance" },
          atMs: t.after(15),
        });
        updates.push({
          topic: "system.power",
          atMs: t.after(30),
          revision: ++powerRev,
          data: powerDesktop("performance"),
        });
        t.click("panel-quick-settings", "qs-profile-option-performance");
        t.capture("panel-quick-settings", "qs-perf", 200);

        commands.push({
          name: "power.set-profile",
          payload: { profile: "balanced" },
          atMs: t.after(15),
        });
        updates.push({
          topic: "system.power",
          atMs: t.after(30),
          revision: ++powerRev,
          data: powerDesktop("balanced"),
        });
        t.click("panel-quick-settings", "qs-tile-profile");
        t.capture("panel-quick-settings", "qs-cycled", 200);

        updates.push({
          topic: "system.power",
          atMs: t.after(15),
          revision: ++powerRev,
          data: powerDesktop(null, false),
        });
        t.capture("panel-quick-settings", "qs-unavailable", 450);

        t.click("panel-quick-settings", "qs-open-sound");
        t.capture("panel-quick-settings", "sound-initial", 450);
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-1", 120);
        t.capture("panel-quick-settings", "sound-unfocused", 450);
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-2", -120);
        t.capture("panel-quick-settings", "sound-back", 450);

        t.click("panel-quick-settings", "qs-audio-sink-slider-1");
        t.advance("focus-s1", 40);
        commands.push({
          name: "audio.set-volume",
          payload: { kind: "sink", index: 1, volume: 0.45 },
          atMs: t.after(15),
        });
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-1", 120);
        t.capture("panel-quick-settings", "sound-focused-1", 350);

        t.key("panel-quick-settings", "Tab");
        t.advance("blur-s1", 40);
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-1", 120);
        t.capture("panel-quick-settings", "sound-blurred", 450);
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-2", -120);
        t.advance("reset-scroll", 450);
        t.key("panel-quick-settings", "Tab");
        t.key("panel-quick-settings", "Tab");
        t.advance("focus-s2", 40);
        commands.push({
          name: "audio.set-volume",
          payload: { kind: "sink", index: 2, volume: 0.45 },
          atMs: t.after(15),
        });
        t.wheel("panel-quick-settings", "qs-audio-sink-slider-2", 120);
        t.capture("panel-quick-settings", "sound-focused-2", 350);
        t.key("panel-quick-settings", "Escape");
        t.advance("qs-dismiss", 260);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-tray-and-interactions",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({
                bar: {
                  style: "floating",
                  dock_enabled: false,
                  tray: {
                    default_action: "show",
                    rules: {
                      "legacy-indicator": "collapse",
                      dropbox: "collapse",
                      steam: "collapse",
                    },
                  },
                },
              }),
              "desktop.tray": { available: true, items: trayItems() },
              "system.power": powerDesktop("balanced"),
              "system.audio": makeAudioTopic(0.5, {
                sinks: [
                  makeAudioSink(1, "sink-1", "Studio Speakers", 0.5),
                  makeAudioSink(2, "sink-2", "Desk Headphones", 0.5),
                  makeAudioSink(3, "sink-3", "HDMI Monitor Audio", 0.6),
                  makeAudioSink(4, "sink-4", "USB DAC", 0.7),
                  makeAudioSink(5, "sink-5", "Bluetooth Receiver", 0.4),
                ],
                sources: [
                  makeAudioSink(10, "source-1", "Desk Mic", 0.8, { channels: 1 }),
                  makeAudioSink(11, "source-2", "Webcam Mic", 0.5, { channels: 1 }),
                ],
                sink_inputs: ["Firefox", "Spotify", "mpv"].map((application, i) => ({
                  index: 20 + i,
                  name: "Playback",
                  application,
                  device_index: 1,
                  channels: 2,
                  volume: 0.75,
                  muted: false,
                  corked: false,
                  volume_writable: true,
                })),
              }),
            },
            topicUpdates: updates,
            commands,
          },
          t.steps,
          {
            requiredCapabilities: [
              "pixels",
              "capture.transparent",
              "surface.multiple",
              "virtual-time",
              "input.wheel",
            ],
          },
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 16, 0);

        const tray = (id: string) => readCapture(out, "tray-menu", id).tree;
        const qs = (id: string) => readCapture(out, "panel-quick-settings", id).tree;
        expect(treeNode(tray("tg-root"), "tray-menu-item-20").text).toContain("Accounts");
        expect(treeNode(tray("tg-sub"), "tray-menu-item-21").text).toContain("Personal (@ada)");
        expect(treeNode(tray("wine-fallback"), "tray-menu-item-30").text).toContain(
          "Restore Wine Window",
        );
        expect(treeNode(tray("overflow-fallback"), "tray-menu-item-40").text).toContain(
          "Overflow Settings",
        );
        for (const step of ["after-overflow-handoff", "after-right-click-dropbox"]) {
          expect(previewSurfaces(out, step)).toContain("tray-menu");
          expect(previewSurfaces(out, step)).not.toContain("tray-overflow");
        }
        expectNodes(tray("dropbox-menu"), ["tray-menu-item-1"]);
        expect(previewSurfaces(out, "after-menuless-right-click")).not.toContain("tray-overflow");
        expect(previewSurfaces(out, "after-empty-lazy")).not.toContain("tray-menu");

        expect(
          hasNode(qs("qs-collapsed"), "qs-battery-row") ||
            hasNode(qs("qs-collapsed"), "qs-profile-menu"),
        ).toBe(false);
        expectNodes(qs("qs-expanded"), ["qs-profile-menu"]);
        for (const n of qs("qs-expanded").nodes)
          if (n.scrollMetrics) expect(n.scrollMetrics.overflowY).toBe(false);
        expect(hasText(qs("qs-perf"), "Performance") && hasText(qs("qs-cycled"), "Balanced")).toBe(
          true,
        );
        expect(hasNode(qs("qs-unavailable"), "qs-profile-menu")).toBe(false);
        expect(hasText(qs("qs-unavailable"), "Unavailable")).toBe(true);

        const soundOffset = (id: string) =>
          treeNode(qs(id), "qs-page-sound").scrollMetrics?.offsetY ?? 0;
        expect(treeNode(qs("sound-initial"), "qs-page-sound").scrollMetrics?.overflowY).toBe(true);
        expect(soundOffset("sound-unfocused")).toBeGreaterThan(80);
        const backOff = soundOffset("sound-back");
        expect(backOff).toBeLessThanOrEqual(2);
        expect(Math.abs(soundOffset("sound-focused-1") - backOff)).toBeLessThanOrEqual(1);
        expect(soundOffset("sound-blurred")).toBeGreaterThan(80);
        expect(soundOffset("sound-focused-2")).toBeLessThanOrEqual(2);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Settings window: Clipboard/Notifications split, display fallback, retired privacy route, Idle sync & DPMS warning",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-settings-e2e-");
      try {
        const [internal, external] = [
          makeMonitor("output-1", "eDP-1", 1440, 900),
          makeMonitor("output-2", "HDMI-A-1", 1440, 900, { x: 1440 }),
        ];
        const [surface, display, position, fullscreen] = [
          "settings-window",
          "settings-notification-popup-display",
          "settings-notification-popup-position",
          "settings-notification-popup-fullscreen",
        ];
        const dpmsRule = makeIdleRule("dpms", "screen_off", 300, { pre_action_fade_seconds: 0 });
        const lockRule = makeIdleRule("lock", "lock", 300, { enabled: false });
        const idleBase = makeIdleTopic({
          caffeine: true,
          caffeine_scope: "sleep",
          caffeine_duration_seconds: null,
          caffeine_expires_at_ms: null,
          sleep_block_status: { status: "held" },
          rules: [lockRule, dpmsRule],
        });

        const initialNotif: NotificationSettings = { persist_history: true, max_entries: 100 };
        const initialClip = { persist_history: true, max_entries: 100 };
        let notifSettings: NotificationSettings = initialNotif;
        let clipSettings = initialClip;
        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        const updates: FixtureTopicUpdate[] = [];
        let [settingsRev, idleRev] = [1, 1];

        const patchNotif = (patch: Partial<NotificationSettings>) => {
          notifSettings = { ...notifSettings, ...patch };
          commands.push(hostCmd("settings.patch", { notifications: patch }, t.after(10)));
          updates.push({
            topic: "settings",
            atMs: t.after(15),
            revision: ++settingsRev,
            data: makeSettings({ clipboard: clipSettings, notifications: notifSettings }),
          });
          t.advance(`patch-notif-${settingsRev}`, 250);
        };

        t.boot([internal, external]);
        t.control(
          ["settings", "clipboard"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"clipboard"}',
        );
        t.capture(surface, "clipboard", 250);
        commands.push(
          hostCmd("settings.patch", { clipboard: { persist_history: false } }, t.after(10)),
        );
        clipSettings = { ...clipSettings, persist_history: false };
        t.click(surface, "settings-privacy-clipboard-persist");
        t.advance("clip-persist", 20);
        commands.push(hostCmd("settings.patch", { clipboard: { max_entries: 50 } }, t.after(10)));
        clipSettings = { ...clipSettings, max_entries: 50 };
        t.click(surface, "settings-privacy-clipboard-max-50");
        t.advance("clip-max", 20);
        commands.push({
          name: "clipboard.clear",
          payload: { include_pinned: false },
          atMs: t.after(10),
        });
        t.click(surface, "settings-privacy-clipboard-clear-unpinned");
        t.advance("clip-unpinned", 20);
        commands.push({
          name: "clipboard.clear",
          payload: { include_pinned: true },
          atMs: t.after(10),
        });
        t.click(surface, "settings-privacy-clipboard-clear-all");
        t.advance("clip-all", 20);
        t.control(
          ["settings", "privacy"],
          '{"error":"Settings tab \\"privacy\\" was replaced. Use \\"settings notifications\\" or \\"settings clipboard\\"."}',
        );

        t.click(surface, "settings-nav-notifications");
        t.capture(surface, "notif-defaults", 300);
        commands.push({ name: "notifications.set-dnd", payload: { dnd: true }, atMs: t.after(10) });
        t.click(surface, "settings-privacy-dnd");
        t.advance("dnd", 20);
        commands.push({ name: "notifications.clear", payload: {}, atMs: t.after(10) });
        t.click(surface, "settings-privacy-notifications-clear");
        t.advance("notif-clear", 20);
        t.click(surface, `${fullscreen}-none`);
        t.click(surface, display);
        t.capture(surface, "display-choices", 300);
        t.click(surface, `${display}-HDMI-A-1`);
        patchNotif({ output: "HDMI-A-1" });
        t.click(surface, `${fullscreen}-critical`);
        patchNotif({ show_over_fullscreen: "critical" });
        t.click(surface, `${position}-bottom-right`);
        patchNotif({ position: "bottom-right" });
        t.capture(surface, "external-critical");

        t.monitors([internal]);
        t.capture(surface, "disconnected", 100);
        t.click(surface, display);
        t.advance("reopen-display", 300);
        t.key(surface, "Tab");
        t.key(surface, "Enter");
        patchNotif({ output: "active" });
        t.click(surface, `${fullscreen}-all`);
        patchNotif({ show_over_fullscreen: "all" });
        t.capture(surface, "active-all");
        t.click(surface, `${fullscreen}-none`);
        patchNotif({ show_over_fullscreen: "none" });
        t.click(surface, `${position}-clock`);
        patchNotif({ position: "clock" });
        t.capture(surface, "clock-restored");

        t.click(surface, "settings-nav-idle");
        t.capture(surface, "dpms-unavailable", 300);
        const dpmsVariants = [
          ["dpms-plugin", { ...idleBase, screen_off_backend: "plugin" }],
          ["dpms-wayland", { ...idleBase, screen_off_backend: "wayland" }],
          ["dpms-legacy", idleBase],
          [
            "dpms-disabled",
            {
              ...idleBase,
              screen_off_backend: "unavailable",
              rules: [lockRule, { ...dpmsRule, enabled: false }],
            },
          ],
        ] as const;
        for (const [id, data] of dpmsVariants) {
          updates.push({ topic: "session.idle", atMs: t.after(10), revision: ++idleRev, data });
          t.capture(surface, id, 50);
        }
        commands.push(
          hostCmd(
            "settings.patch",
            {
              idle: {
                rules: [
                  { ...lockRule, enabled: true },
                  { ...dpmsRule, enabled: false },
                ],
              },
            },
            t.after(10),
          ),
        );
        t.click(surface, "settings-idle-switch-lock");
        t.advance("idle-toggle", 25);
        commands.push(hostCmd("settings.patch", { idle: { rules: null } }, t.after(10)));
        updates.push({
          topic: "session.idle",
          atMs: t.after(15),
          revision: ++idleRev,
          data: makeIdleTopic({
            caffeine_scope: "sleep",
            caffeine_duration_seconds: 7200,
            caffeine_expires_at_ms: null,
            sleep_block_status: { status: "inactive" },
            rules: [
              lockRule,
              makeIdleRule("screen_off", "screen_off", 330, {
                enabled: false,
                locked_timeout_seconds: 30,
              }),
              makeIdleRule("suspend", "suspend", 900, { enabled: false }),
            ],
          }),
        });
        t.click(surface, "settings-idle-restore-defaults");
        t.capture(surface, "idle-restored", 120);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-settings-e2e",
          {
            initialTopics: {
              settings: makeSettings({ clipboard: initialClip, notifications: initialNotif }),
              clipboard: makeClipboardTopic([], { entry_count: 3 }),
              "desktop.notifications": makeNotificationsTopic([], [], {
                persistence: { mode: "memory_only", reason: "Secret Service collection is locked" },
                history_count: 2,
              }),
              "session.idle": { ...idleBase, screen_off_backend: "unavailable" },
            },
            topicUpdates: updates,
            commands,
          },
          t.steps,
        );
        expectCleanPreview(runPreview(fixture, scenario, out), 13, 0);

        const cap = (id: string) => readCapture(out, surface, id);
        const tree = (id: string) => cap(id).tree;
        const clip = tree("clipboard");
        expect(hasText(clip, "Encrypted · Keyring")).toBe(true);
        expect(treeNode(clip, "settings-privacy-clipboard-count").text).toBe("3 / 100 kept");
        expect(hasNode(clip, `${position}-clock`) || hasNode(clip, "settings-privacy-dnd")).toBe(
          false,
        );

        const defaultsCap = cap("notif-defaults");
        const defaults = defaultsCap.tree;
        expect(hasText(defaults, "Memory only · Keyring locked")).toBe(true);
        expect(treeNode(defaults, "settings-privacy-notifications-count").text).toBe(
          "2 / 100 kept",
        );
        expect(treeNode(defaults, display).text).toBe("Active display");
        expect(hasNode(defaults, "settings-privacy-clipboard-persist")).toBe(false);
        expect(treeNode(tree("display-choices"), `${display}-HDMI-A-1`).text).toBe("HDMI-A-1");
        expect(treeNode(defaults, `${position}-bottom-center`).text).toBe("Bottom-center");
        const extCritCap = cap("external-critical");
        const extCrit = extCritCap.tree;
        expect(treeNode(extCrit, display).text).toBe("HDMI-A-1");
        expect(
          diffRegionPixels(
            defaultsCap.image,
            extCritCap.image,
            treeNode(defaults, `${position}-clock`).boundsDevice!,
          ),
        ).toBeGreaterThan(20);
        expect(
          diffRegionPixels(
            defaultsCap.image,
            extCritCap.image,
            treeNode(extCrit, `${position}-bottom-right`).boundsDevice!,
          ),
        ).toBeGreaterThan(20);

        const disc = tree("disconnected");
        expect(treeNode(disc, display).text).toBe("HDMI-A-1 (disconnected)");
        expect(hasText(disc, "Using the active display until it reconnects")).toBe(true);
        expect(treeNode(tree("active-all"), display).text).toBe("Active display");
        const clockRestoredCap = cap("clock-restored");
        expect(
          diffRegionPixels(
            extCritCap.image,
            clockRestoredCap.image,
            treeNode(clockRestoredCap.tree, `${position}-clock`).boundsDevice!,
          ),
        ).toBeGreaterThan(20);

        const warnId = "settings-idle-screen-off-unavailable";
        expect(treeNode(tree("dpms-unavailable"), "settings-keep-awake-status").text).not.toBe(
          "Off",
        );
        expectNodes(tree("dpms-unavailable"), [warnId]);
        for (const [id] of dpmsVariants) expect(hasNode(tree(id), warnId), id).toBe(false);
        expectNodes(tree("idle-restored"), [
          "settings-idle-rule-card-lock",
          "settings-idle-rule-card-screen_off",
          "settings-idle-rule-card-suspend",
          "settings-keep-awake-2h",
        ]);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Synthetic plugin shell: bar widget layout/focus/motion + Errored isolation across widget, panel, settings, layer & service",
    async () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-plugins-e2e-");
      try {
        const appDirectory = stageShellCopy(workspace);
        const [alpha, missing, offline, brokenWidget, healthyWidget] = [
          "acme/meters:alpha",
          "acme/missing:widget",
          "acme/offline:widget",
          "acme/broken:widget",
          "acme/healthy:widget",
        ];
        const beta = { entry: "acme/meters:beta", instance: "default", output: "DP-1" };

        writeFileSync(
          join(appDirectory, "src", "plugins", "synthetic-plugins.tsx"),
          `import { Button, type NativeChild } from "@hewel/zgui";
import { definePlugin, PLUGIN_API_LEVEL } from "@z-shell/plugin-api";
import type { PluginWidgetProps } from "@z-shell/sdk/zgui";
export const AlphaWidget = () => <text>Alpha</text>;
export const BetaWidget = () => <text>Beta</text>;
export const brokenService = definePlugin({
  manifest: { id: "acme/broken", version: "0.1.0", pluginApi: PLUGIN_API_LEVEL, title: "Broken Plugin", entries: [{ name: "service", kind: "service", title: "Broken Service" }], defaults: {} },
  setup() { throw new Error("broken service boom"); },
});
export function BrokenLayer(): NativeChild { throw new Error("broken layer boom"); }
export function BrokenWidget(): NativeChild { throw new Error("broken widget boom"); }
export function HealthyWidget(props: PluginWidgetProps): NativeChild {
  return <row><Button testId="healthy-plugin-btn" onClick={() => props.onOpenPanel("bad-panel")}><text>Healthy 99%</text></Button><Button testId="healthy-widget-settings" onClick={() => props.onOpenSettings?.()}><text>Settings</text></Button></row>;
}
export function BrokenPanel(): NativeChild { throw new Error("broken panel boom"); }
export function HealthySettings(): NativeChild { return <box testId="healthy-settings-card"><text>Healthy Settings Ready</text></box>; }
`,
        );

        const instances = (
          [
            [
              "acme/meters",
              "alpha",
              "widget",
              "meter-alpha",
              { title: "Alpha meter", instanceSlug: "default" },
            ],
            [
              "acme/meters",
              "beta",
              "widget",
              "meter-beta",
              { title: "Beta meter", instanceSlug: "default", outputId: "dp-1" },
            ],
            ["acme/broken", "layer", "layer", "broken-layer", {}],
            ["acme/broken", "widget", "widget", "broken-widget", {}],
            ["acme/broken", "settings", "settings_page", "broken-settings", {}],
            ["acme/healthy", "widget", "widget", "healthy-widget", {}],
            ["acme/healthy", "bad-panel", "panel", "healthy-bad-panel", {}],
            ["acme/healthy", "settings", "settings_page", "healthy-settings", {}],
          ] as const
        ).map(([pluginId, id, kind, instanceId, extra]) => ({
          pluginId,
          id,
          entryId: `${pluginId}:${id}`,
          kind,
          instanceId,
          entry: `${id}.tsx`,
          settings: {},
          pluginSettings: {},
          importKey: `${pluginId}:${id}`,
          ...extra,
        }));

        const header = readFileSync(join(shellDir, "src", "plugins", "composed.ts"), "utf8").split(
          "export const entryImports",
        )[0];
        writeFileSync(
          join(appDirectory, "src", "plugins", "composed.ts"),
          `${header}
import { AlphaWidget, BetaWidget, BrokenLayer, BrokenPanel, BrokenWidget, HealthySettings, HealthyWidget, brokenService } from "./synthetic-plugins.tsx";
export const entryImports = {
  "${alpha}": { default: AlphaWidget }, "${beta.entry}": { default: BetaWidget },
  "acme/broken:service": { default: brokenService }, "acme/broken:layer": { default: BrokenLayer },
  "${brokenWidget}": { default: BrokenWidget }, "acme/broken:settings": { default: null },
  "${healthyWidget}": { default: HealthyWidget }, "acme/healthy:bad-panel": { default: BrokenPanel },
  "acme/healthy:settings": { default: HealthySettings },
};
export const services: readonly ComposedServiceDescriptor[] = [{
  pluginId: "acme/broken", contentDigest: "sha256:${"a".repeat(64)}", approvedBusPermissions: {},
  id: "service", entryId: "acme/broken:service", kind: "service", entry: "src/service.ts",
  settings: {}, pluginSettings: {}, importKey: "acme/broken:service",
}];
export const entryInstances: readonly ComposedEntryInstanceDescriptor[] = ${JSON.stringify(instances)};
export const composedPlugins = { entryImports, services, entryInstances } as const;
export default composedPlugins;
`,
        );

        const staged = await buildShellApplication({ app: "shell", appDirectory });
        const emptyLayout: BarPluginsSettings = { left: [], center: [], right: [], hidden: [] };
        let position: BarPosition = "top";
        let plugins: BarPluginsSettings = {
          ...emptyLayout,
          left: [missing],
          right: [alpha, beta, brokenWidget, healthyWidget],
          hidden: [offline],
        };
        const baseLeft = ["launcher", "workspaces", "active_window"] as const;
        const baseCenter = ["clock"] as const;
        const baseRight = [
          "media",
          "sysmon",
          "tray",
          "ime",
          "keep_awake",
          "privacy",
          "system",
        ] as const;
        const pluginWire = (rule: BarPluginsSettings["right"][number]) =>
          typeof rule === "string"
            ? { plugin: rule, instance: "default" }
            : {
                plugin: rule.entry,
                instance: rule.instance ?? "default",
                ...(rule.output ? { output: rule.output } : {}),
              };
        const extraRight = [
          { plugin: brokenWidget, instance: "broken-widget" },
          { plugin: healthyWidget, instance: "healthy-widget" },
        ] as const;
        const layoutForPlugins = (current: BarPluginsSettings) => ({
          left: [...baseLeft, ...current.left.map(pluginWire)],
          center: [...baseCenter, ...current.center.map(pluginWire)],
          right: [...current.right.map(pluginWire), ...extraRight, ...baseRight],
        });
        let barLayout: ReturnType<typeof layoutForPlugins> | undefined;
        const initialSettings = makeSettings({ bar: { ...DEFAULT_FIXTURE_BAR_SETTINGS, plugins } });
        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        const updates: FixtureTopicUpdate[] = [];

        const publishSettings = () => {
          const data = makeSettings({
            bar: {
              ...DEFAULT_FIXTURE_BAR_SETTINGS,
              position,
              ...(barLayout !== undefined ? { layout: barLayout } : {}),
              plugins,
            },
          });
          updates.push({
            topic: "settings",
            atMs: t.after(10),
            revision: updates.length + 2,
            data,
          });
          return data;
        };
        const patchPlugins = (
          testId: string,
          patch: Partial<BarPluginsSettings>,
          inFlight?: string,
        ) => {
          t.click("settings-window", testId);
          plugins = { ...emptyLayout, ...plugins, ...patch };
          barLayout = layoutForPlugins(plugins);
          const data = publishSettings();
          commands.push(
            hostCmd("settings.patch", { bar: { layout: barLayout, plugins: patch } }, t.after(15), {
              result: { data },
            }),
          );
          if (inFlight) t.capture("settings-window", inFlight, 55);
          t.advance(`settled-${updates.length}`, 350);
        };

        t.monitors([makeMonitor(), makeMonitor("hdmi-1", "HDMI-A-1", 1440, 900, { x: 1440 })]);
        t.advance("daemon-ready", 50);
        t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
        t.capture("settings-window", "loading-summary", 350);
        t.click("settings-window", "settings-bar-plugins-configure");
        t.capture("settings-window", "loading-widgets", 400);
        const settingsAtMs = t.after(10);
        t.capture("bar-dp-1", "initial-order", 100);
        t.capture("settings-window", "horizontal-options");

        const [alphaKey, betaKey] = [`${alpha}/default/`, `${beta.entry}/default/DP-1`];
        patchPlugins(`bar-plugins-reset-${missing}/default/`, { left: [] });
        patchPlugins(`bar-plugins-up-${betaKey}`, {
          right: [beta, alpha, brokenWidget, healthyWidget],
        });
        t.capture("bar-dp-1", "beta-before-alpha");
        patchPlugins(`bar-plugins-down-${betaKey}`, {
          right: [alpha, beta, brokenWidget, healthyWidget],
        });
        t.capture("bar-dp-1", "alpha-before-beta");
        t.capture("settings-window", "alpha-left-start");
        patchPlugins(
          `bar-plugins-set-${alphaKey}-left`,
          { right: [beta, brokenWidget, healthyWidget], left: [alpha] },
          "alpha-left-moving",
        );
        t.capture("settings-window", "alpha-left-settled");
        t.capture("bar-dp-1", "alpha-at-left");
        patchPlugins(`bar-plugins-set-${alphaKey}-center`, { left: [], center: [alpha] });
        t.capture("bar-dp-1", "alpha-at-center");
        patchPlugins(`bar-plugins-set-${betaKey}-hidden`, {
          right: [brokenWidget, healthyWidget],
          hidden: [offline, beta],
        });
        t.capture("bar-dp-1", "beta-hidden");
        t.capture("settings-window", "beta-hidden-settings");
        t.click("settings-window", "settings-bar-plugins-back");
        t.capture("settings-window", "hidden-summary", 400);

        t.click("bar-dp-1", "healthy-plugin-btn");
        t.capture("plugin-panel-healthy-bad-panel", "panel-isolated", 250);

        const [subPluginsAt, cat1At, cat2At] = [t.after(5), t.after(5), t.after(15)];
        t.control(
          ["settings", "plugins"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"plugins"}',
        );
        t.capture("settings-window", "settings-plugins", 250);
        const unsubPluginsAt = t.after(5);
        t.click("settings-window", "settings-nav-plugin-broken-settings");
        t.capture("settings-window", "broken-settings", 200);
        t.click("bar-dp-1", "healthy-widget-settings");
        t.capture("settings-window", "healthy-settings", 200);

        t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
        t.advance("reopen-bar", 250);
        position = "left";
        publishSettings();
        t.advance("left-bar", 350);
        t.click("settings-window", "settings-bar-plugins-configure");
        t.capture("settings-window", "vertical-options", 400);
        patchPlugins("bar-plugins-reset-all", { center: [], right: [], hidden: [] });
        t.capture("settings-window", "settings-defaults");
        t.capture("bar-dp-1", "restored-defaults");

        const basePlugins = makeSamplePluginsTopicSnapshot();
        const pluginsSnapshot = makeSamplePluginsTopicSnapshot({
          plugins: [
            {
              ...(basePlugins.plugins[0] as Record<string, unknown>),
              id: "acme/broken",
              name: "Broken Plugin",
              version: "0.1.0",
            },
          ],
        });
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-plugins-e2e",
          {
            initialTopics: { settings: initialSettings },
            initialTopicAtMs: { settings: settingsAtMs },
            publicTopicSubscriptions: [
              { topic: "plugins", id: 26, atMs: subPluginsAt, data: pluginsSnapshot },
            ],
            publicTopicUnsubscribes: [{ topic: "plugins", id: 29, atMs: unsubPluginsAt }],
            commands: [
              ...commands,
              {
                id: 27,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: cat1At,
                result: { data: { total: 0, offset: 0, limit: 30, items: [] } },
              },
              {
                id: 28,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: cat2At,
                result: { data: { total: 0, offset: 0, limit: 30, items: [] } },
              },
            ],
            topicUpdates: updates,
          },
          t.steps,
        );
        expectCleanPreview(runPreviewBundle(staged.dist, fixture, scenario, out), 21, 0);

        const win = (id: string) => readCapture(out, "settings-window", id);
        expect(hasText(win("loading-summary").tree, "Loading…")).toBe(true);
        expect(
          win("loading-widgets").tree.nodes.some((n) => n.testId?.startsWith("bar-plugins-row-")),
        ).toBe(false);

        const horiz = win("horizontal-options").tree;
        expect(treeNode(horiz, `bar-plugins-reset-${missing}/default/`).name).toContain(
          "Remove saved rule",
        );
        expect(treeNode(horiz, `bar-plugins-row-${missing}/default/`).text).toContain(
          "Not mounted",
        );

        const [before, during, after] = [
          "alpha-left-start",
          "alpha-left-moving",
          "alpha-left-settled",
        ].map(win);
        expect(treeNode(after!.tree, `bar-plugins-row-${alphaKey}`).token).toBe(
          treeNode(before!.tree, `bar-plugins-row-${alphaKey}`).token,
        );
        expect(treeNode(after!.tree, `bar-plugins-set-${alphaKey}-left`).state?.focused).toBe(true);
        expect(treeNode(after!.tree, `bar-plugins-down-${alphaKey}`).state?.enabled).toBe(false);
        const [center, right] = [
          treeNode(after!.tree, `bar-plugins-set-${alphaKey}-center`).boundsDevice!,
          treeNode(after!.tree, `bar-plugins-set-${alphaKey}-right`).boundsDevice!,
        ];
        const track = { ...center, x: center.x + 4, width: right.x + right.width - center.x - 4 };
        expect(diffRegionPixels(before!.image, during!.image, track)).toBeGreaterThan(20);
        expect(diffRegionPixels(during!.image, after!.image, track)).toBeGreaterThan(20);

        expect(
          treeNode(win("beta-hidden-settings").tree, `bar-plugins-set-${betaKey}-hidden`).state
            ?.focused,
        ).toBe(true);
        expect(hasText(win("hidden-summary").tree, "3 visible · 2 hidden")).toBe(true);

        const vert = win("vertical-options").tree;
        for (const [zone, hLab, vLab] of [
          ["left", "Left", "Top"],
          ["center", "Center", "Center · #1"],
          ["right", "Right · #1", "Bottom"],
          ["hidden", "Hidden", "Hidden"],
        ]) {
          expect([
            treeNode(horiz, `bar-plugins-set-${alphaKey}-${zone}`).text,
            treeNode(vert, `bar-plugins-set-${alphaKey}-${zone}`).text,
          ]).toEqual([hLab, vLab]);
        }
        expect(
          treeNode(win("settings-defaults").tree, "bar-plugins-reset-all").state?.enabled,
        ).toBe(false);

        const barTree = (id: string) => readCapture(out, "bar-dp-1", id).tree;
        const bnd = (id: string, tid: string) => treeNode(barTree(id), tid).boundsLogical!;
        const [aId, bId] = ["bar-plugin-slot-meter-alpha", "bar-plugin-slot-meter-beta"];
        expectNodes(barTree("initial-order"), ["plugin-error-broken-widget"]);
        expect(treeNode(barTree("initial-order"), "healthy-plugin-btn").text).toContain(
          "Healthy 99%",
        );
        expect(bnd("initial-order", aId).x).toBeLessThan(bnd("initial-order", bId).x);
        expect(bnd("beta-before-alpha", bId).x).toBeLessThan(bnd("beta-before-alpha", aId).x);
        expect(bnd("alpha-before-beta", aId).x).toBeLessThan(bnd("alpha-before-beta", bId).x);
        expect(bnd("alpha-at-left", aId).x).toBeLessThan(bnd("alpha-at-left", "bar-clock").x);
        const clk = bnd("alpha-at-center", "bar-clock");
        expect(bnd("alpha-at-center", aId).x - (clk.x + clk.width)).toBeLessThan(20);
        expect(hasNode(barTree("beta-hidden"), bId)).toBe(false);
        expect(bnd("restored-defaults", bId).y).toBeGreaterThan(bnd("restored-defaults", aId).y);

        const badPanel = readCapture(out, "plugin-panel-healthy-bad-panel", "panel-isolated").tree;
        expectNodes(badPanel, ["plugin-error-healthy-bad-panel"]);
        expect(badPanel.nodes.some((n) => n.text?.includes("broken panel boom"))).toBe(true);

        const pluginsPane = win("settings-plugins").tree;
        expectNodes(pluginsPane, ["plugins-runtime-errors"]);
        for (const err of [
          "acme/broken:service",
          "acme/broken:layer",
          "acme/broken:widget",
          "acme/healthy:bad-panel",
        ]) {
          expect(
            pluginsPane.nodes.some((n) => n.text?.includes(err)),
            err,
          ).toBe(true);
        }
        expectNodes(win("broken-settings").tree, ["plugin-error-broken-settings"]);
        expect(treeNode(win("healthy-settings").tree, "healthy-settings-card").text).toContain(
          "Healthy Settings Ready",
        );
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "Gesture-bound xdg_activation_v1 tokens and reactive SessionLock Caps Lock indicator without layout shift",
    async () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-activation-caps-",
      );
      try {
        const stagedDir = stageShellCopy(workspace);
        writeFileSync(
          join(stagedDir, "src", "test-activation-shim.ts"),
          `const host = globalThis as unknown as { __zguiShell?: { requestActivationToken: (o?: { readonly appId?: string }) => Promise<string | null>; openLock: (n: string, o: string, a: (r: unknown, b: Record<string, unknown>) => () => void) => number } };
let installed = false, tokenSeq = 0, capsLockActive = true, nextSubId = 1;
const capsSubscribers = new Map<number, (next: boolean) => void>();
export function installTestActivationShim(): void {
  if (installed || !host.__zguiShell) return;
  installed = true;
  const shell = host.__zguiShell;
  shell.requestActivationToken = (o) => Promise.resolve(\`tok-\${++tokenSeq}:\${o?.appId ?? "<none>"}\`);
  const origOpenLock = shell.openLock.bind(shell);
  shell.openLock = (name, output, attach) => origOpenLock(name, output, (root, bridge) => {
    bridge.getCapsLock = () => capsLockActive;
    bridge.subscribeCapsLock = (cb: (next: boolean) => void) => { const id = nextSubId++; capsSubscribers.set(id, cb); return () => { capsSubscribers.delete(id); }; };
    const toggleCapsLock = () => {
      capsLockActive = !capsLockActive;
      for (const fn of [...capsSubscribers.values()]) fn(capsLockActive);
    };
    if (typeof bridge.setEventInvoker === "function") {
      const origSetInvoker = (bridge.setEventInvoker as (invoker: (cb: (ev: unknown) => unknown, ev: unknown) => unknown) => void).bind(bridge);
      bridge.setEventInvoker = (invoker: (cb: (ev: unknown) => unknown, ev: unknown) => unknown) =>
        origSetInvoker((cb, ev) => {
          if (typeof ev === "object" && ev !== null && (ev as { readonly key?: string }).key === "PageDown") {
            toggleCapsLock();
            return;
          }
          return invoker(cb, ev);
        });
    } else {
      const origSet = (bridge.setProperty as (n: unknown, p: string, v: unknown, prev?: unknown) => void).bind(bridge);
      const ids = new WeakMap<object, unknown>();
      bridge.setProperty = (node: unknown, prop: string, value: unknown, prev?: unknown) => {
        if (typeof node === "object" && node !== null && prop === "testId") ids.set(node, value);
        if (typeof node === "object" && node !== null && prop === "onKeyDown" && typeof value === "function" && ids.get(node) === "lock-root-dp-1") {
          const orig = value as (ev: { readonly key?: string }) => void;
          origSet(node, prop, (ev: { readonly key?: string }) => {
            if (ev.key === "PageDown") { toggleCapsLock(); return; }
            orig(ev);
          }, prev);
          return;
        }
        origSet(node, prop, value, prev);
      };
    }
    return attach(root, bridge);
  });
}
`,
        );
        const baseMain = readFileSync(join(shellDir, "src", "main.tsx"), "utf8");
        writeFileSync(
          join(stagedDir, "src", "main.tsx"),
          `import { installTestActivationShim } from "./test-activation-shim.ts";\n` +
            baseMain.replace(
              "export function mount(): () => void {\n",
              "export function mount(): () => void {\n  installTestActivationShim();\n",
            ),
        );
        const staged = await buildShellApplication({ app: "shell", appDirectory: stagedDir });

        const dp1 = makeMonitor();
        const t = createVirtualTimeline();
        const commands: FixtureCommandExpectation[] = [];
        t.boot([dp1]);

        commands.push({
          name: "apps.launch",
          payload: {
            id: "org.gnome.TextEditor.desktop",
            activation_token: "tok-1:org.gnome.TextEditor",
          },
          atMs: t.after(5),
        });
        t.click("dock-dp-1", "dock-app-org.gnome.TextEditor.desktop");
        t.advance("dock-launch", 20);

        commands.push({
          name: "launcher.query",
          payload: { query: "", query_id: 1, limit: 48 },
          atMs: t.after(5),
          result: {
            data: {
              query_id: 1,
              items: [
                {
                  provider_id: "desktop",
                  item_id: "Alacritty.desktop",
                  title: "Alacritty",
                  actions: [],
                  score: 100,
                },
              ],
            },
          },
        });
        t.click("bar-dp-1", "bar-launcher");
        t.advance("launcher-open", 250);
        commands.push({
          name: "launcher.activate",
          payload: {
            query_id: 1,
            provider_id: "desktop",
            item_id: "Alacritty.desktop",
            activation_token: "tok-2:Alacritty",
          },
          atMs: t.after(5),
        });
        t.key("launcher-overlay", "Enter");
        t.advance("launcher-dismiss", 250);
        t.monitors([dp1], "after-launcher-dismiss");

        commands.push(
          {
            name: "notifications.invoke-action",
            payload: { id: 1, action_key: "reply", activation_token: "tok-3:org.signal.Signal" },
            atMs: t.after(5),
          },
          { name: "notifications.set-paused", payload: { paused: true }, atMs: t.after(8) },
        );
        t.click("notification-toasts", "toast-action-1-reply");
        t.advance("notif-action", 20);

        commands.push({
          name: "tray.activate",
          payload: { id: "discord", activation_token: "tok-4:<none>" },
          atMs: t.after(5),
        });
        t.click("bar-dp-1", "tray-item-discord");
        t.advance("tray-act", 20);

        commands.push({ name: "tray.prepare-menu", payload: { id: "telegram" }, atMs: t.after(5) });
        t.click("bar-dp-1", "tray-item-telegram");
        t.advance("tg-open", 250);
        commands.push(
          {
            name: "tray.menu-item",
            payload: { id: "telegram", menu_id: 101, activation_token: "tok-5:<none>" },
            atMs: t.after(5),
          },
          { name: "tray.close-menu", payload: { id: "telegram" }, atMs: t.after(8) },
        );
        t.click("tray-menu", "tray-menu-item-101");
        t.advance("tg-close", 250);

        const engageAt = t.after(5);
        commands.push({
          name: "notifications.set-paused",
          payload: { paused: false },
          atMs: t.after(8),
        });
        const lockedAt = t.after(10);
        t.advance("engage-lock", 30);
        t.click("lock-dp-1", "lock-wake");
        t.advance("auth-visible", 400);
        t.assert("lock-dp-1", "lock-caps-lock", { property: "text", equals: "Caps Lock is on" });
        t.capture("lock-dp-1", "caps-on");
        t.key("lock-dp-1", "PageDown");
        t.capture("lock-dp-1", "caps-off", 10);
        t.key("lock-dp-1", "PageDown");
        t.text("lock-dp-1", "WRONG");
        t.advance("wrong-commit", 2);
        const wrongAt = t.after(5);
        t.click("lock-dp-1", "lock-submit");
        t.capture("lock-dp-1", "caps-and-error", 200);
        t.click("lock-dp-1", "lock-password");
        t.text("lock-dp-1", "correct");
        t.advance("right-commit", 2);
        const [rightAt, unlockingAt, consumeAt, unlockedAt] = [
          t.after(5),
          t.after(10),
          t.after(15),
          t.after(25),
        ];
        t.click("lock-dp-1", "lock-submit");
        t.advance("unlock", 30);

        const cycle = makeLockCycle(
          21,
          { engageAt, lockedAt, wrongAt, rightAt, unlockingAt, consumeAt, unlockedAt },
          "WRONG",
        );
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-activation-capslock",
          {
            sessionLock: { outcome: "locked" },
            initialTopics: {
              "desktop.apps": {
                available: true,
                count: 2,
                pinned_apps: ["org.gnome.TextEditor.desktop"],
                apps: [
                  { id: "org.gnome.TextEditor.desktop", title: "Text Editor" },
                  { id: "Alacritty.desktop", title: "Alacritty" },
                ],
              },
              "desktop.notifications": makeNotificationsTopic([
                makeNotification(1, {
                  app_name: "Signal Messenger",
                  desktop_entry: "org.signal.Signal.desktop",
                  app_key: "desktop:org.signal.signal",
                  actions: [{ key: "reply", label: "Reply" }],
                }),
              ]),
              "desktop.tray": {
                available: true,
                items: [
                  makeTrayItem("discord", { app_id: "com.discordapp.Discord", has_menu: false }),
                  makeTrayItem("telegram", {
                    app_id: "org.telegram.desktop",
                    item_is_menu: true,
                    has_menu: true,
                    menu: makeTrayMenu(1, [makeTrayMenuNode(101, "Show Telegram")]),
                  }),
                ],
              },
            },
            topicUpdates: cycle.updates,
            commands: [...commands, ...cycle.commands],
          },
          t.steps,
          {
            requiredCapabilities: [
              "session-lock",
              "pixels",
              "capture.transparent",
              "surface.multiple",
              "virtual-time",
            ],
            mutateFixture: (f) =>
              failHostCommand(f, 4, "permission_denied", "Authentication failed"),
          },
        );
        expectCleanPreview(runPreviewBundle(staged.dist, fixture, scenario, out), 3, 1);
        expect(previewSurfaces(out, "after-launcher-dismiss")).not.toContain("launcher-overlay");

        const [capsOn, capsOff, capsErr] = ["caps-on", "caps-off", "caps-and-error"].map(
          (id) => readCapture(out, "lock-dp-1", id).tree,
        );
        expect(treeNode(capsOn!, "lock-caps-lock").boundsDevice!.height).toBe(28);
        expect(hasNode(capsOff!, "lock-caps-lock")).toBe(false);
        expect(treeNode(capsOn!, "lock-password-capsule").boundsDevice).toEqual(
          treeNode(capsOff!, "lock-password-capsule").boundsDevice,
        );
        const capsB = treeNode(capsErr!, "lock-caps-lock").boundsDevice!;
        expect(capsB.y + capsB.height).toBeLessThanOrEqual(
          treeNode(capsErr!, "lock-error").boundsDevice!.y,
        );
      } finally {
        cleanup();
      }
    },
  );
});
