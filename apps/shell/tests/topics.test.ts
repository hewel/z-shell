import { describe, expect, test } from "bun:test";

import { activeMotionTickerCount } from "@z-shell/sdk/zgui";
import {
  THROUGHPUT_SCALE_FLOOR_BPS,
  buildSparklinePaths,
  buildSplitDualArcPaths,
  classifyHistoryTransition,
  createChartScrollController,
  niceThroughputCeiling,
  resolveThroughputScale,
} from "../src/charts.ts";
import {
  DEFAULT_BAR_SETTINGS,
  DOCKED_TOP_BAR_HEIGHT,
  DOCKED_VERTICAL_BAR_WIDTH,
  TOP_BAR_HEIGHT,
  VERTICAL_BAR_WIDTH,
  buildDockItems,
  buildMonthCalendarGrid,
  buildPluginBarWidgetRows,
  clampOverlayPosition,
  computeMemoryBreakdown,
  describePluginHostCapabilities,
  estimateMediaPositionUs,
  filterWorkspacesForMonitor,
  findActiveWindowForMonitor,
  formatBarClock,
  formatKeepAwakeRemaining,
  formatSurfaceName,
  formatNotificationRelativeTime,
  groupNotificationPopups,
  groupNotificationsByApp,
  isImeTrayItem,
  isMediaPlayerAudible,
  notificationGroupKey,
  partitionPluginBarWidgets,
  partitionTrayItems,
  patchPluginBarWidgetLayout,
  resolveActiveMonitor,
  resolveBarLayout,
  resolveBarPopupAnchor,
  resolveClipboardSelection,
  resolveDesktopApp,
  resolveMediaProgressFraction,
  resolveMonitorLogicalSize,
  resolveNotificationMediaLayout,
  resolvePinnedOutput,
  resolveWorkspaceLabel,
  selectActiveMediaPlayer,
  selectHeadlineTempCelsius,
  selectMonitorSensors,
  selectNetworkDisplay,
  selectPrimaryGpu,
  selectTelemetryHistoryWindow,
  splitNotificationActions,
  supportsOsSleepBlock,
  supportsTimedKeepAwake,
  trayRuleKey,
  type BarPosition,
  type BarSettings,
  type DesktopAppSummary,
  type DesktopMediaSnapshot,
  type EdgeOverrides,
  type MediaPlayer,
  type NotificationItem,
  type SystemAudioSnapshot,
  type SystemTelemetrySnapshot,
  type TelemetryHistoryWindow,
  type TelemetryNetwork,
  type TrayItem,
  type WaylandOutput,
  type WaylandOutputsSnapshot,
  type WaylandWindow,
  type WaylandWindowsSnapshot,
  type WaylandWorkspace,
  type WaylandWorkspacesSnapshot,
} from "../src/topics.ts";
import {
  makeAudioTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeNotification,
  makeOutput as rawOutput,
  makeTrayItem,
  makeWindow as rawWindow,
} from "./fixture-builder.ts";

const makeBar = (
  position: BarPosition,
  gaps = 14,
  edges: Partial<EdgeOverrides> = {},
  style: BarSettings["style"] = "floating",
): BarSettings => ({
  ...DEFAULT_BAR_SETTINGS,
  style,
  position,
  gaps,
  edge_overrides: { top: null, right: null, bottom: null, left: null, ...edges },
});
const mkOutput = (id: number, name: string, extra: Partial<WaylandOutput> = {}) =>
  rawOutput(id, name, 1920, 1080, extra) as unknown as WaylandOutput;
const mkOutputs = (...outputs: readonly WaylandOutput[]): WaylandOutputsSnapshot => ({
  capability: "controllable",
  outputs,
});
const mkWs = (
  workspace_id: number,
  group_id: number | null,
  coordinates: readonly number[],
  hidden = false,
): WaylandWorkspace => ({
  workspace_id,
  group_id,
  name: `Workspace ${workspace_id}`,
  id_str: String(workspace_id),
  coordinates,
  active: false,
  urgent: false,
  hidden,
  capabilities: ["activate"],
});
const mkWorkspaces = (
  workspaces: readonly WaylandWorkspace[],
  groups: WaylandWorkspacesSnapshot["groups"] = [],
): WaylandWorkspacesSnapshot => ({ capability: "controllable", groups, workspaces });
const mkWin = (
  id: number,
  activated: boolean,
  output_instance_ids: readonly number[],
  extra: Partial<WaylandWindow> = {},
) =>
  rawWindow(id, `app-${id}`, `Window ${id}`, {
    activated,
    output_instance_ids,
    ...extra,
  }) as unknown as WaylandWindow;
const mkWins = (...windows: readonly WaylandWindow[]): WaylandWindowsSnapshot => ({
  capability: "controllable",
  windows,
});
const mkPlayer = (
  id: string,
  playback_status: MediaPlayer["playback_status"],
  extra: Partial<MediaPlayer> = {},
) =>
  makeMediaPlayer(id, {
    identity: id,
    playback_status,
    position_us: null,
    metadata: { track_id: null, title: id, album: null, artists: [], length_us: null },
    ...extra,
  }) as unknown as MediaPlayer;

describe("bar layout, anchors, and surface naming", () => {
  test("resolveBarLayout preserves strut invariants, docked zero-bleed, inputRegion island matching, overrides, and min extent", () => {
    const topFloat = resolveBarLayout(makeBar("top", 10), { width: 1280, height: 720 });
    expect(topFloat.isVertical).toBe(false);
    expect(topFloat.exclusiveZone).toBe(TOP_BAR_HEIGHT + 10);
    expect(topFloat.inputRegion).toHaveLength(1);
    expect(topFloat.inputRegion![0]).toMatchObject({ width: 1260, height: TOP_BAR_HEIGHT });
    expect(topFloat.width).toBe(1280);
    expect(topFloat.height).toBeGreaterThan(TOP_BAR_HEIGHT);

    for (const edge of ["left", "right"] as const) {
      const v = resolveBarLayout(makeBar(edge, 12), { width: 1920, height: 1080 });
      expect(v.isVertical).toBe(true);
      expect(v.anchor).toContain(edge);
      expect(v.exclusiveZone).toBe(VERTICAL_BAR_WIDTH + 12);
      expect(v.inputRegion![0]).toMatchObject({
        width: VERTICAL_BAR_WIDTH,
        x: v.shadowBleed.left,
        y: v.shadowBleed.top,
      });
    }

    const zero = { top: 0, right: 0, bottom: 0, left: 0 };
    const dockedTop = resolveBarLayout(makeBar("top", 14, {}, "docked"), {
      width: 1440,
      height: 900,
    });
    expect(dockedTop).toMatchObject({
      shadowBleed: zero,
      margin: zero,
      exclusiveZone: DOCKED_TOP_BAR_HEIGHT,
    });
    expect(dockedTop.inputRegion).toBeUndefined();

    const dockedLeft = resolveBarLayout(makeBar("left", 14, {}, "docked"), {
      width: 1440,
      height: 900,
    });
    expect(dockedLeft).toMatchObject({
      shadowBleed: zero,
      exclusiveZone: DOCKED_VERTICAL_BAR_WIDTH,
    });

    const over = resolveBarLayout(makeBar("top", 14, { top: 3, bottom: 9 }), {
      width: 1280,
      height: 720,
    });
    expect(over.exclusiveZone).toBe(TOP_BAR_HEIGHT + 3);
    expect(over.inputRegion![0]).toMatchObject({ x: 14, y: 3, width: 1252 });

    const tiny = resolveBarLayout(undefined, { width: 200, height: 200 });
    expect(tiny.width).toBeGreaterThanOrEqual(240);
    expect(tiny.exclusiveZone).toBe(tiny.height);
  });

  test("resolveBarPopupAnchor aligns to visual island bounds and clampOverlayPosition flips/clamps within margins", () => {
    const top = resolveBarLayout(makeBar("top", 14), { width: 1280, height: 720 });
    expect(resolveBarPopupAnchor(top, { align: "end" })).toEqual({
      x: top.inputRegion![0]!.x + top.inputRegion![0]!.width - 1,
      y: top.shadowBleed.top,
      width: 1,
      height: TOP_BAR_HEIGHT,
    });
    expect(
      resolveBarPopupAnchor(
        { isVertical: true, width: VERTICAL_BAR_WIDTH, height: 900 },
        { align: "end", targetRect: { x: 8, y: 780, width: 36, height: 26 } },
      ),
    ).toEqual({ x: 0, y: 780, width: VERTICAL_BAR_WIDTH, height: 26 });

    const mon = { width: 1200, height: 800 };
    const spot = (x: number, y: number, h: number) => ({
      x,
      y,
      w: 10,
      h,
      relative: true,
      scale: 1,
    });
    expect(clampOverlayPosition(null, 300, 200, mon)).toEqual({ x: 450, y: 592 });
    expect(clampOverlayPosition(spot(140, 220, 24), 300, 150, mon)).toEqual({ x: 140, y: 250 });
    expect(clampOverlayPosition(spot(140, 650, 30), 300, 150, mon)).toEqual({ x: 140, y: 494 });
    expect(clampOverlayPosition(spot(-50, 200, 20), 300, 150, mon)).toEqual({ x: 8, y: 226 });
    expect(clampOverlayPosition(spot(1100, 60, 20), 300, 720, mon)).toEqual({ x: 892, y: 8 });

    expect(formatSurfaceName("bar", "HDMI-A-2")).toBe("bar-hdmi-a-2");
    expect(formatSurfaceName("plugin-panel", "AI Quota/Panel")).toBe("plugin-panel-ai-quota-panel");
    expect(formatSurfaceName("bar", "   ")).toBe("bar-default");
    const longName = formatSurfaceName("bar", "DP-".repeat(60));
    expect(longName.length).toBeLessThanOrEqual(128);
    expect(longName).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
  });
});

describe("workspaces and active window", () => {
  const outputs = mkOutputs(mkOutput(11, "DP-1"), mkOutput(22, "HDMI-A-1"));

  test("filterWorkspacesForMonitor scopes by output group, sorts coordinates lexicographically, and falls back when unmatched", () => {
    const dpOnly = mkWs(1, 1, [0]);
    const shared = mkWs(2, 3, [1]);
    const scoped = mkWorkspaces(
      [mkWs(3, 2, [0]), shared, mkWs(4, 1, [2], true), mkWs(5, null, [0]), dpOnly],
      [
        { group_id: 1, output_instance_ids: [11] },
        { group_id: 2, output_instance_ids: [22] },
        { group_id: 3, output_instance_ids: [11, 22] },
      ],
    );
    expect(filterWorkspacesForMonitor(scoped, outputs, "DP-1")).toEqual([dpOnly, shared]);
    expect(filterWorkspacesForMonitor(undefined, outputs, "DP-1")).toEqual([]);

    const unsorted = mkWorkspaces([
      mkWs(9, null, [1]),
      mkWs(8, null, [0, 2, 1]),
      mkWs(7, null, [0, 10]),
      mkWs(6, null, [0, 2]),
      mkWs(5, null, [0, 2]),
      mkWs(4, null, [0]),
    ]);
    expect(
      filterWorkspacesForMonitor(unsorted, outputs, "unknown").map((w) => w.workspace_id),
    ).toEqual([4, 5, 6, 8, 7, 9]);
  });

  test("resolveWorkspaceLabel handles named workspaces and 0-based Niri unnamed coordinates", () => {
    const named: WaylandWorkspace = { ...mkWs(2, 1, [2]), name: "main", id_str: "2" };
    expect([resolveWorkspaceLabel(named, true), resolveWorkspaceLabel(named, false)]).toEqual([
      "2",
      "main",
    ]);

    const unnamed = [1, 2, 3].map((n, idx) => ({
      ...mkWs(12 + n, 20, [0, idx]),
      name: String(n),
      id_str: null,
    }));
    expect(unnamed.map((w, i) => resolveWorkspaceLabel(w, true, i))).toEqual(["1", "2", "3"]);
    expect(unnamed.map((w, i) => resolveWorkspaceLabel(w, false, i))).toEqual(["", "", ""]);
    expect(resolveWorkspaceLabel({ ...unnamed[1]!, name: "work" }, false, 1)).toBe("work");
  });

  test("findActiveWindowForMonitor only shows an activated window on its own outputs", () => {
    const elsewhere = mkWin(1, true, [22]);
    const onMonitor = mkWin(2, true, [11]);
    const inactive = mkWin(3, false, [11]);
    expect(
      findActiveWindowForMonitor(mkWins(elsewhere, inactive, onMonitor), outputs, "DP-1"),
    ).toBe(onMonitor);
    expect(findActiveWindowForMonitor(mkWins(elsewhere, inactive), outputs, "DP-1")).toBeNull();
    expect(findActiveWindowForMonitor(mkWins(inactive), outputs, "DP-1")).toBeNull();
    expect(findActiveWindowForMonitor(mkWins(onMonitor), undefined, "DP-1")).toBeNull();
    expect(findActiveWindowForMonitor(mkWins(onMonitor), outputs, "DP-2")).toBeNull();
    expect(findActiveWindowForMonitor(mkWins(mkWin(4, true, [])), outputs, "DP-1")).toBeNull();
  });
});

describe("media selection, audibility, and progress", () => {
  test("selects explicit > playing > first player, gates audibility on mute/zero volume, and estimates clamped progress", () => {
    const paused = mkPlayer("paused", "paused");
    const playing = mkPlayer("playing", "playing");
    const stopped = mkPlayer("stopped", "stopped");
    const media = (ps: readonly MediaPlayer[], sel: string | null = null) =>
      makeMediaTopic(
        ps as unknown as readonly Record<string, unknown>[],
        sel,
      ) as unknown as DesktopMediaSnapshot;
    expect(selectActiveMediaPlayer(media([playing, paused], "paused"))).toBe(paused);
    expect(selectActiveMediaPlayer(media([paused, playing], "missing"))).toBe(playing);
    expect(selectActiveMediaPlayer(media([stopped]))).toBe(stopped);
    expect(selectActiveMediaPlayer(media([]))).toBeNull();

    const audio = (
      sink: Partial<SystemAudioSnapshot["sinks"][number]> = {},
      snap: Partial<SystemAudioSnapshot> = {},
    ) =>
      makeAudioTopic(0.65, {
        default_sink: "speakers",
        default_source: null,
        sinks: [
          {
            index: 1,
            name: "speakers",
            description: "Speakers",
            channels: 2,
            volume: 0.65,
            muted: false,
            ...sink,
          },
        ],
        sources: [],
        ...snap,
      }) as unknown as SystemAudioSnapshot;
    expect(isMediaPlayerAudible(playing, audio())).toBe(true);
    expect(isMediaPlayerAudible(paused, audio())).toBe(false);
    expect(isMediaPlayerAudible(playing, audio({ muted: true }))).toBe(false);
    expect(isMediaPlayerAudible(playing, audio({ volume: 0 }))).toBe(false);
    expect(isMediaPlayerAudible(playing, undefined)).toBe(true);
    expect(
      isMediaPlayerAudible(playing, audio({ muted: true }, { availability: "unavailable" })),
    ).toBe(true);
    expect(isMediaPlayerAudible(playing, audio({}, { default_sink: null }))).toBe(true);

    const timed = mkPlayer("spotify", "playing", {
      position_us: 10_000_000,
      position_updated_at_ms: 1_000_000,
      rate: 1.5,
      metadata: { track_id: "/t/1", title: "T", album: null, artists: [], length_us: 30_000_000 },
    });
    expect(estimateMediaPositionUs(timed, 1_004_000)).toBe(16_000_000);
    expect(estimateMediaPositionUs(timed, 1_050_000)).toBe(30_000_000);
    expect(estimateMediaPositionUs(timed, 999_000)).toBe(10_000_000);
    expect(estimateMediaPositionUs({ ...timed, playback_status: "paused" }, 1_060_000)).toBe(
      10_000_000,
    );
    expect(estimateMediaPositionUs({ ...playing, position_us: 45_000_000 }, 1_060_000)).toBe(
      45_000_000,
    );

    expect(resolveMediaProgressFraction(55_000_000, null)).toBeNull();
    expect(resolveMediaProgressFraction(55_000_000, 0)).toBeNull();
    expect(resolveMediaProgressFraction(45_000_000, 180_000_000)).toBe(0.25);
    expect(resolveMediaProgressFraction(200_000_000, 180_000_000)).toBe(1);
    expect(resolveMediaProgressFraction(null, 180_000_000)).toBe(0);
  });
});

describe("dock and desktop app matching", () => {
  test("resolves apps by exact/case-insensitive ID or StartupWMClass and groups pinned vs running-only windows", () => {
    const catalog: readonly DesktopAppSummary[] = [
      {
        id: "Alacritty.desktop",
        title: "Alacritty",
        startup_wm_class: "Alacritty",
        icon: {
          kind: "runtime_path",
          path: "/media/alacritty.svg",
          mime: "image/svg+xml",
          revision: 1,
        },
      },
      {
        id: "app.zen_browser.zen.desktop",
        title: "Zen Browser",
        startup_wm_class: "zen",
        icon: { kind: "runtime_path", path: "/media/zen.png", mime: "image/png", revision: 2 },
      },
      { id: "org.mozilla.firefox.desktop", title: "Firefox", startup_wm_class: "firefox" },
    ];
    expect(resolveDesktopApp(catalog, "alacritty")?.id).toBe("Alacritty.desktop");
    expect(resolveDesktopApp(catalog, "zen")?.id).toBe("app.zen_browser.zen.desktop");
    expect(resolveDesktopApp(catalog, "unknown-app")).toBeUndefined();

    const dock = buildDockItems(
      ["app.zen_browser.zen.desktop", "firefox"],
      [
        mkWin(5, false, [11], { app_id: "Gamma.desktop", title: "Gamma" }),
        mkWin(2, false, [11], { app_id: "Firefox" }),
        mkWin(1, true, [11], { app_id: "zen", title: "Home — Zen Browser" }),
        mkWin(4, false, [11], { app_id: "Alacritty", title: "Shell" }),
        mkWin(3, true, [11], { app_id: "firefox.desktop" }),
      ],
      catalog,
    );
    expect(
      dock.pinned.map((i) => [i.appId, i.desktopId, i.title, i.focused, i.windows.length]),
    ).toEqual([
      ["app.zen_browser.zen.desktop", undefined, "Zen Browser", true, 1],
      ["firefox", "org.mozilla.firefox.desktop", "Firefox", true, 2],
    ]);
    expect(dock.pinned[0]?.icon?.kind).toBe("runtime_path");
    expect(dock.runningOnly.map((i) => [i.appId, i.title, i.icon?.kind])).toEqual([
      ["Gamma.desktop", "Gamma", undefined],
      ["Alacritty", "Alacritty", "runtime_path"],
    ]);
  });
});

describe("monitor sizing, active monitor, and output pinning", () => {
  test("prefers xdg_output logical size over host monitor fallback and resolves active output priority", () => {
    const outputs = mkOutputs(
      mkOutput(11, "DP-1"),
      mkOutput(22, "DP-2", {
        width: 2194,
        height: 1234,
        mode_width: 3840,
        mode_height: 2160,
        scale: 2,
      }),
      mkOutput(33, "HDMI-A-2"),
    );
    const monitors = [
      {
        id: "DP-1",
        name: "DP-1",
        x: 0,
        y: 0,
        width: 3840,
        height: 2160,
        logicalWidth: 2194,
        logicalHeight: 1234,
        scale: 2,
        refreshRateMilliHz: 60000,
      },
      {
        id: "DP-2",
        name: "DP-2",
        x: 0,
        y: 1235,
        width: 3840,
        height: 2160,
        scale: 2,
        refreshRateMilliHz: 60000,
      },
      {
        id: "HDMI-A-2",
        name: "HDMI-A-2",
        x: 2195,
        y: 1235,
        width: 1440,
        height: 900,
        scale: 1,
        refreshRateMilliHz: 60000,
      },
    ] as const;

    expect(resolveMonitorLogicalSize(monitors[1], outputs)).toEqual({ width: 2194, height: 1234 });
    expect(resolveMonitorLogicalSize(monitors[0], undefined)).toEqual({
      width: 2194,
      height: 1234,
    });
    expect(resolveMonitorLogicalSize(monitors[2], undefined)).toEqual({ width: 1440, height: 900 });

    const focusedDp2 = mkWins(mkWin(1, false, [11]), mkWin(2, true, [22]));
    expect(
      resolveActiveMonitor(monitors, {
        preferredMonitorId: "HDMI-A-2",
        windows: focusedDp2,
        outputs,
        lastMonitorId: "DP-1",
      })?.id,
    ).toBe("HDMI-A-2");
    expect(
      resolveActiveMonitor(monitors, { windows: focusedDp2, outputs, lastMonitorId: "DP-1" })?.id,
    ).toBe("DP-2");
    expect(
      resolveActiveMonitor(monitors, {
        windows: mkWins(mkWin(1, false, [11])),
        outputs,
        lastMonitorId: "HDMI-A-2",
      })?.id,
    ).toBe("HDMI-A-2");
    expect(resolveActiveMonitor(monitors)?.id).toBe("DP-1");
  });

  test("resolvePinnedOutput holds output across focus changes, re-pins on disconnect or new session, and clears on end", () => {
    const [dp, hdmi] = [{ id: "dp-1" }, { id: "hdmi-1" }];
    const both = [dp, hdmi];
    const pending = resolvePinnedOutput(undefined, true, [], () => dp.id);
    expect(pending.outputId).toBeNull();
    const pinned = resolvePinnedOutput(pending, true, both, () => dp.id);
    expect(pinned.outputId).toBe("dp-1");
    expect(resolvePinnedOutput(pinned, true, both, () => hdmi.id).outputId).toBe("dp-1");
    const moved = resolvePinnedOutput(pinned, true, [hdmi], () => hdmi.id);
    expect(moved.outputId).toBe("hdmi-1");
    expect(resolvePinnedOutput(moved, true, both, () => dp.id).outputId).toBe("hdmi-1");
    const cleared = resolvePinnedOutput(moved, null, both, () => dp.id);
    expect(cleared).toEqual({ sessionKey: null, outputId: null });
    expect(resolvePinnedOutput(cleared, 41, both, () => dp.id).outputId).toBe("dp-1");
    expect(
      resolvePinnedOutput({ sessionKey: 41, outputId: "dp-1" }, 42, both, () => hdmi.id).outputId,
    ).toBe("hdmi-1");
  });
});

describe("calendar, notifications, clipboard, and tray partitioning", () => {
  test("calendar grid builds 42 Monday-first cells including leap February and clock handles 12h midnight/noon", () => {
    const sep = buildMonthCalendarGrid(2024, 8, { year: 2024, month: 9, day: 15 });
    expect(sep).toHaveLength(42);
    expect(sep.slice(0, 7).map((c) => c.day)).toEqual([26, 27, 28, 29, 30, 31, 1]);
    expect(sep.filter((c) => c.inMonth)).toHaveLength(30);

    const leap = buildMonthCalendarGrid(2024, 1, { year: 2024, month: 2, day: 29 });
    expect(leap.filter((c) => c.inMonth)).toHaveLength(29);
    expect(leap.filter((c) => c.isToday)).toEqual([
      { year: 2024, month: 2, day: 29, inMonth: true, isToday: true },
    ]);

    expect(
      formatBarClock(new Date(2024, 0, 7, 0, 8, 6).getTime(), {
        clock24h: false,
        clockSeconds: false,
      }).horizontal,
    ).toContain("12:08 AM");
    expect(
      formatBarClock(new Date(2024, 0, 7, 12, 8, 6).getTime(), {
        clock24h: false,
        clockSeconds: false,
      }).horizontal,
    ).toContain("12:08 PM");
  });

  test("notification age handles legacy history, clock skew and local date boundaries", () => {
    const created = new Date(2023, 10, 17, 12).getTime();
    for (const missing of [undefined, 0, -1])
      expect(formatNotificationRelativeTime(missing, created)).toBeNull();
    const age = (ms: number) => formatNotificationRelativeTime(created, created + ms);
    expect(
      [
        -1, 59_999, 60_000, 3_599_999, 3_600_000, 86_399_999, 86_400_000, 604_799_999, 604_800_000,
      ].map(age),
    ).toEqual([
      "Just now",
      "Just now",
      "1m ago",
      "59m ago",
      "1h ago",
      "23h ago",
      "1d ago",
      "6d ago",
      "Nov 17",
    ]);
  });

  test("history keeps every app in newest-first order and merges nonadjacent entries", () => {
    const items = ["Chat", "Mail", "", "Tasks", "Chat", ""].map((app_name, id) => ({
      ...makeNotification(id),
      app_name,
    }));
    const grouped = groupNotificationsByApp(items);
    expect(grouped.groups.map((group) => group.items.map((item) => item.id))).toEqual([
      [0, 4],
      [1],
      [2],
      [3],
      [5],
    ]);
    expect(groupNotificationsByApp(items, 1).overflowCount).toBe(4);
  });

  test("notifications split actions, route Form A/B media layouts, and cap grouped streams at 3 distinct app keys", () => {
    expect(
      splitNotificationActions([
        { key: "default", label: "" },
        { key: "open", label: "Open" },
        { key: "blank", label: "   " },
      ]),
    ).toEqual({
      defaultAction: { key: "default", label: "" },
      buttonActions: [{ key: "open", label: "Open" }],
    });

    const appIcon = {
      kind: "runtime_path",
      path: "/media/app.png",
      mime: "image/png",
      revision: 1,
    } as const;
    const avatar = {
      kind: "blob_handle",
      token: "av",
      mime: "image/png",
      byte_len: 512,
      dimensions: { width: 128, height: 128 },
    } as const;
    const wideShot = {
      kind: "runtime_path",
      path: "/media/shot.png",
      mime: "image/png",
      revision: 2,
      dimensions: { width: 1920, height: 1080 },
    } as const;
    const tallStrip = {
      kind: "blob_handle",
      token: "tall",
      mime: "image/png",
      revision: 3,
      dimensions: { width: 82, height: 643 },
    } as const;

    expect(resolveNotificationMediaLayout({ icon: appIcon, attachment: avatar })).toMatchObject({
      leadingKind: "avatar",
      appBadge: appIcon,
      previewBanner: null,
    });
    expect(resolveNotificationMediaLayout({ icon: appIcon, attachment: wideShot })).toMatchObject({
      leadingKind: "app-icon",
      previewBanner: wideShot,
      previewFit: "cover",
    });
    expect(resolveNotificationMediaLayout({ icon: tallStrip, attachment: null })).toMatchObject({
      leadingMedia: null,
      previewBanner: tallStrip,
      previewFit: "contain",
    });
    expect(resolveNotificationMediaLayout({ icon: null, attachment: null })).toMatchObject({
      leadingMedia: null,
      previewBanner: null,
      fallbackKind: "bell",
    });

    const mkN = (id: number, app_name: string, app_key?: string) =>
      makeNotification(id, {
        revision: id,
        app_name,
        ...(app_key ? { app_key } : {}),
      }) as unknown as NotificationItem;
    expect(notificationGroupKey(mkN(9, "   "))).toBe("unnamed:9");
    const grouped = groupNotificationPopups(
      [
        mkN(1, "Slack", "desktop:slack-work"),
        mkN(2, "Slack", "desktop:slack-personal"),
        mkN(3, "Discord", "desktop:discord"),
        mkN(4, "Mail", "desktop:thunderbird"),
        mkN(5, "Slack", "desktop:slack-work"),
      ],
      3,
    );
    expect(grouped.groups.map((g) => g.appKey)).toEqual([
      "desktop:slack-work",
      "desktop:slack-personal",
      "desktop:discord",
    ]);
    expect(grouped.groups[0]!.items.map((i) => i.id)).toEqual([1, 5]);
    expect(grouped.overflowCount).toBe(1);
  });

  test("clipboard selection tracks stable entry IDs and tray helpers filter IME and apply rules", () => {
    const initial = [{ id: 10 }, { id: 20 }, { id: 30 }];
    expect(resolveClipboardSelection(initial, null, 0)).toEqual({ index: 0, entry: { id: 10 } });
    expect(resolveClipboardSelection([{ id: 99 }, ...initial], 20, 1)).toEqual({
      index: 2,
      entry: { id: 20 },
    });
    expect(resolveClipboardSelection([{ id: 10 }, { id: 30 }], 20, 1)).toEqual({
      index: 1,
      entry: { id: 30 },
    });
    expect(resolveClipboardSelection([{ id: 10 }, { id: 20 }], 30, 2)).toEqual({
      index: 1,
      entry: { id: 20 },
    });
    expect(resolveClipboardSelection([], 10, 0)).toEqual({ index: -1, entry: null });

    const mkT = (id: string, o: Partial<TrayItem> = {}) =>
      makeTrayItem(id, { app_id: null, title: null, icon_name: null, ...o }) as unknown as TrayItem;
    expect(isImeTrayItem(mkT(":1.1/SNI", { app_id: "Fcitx", icon_name: "input-keyboard" }))).toBe(
      true,
    );
    expect(isImeTrayItem(mkT(":1.2/SNI", { category: "SystemServices", title: "输入法" }))).toBe(
      true,
    );
    expect(isImeTrayItem(mkT(":1.3/SNI", { app_id: "discord", title: "Discord" }))).toBe(false);

    const nm = mkT(":1.42/nm", { app_id: "nm-applet", title: "Network" });
    const iconOnly = mkT(":1.50/SNI", { icon_name: "dropboxstatus-idle" });
    const transient = mkT(":1.99/SNI", { app_id: "  ", icon_name: "" });
    const hidden = mkT(":1.77/Menu", { app_id: "steam" });
    expect([trayRuleKey(nm), trayRuleKey(iconOnly), trayRuleKey(transient)]).toEqual([
      "nm-applet",
      "dropboxstatus-idle",
      null,
    ]);

    const items = [nm, iconOnly, transient, hidden];
    expect(partitionTrayItems(items, undefined)).toEqual({
      visible: items,
      collapsed: [],
      hidden: [],
    });
    const part = partitionTrayItems(items, {
      default_action: "collapse",
      rules: { "nm-applet": "show", steam: "hide" },
    });
    expect(part.visible.map((i) => i.id)).toEqual([nm.id]);
    expect(part.collapsed.map((i) => i.id)).toEqual([iconOnly.id, transient.id]);
    expect(part.hidden.map((i) => i.id)).toEqual([hidden.id]);
  });

  test("tray limits fold only eligible icons and preserve the order of explicit and automatic overflow", () => {
    const first = makeTrayItem("network");
    const hidden = makeTrayItem("steam");
    const saved = makeTrayItem("dropbox");
    const second = makeTrayItem("mail");
    const defaultCollapsed = makeTrayItem("discord");
    const items = [first, hidden, saved, second, defaultCollapsed];
    const tray = {
      default_action: "collapse",
      rules: { network: "show", steam: "hide", dropbox: "collapse", mail: "show" },
    } as const;

    expect(partitionTrayItems(items, tray, 0)).toEqual({
      visible: [],
      collapsed: [first, saved, second, defaultCollapsed],
      hidden: [hidden],
    });
    expect(partitionTrayItems(items, tray, 1)).toEqual({
      visible: [first],
      collapsed: [saved, second, defaultCollapsed],
      hidden: [hidden],
    });
    expect(partitionTrayItems(items, tray)).toEqual({
      visible: [first, second],
      collapsed: [saved, defaultCollapsed],
      hidden: [hidden],
    });
  });

  test("tray limits also fold icons when no visibility rules are configured", () => {
    const first = makeTrayItem("network");
    const second = makeTrayItem("mail");

    expect(partitionTrayItems([first, second], undefined, 1)).toEqual({
      visible: [first],
      collapsed: [second],
      hidden: [],
    });
  });
});

describe("system telemetry, chart hysteresis, and scroll lifecycle", () => {
  const extractPathXs = (d: string): number[] => {
    const xs: number[] = [];
    const tokens = d.match(/[MLC]|-?\d+(?:\.\d+)?/g) ?? [];
    for (let i = 0; i < tokens.length;) {
      const cmd = tokens[i]!;
      if (cmd === "M" || cmd === "L") {
        xs.push(Number(tokens[i + 1]));
        i += 3;
      } else if (cmd === "C") {
        xs.push(Number(tokens[i + 1]), Number(tokens[i + 3]), Number(tokens[i + 5]));
        i += 7;
      } else i += 1;
    }
    return xs;
  };

  test("memory breakdown clamps cache headroom and legacy snapshots degrade without fabricated telemetry", () => {
    const GiB = 1024 ** 3;
    const clamped = computeMemoryBreakdown({
      total_bytes: 16 * GiB,
      available_bytes: 2 * GiB,
      used_bytes: 14 * GiB,
      cached_bytes: 6 * GiB,
      buffers_bytes: 1 * GiB,
      reclaimable_bytes: 1 * GiB,
    })!;
    expect(clamped.visualCacheBytes).toBe(2 * GiB);
    expect(clamped.usedPercent + clamped.cachePercent).toBeCloseTo(100, 6);

    const legacy: SystemTelemetrySnapshot = {
      cpu_usage_percent: 22,
      memory: { total_bytes: 32 * GiB, available_bytes: 20 * GiB, used_bytes: 12 * GiB },
      temperatures: [{ zone: 0, kind: "x86_pkg_temp", temperature_millicelsius: 46_000 }],
    };
    expect(selectTelemetryHistoryWindow(legacy, "60s")).toBeNull();
    expect(selectPrimaryGpu(legacy.gpus)).toBeNull();
    expect(selectHeadlineTempCelsius(legacy)).toBe(46);
    expect(computeMemoryBreakdown(legacy.memory)?.cacheBytes).toBeNull();
    expect(
      selectHeadlineTempCelsius({
        ...legacy,
        sensors: [
          { label: "CPU", category: "cpu", source: "k10temp", temperature_millicelsius: 52_000 },
        ],
      }),
    ).toBe(52);
  });

  test("the monitor keeps other sensors at the same temperature and GPU readings missing from DRM", () => {
    const snapshot: SystemTelemetrySnapshot = {
      cpu_usage_percent: null,
      memory: null,
      temperatures: [],
      sensors: [
        { label: "CPU", category: "cpu", source: "k10temp", temperature_millicelsius: 42_000 },
        { label: "GPU", category: "gpu", source: "amdgpu", temperature_millicelsius: 42_000 },
      ],
    };
    const primary = { id: "card0", driver: "amdgpu", temperature_millicelsius: 42_000 };
    const secondary = { id: "card1", driver: "i915", temperature_millicelsius: 42_000 };
    const sensors = selectMonitorSensors({ ...snapshot, gpus: [primary, secondary] });
    expect(sensors.map((sensor) => sensor.label)).toEqual(["CPU"]);
    expect(selectMonitorSensors({ ...snapshot, gpus: [secondary, primary] })).toEqual(
      snapshot.sensors,
    );
    expect(selectMonitorSensors({ ...snapshot, gpus: [{ id: "card0" }] })).toEqual(
      snapshot.sensors,
    );
  });

  test("sparklines break on null gaps, keep slot -1 overhang inside viewBox, and build dual arcs", () => {
    const gapped = buildSparklinePaths([10, 25, null, null, 60, 80, 75], {
      width: 340,
      height: 72,
      maxValue: 100,
    });
    expect(gapped.segmentCount).toBe(2);
    expect(gapped.strokePath.match(/\bM\s/g)?.length).toBe(2);
    expect(gapped.areaPath.match(/\bZ\b/g)?.length).toBe(2);
    expect(
      buildSparklinePaths([null, null], { width: 340, height: 72, maxValue: 100 }).hasData,
    ).toBe(false);

    const full60 = Array.from({ length: 60 }, (_, i) => 20 + ((i * 17) % 70));
    for (const cfg of [
      { width: 340, height: 72, paddingX: 8, smooth: true },
      { width: 250, height: 64, paddingX: 6, smooth: false },
    ]) {
      const res = buildSparklinePaths(full60, {
        ...cfg,
        paddingTop: 10,
        paddingBottom: 8,
        maxValue: 100,
        slotCount: 60,
        leadingValue: 65,
      });
      const xs = extractPathXs(res.strokePath);
      expect(xs[0]).toBeCloseTo(cfg.paddingX - res.slotPitch, 1);
      expect(xs.at(-1)).toBeCloseTo(cfg.width - cfg.paddingX, 1);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...xs)).toBeLessThanOrEqual(cfg.width);
      expect(
        extractPathXs(
          buildSparklinePaths(full60, { ...cfg, maxValue: 100, slotCount: 60, leadingValue: null })
            .strokePath,
        )[0],
      ).toBeCloseTo(cfg.paddingX, 1);
    }

    const partial = buildSparklinePaths([20, 40, 60], {
      width: 340,
      height: 72,
      paddingX: 8,
      maxValue: 100,
      slotCount: 60,
      smooth: false,
    });
    expect(extractPathXs(partial.strokePath)[0]).toBeCloseTo(8 + 57 * partial.slotPitch, 1);
    expect(
      extractPathXs(
        buildSparklinePaths(full60, {
          width: 36,
          height: 16,
          paddingX: 1.5,
          maxValue: 100,
          smooth: false,
          slotCount: 30,
        }).strokePath,
      ),
    ).toHaveLength(30);

    const arcs = buildSplitDualArcPaths(24, 36);
    expect(arcs.leftFill).toContain("C ");
    expect(arcs.rightFill).toContain("C ");
    expect(buildSplitDualArcPaths(null, 0)).toMatchObject({ leftFill: "", rightFill: "" });
  });

  test("throughput scale hysteresis, history transition classification, and mixed-version NIC aggregation", () => {
    const [KiB, MiB] = [1024, 1024 ** 2];
    expect(niceThroughputCeiling(0)).toBe(THROUGHPUT_SCALE_FLOOR_BPS);
    expect(niceThroughputCeiling(4.2 * MiB)).toBe(5 * MiB);
    expect(resolveThroughputScale(10.1 * MiB, 10 * MiB)).toBe(20 * MiB);
    expect(resolveThroughputScale(4.5 * MiB, 10 * MiB)).toBe(10 * MiB);
    expect(resolveThroughputScale(4.0 * MiB, 10 * MiB)).toBe(5 * MiB);
    expect(resolveThroughputScale(450 * KiB, 100 * MiB)).toBe(1 * MiB);
    expect(resolveThroughputScale(0, 100 * MiB)).toBe(10 * KiB);

    const snapA = {
      latestBucketId: 100,
      resetKey: "60s",
      seriesLength: 60,
      firstValue: 22,
      secondaryFirstValue: 11,
    };
    const snapB = {
      latestBucketId: 101,
      resetKey: "60s",
      seriesLength: 60,
      firstValue: 25,
      secondaryFirstValue: 13,
    };
    expect(classifyHistoryTransition({ previous: null, next: snapA, slotCount: 60 })).toEqual({
      kind: "snap",
    });
    expect(
      classifyHistoryTransition({
        previous: snapA,
        next: snapB,
        slotCount: 60,
        revision: 2,
        previousRevision: 1,
      }),
    ).toEqual({ kind: "advance", exitingValue: 22, secondaryExitingValue: 11 });
    expect(
      classifyHistoryTransition({
        previous: snapB,
        next: snapB,
        slotCount: 60,
        revision: 3,
        previousRevision: 2,
      }),
    ).toEqual({ kind: "in_place" });
    for (const c of [
      { previous: snapA, next: { ...snapB, latestBucketId: 103 } },
      {
        previous: { ...snapA, latestBucketId: undefined },
        next: { ...snapB, latestBucketId: undefined },
      },
      { previous: snapA, next: snapB, sourceBaseline: true },
      { previous: snapA, next: { ...snapB, resetKey: "5m" } },
      { previous: snapA, next: snapB, revision: 1, previousRevision: 5 },
    ]) {
      expect(classifyHistoryTransition({ ...c, slotCount: 60 })).toEqual({ kind: "snap" });
    }

    const legacyHistory: TelemetryHistoryWindow = {
      bucket_seconds: 1,
      net_rx_bytes_per_sec: [3e6, 3.1e6],
      net_tx_bytes_per_sec: [5e5, 5.2e5],
    };
    const oldNet: TelemetryNetwork = {
      active_interface: "enp4s0",
      rx_bytes_per_sec: 3.1e6,
      tx_bytes_per_sec: 5.2e5,
      session_rx_bytes: 1.2e9,
      session_tx_bytes: 1.8e8,
      interfaces: [
        {
          name: "enp4s0",
          up: true,
          rx_bytes_per_sec: 3.1e6,
          tx_bytes_per_sec: 5.2e5,
          session_rx_bytes: 1.2e9,
          session_tx_bytes: 1.8e8,
        },
        {
          name: "wlan0",
          up: true,
          rx_bytes_per_sec: 2e6,
          tx_bytes_per_sec: 3e5,
          session_rx_bytes: 8e8,
          session_tx_bytes: 1e8,
        },
      ],
    };
    expect(selectNetworkDisplay(oldNet, legacyHistory)).toMatchObject({
      isAggregate: false,
      label: "enp4s0",
      rxBytesPerSec: 3.1e6,
    });

    const newHistory: TelemetryHistoryWindow = {
      ...legacyHistory,
      latest_bucket_id: 120,
      aggregate_net_rx_bytes_per_sec: [5e6, 5.1e6],
      aggregate_net_tx_bytes_per_sec: [8e5, 8.2e5],
    };
    const aggNet = (
      active_interfaces: readonly string[],
      rx_bytes_per_sec: number,
    ): TelemetryNetwork => ({
      ...oldNet,
      aggregate: {
        active_interface_count: active_interfaces.length,
        active_interfaces,
        rx_bytes_per_sec,
        tx_bytes_per_sec: 8.2e5,
        session_rx_bytes: 2e9,
        session_tx_bytes: 2.8e8,
      },
    });
    expect(selectNetworkDisplay(aggNet(["enp4s0", "wlan0"], 5.1e6), newHistory)).toMatchObject({
      isAggregate: true,
      label: "2 active",
      rxHistory: [5e6, 5.1e6],
    });
    expect(selectNetworkDisplay(aggNet(["enp4s0"], 3.1e6), newHistory)?.label).toBe("enp4s0");
    expect(selectNetworkDisplay(aggNet([], 0), newHistory)).toMatchObject({
      label: null,
      rxBytesPerSec: 0,
    });
  });

  test("chart scroll controller leaves zero active tickers after settle, dispose, and reduced motion", () => {
    let clockMs = 1000;
    let nextRafId = 1;
    const pending = new Map<number, (ts: number) => void>();
    const g = globalThis as unknown as {
      requestAnimationFrame?: (cb: (ts: number) => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    const [origRaf, origCaf] = [g.requestAnimationFrame, g.cancelAnimationFrame];
    g.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      pending.set(id, cb);
      return id;
    };
    g.cancelAnimationFrame = (id) => {
      pending.delete(id);
    };
    const tick = (ms: number) => {
      clockMs += ms;
      const batch = [...pending.entries()];
      pending.clear();
      for (const [, cb] of batch) cb(clockMs);
    };

    try {
      const s = (offset: number) => Array.from({ length: 60 }, (_, i) => i + offset);
      const mkCtrl = () =>
        createChartScrollController({ slotCount: 60, nowMs: () => clockMs, onChange: () => {} });
      const ctrl = mkCtrl();
      const push = (
        c: ReturnType<typeof mkCtrl>,
        offset: number,
        latestBucketId: number,
        revision: number,
        reducedMotion = false,
      ) =>
        c.update({
          primary: s(offset),
          latestBucketId,
          bucketSeconds: 1,
          resetKey: "60s",
          revision,
          reducedMotion,
        });

      push(ctrl, 1, 100, 1);
      expect(activeMotionTickerCount()).toBe(0);
      push(ctrl, 2, 101, 2);
      expect(activeMotionTickerCount()).toBe(1);
      expect(ctrl.state()).toMatchObject({ shiftSlots: 1, exitingPrimary: 1 });
      tick(400);
      expect(ctrl.state().shiftSlots).toBeCloseTo(0.6, 4);
      push(ctrl, 2, 101, 3);
      expect(ctrl.state().shiftSlots).toBeCloseTo(0.6, 4);
      tick(650);
      expect(ctrl.state()).toMatchObject({ shiftSlots: 0, exitingPrimary: undefined });
      expect(activeMotionTickerCount()).toBe(0);
      push(ctrl, 3, 102, 4);
      expect(activeMotionTickerCount()).toBe(1);
      ctrl.dispose();
      expect(activeMotionTickerCount()).toBe(0);

      const reduced = mkCtrl();
      push(reduced, 1, 100, 1, true);
      push(reduced, 2, 101, 2, true);
      expect(reduced.state().shiftSlots).toBe(0);
      expect(activeMotionTickerCount()).toBe(0);
      reduced.dispose();
    } finally {
      g.requestAnimationFrame = origRaf;
      g.cancelAnimationFrame = origCaf;
    }
  });
});

describe("keep awake mixed-version capabilities", () => {
  test("detects timed Keep awake and OS sleep-block support across daemon versions and formats countdown", () => {
    const legacy = {
      caffeine: false,
      media_playing: false,
      active_inhibitors: [],
      warning: null,
      rules: [],
      service_status: { status: "running" as const },
    };
    const timed = {
      ...legacy,
      caffeine: true,
      caffeine_scope: "sleep" as const,
      caffeine_duration_seconds: 3600,
      caffeine_expires_at_ms: 1_000_000,
    };
    expect([
      supportsTimedKeepAwake(legacy),
      supportsOsSleepBlock(legacy),
      supportsTimedKeepAwake(timed),
      supportsOsSleepBlock(timed),
    ]).toEqual([false, false, true, false]);
    expect(supportsOsSleepBlock({ ...timed, sleep_block_status: { status: "held" } })).toBe(true);
    expect([
      formatKeepAwakeRemaining(null, 1_000),
      formatKeepAwakeRemaining(1_000 + 90 * 60_000, 1_000),
      formatKeepAwakeRemaining(1_000 + 45_000, 1_000),
      formatKeepAwakeRemaining(500, 1_000),
    ]).toEqual(["Always on", "1h 30m left", "45s left", "0m left"]);
  });
});

describe("plugin bar widget layout and security disclosures", () => {
  test("partitions widgets into zones, matches scoped connectors/IDs, and preserves live order on edits", () => {
    const monitor = { id: "dp-1", name: "DP-1" };
    const registrations = [
      {
        id: "weather",
        entryId: "acme/weather:widget",
        instanceSlug: "default",
        title: "Weather",
        outputId: "dp-1",
      },
      {
        id: "weather",
        entryId: "acme/weather:widget",
        instanceSlug: "default",
        title: "Weather",
        outputId: "hdmi-1",
      },
      {
        id: "weather-dp-1",
        entryId: "acme/weather:widget",
        instanceSlug: "default",
        outputId: "dp-1",
        scopedOutputId: "DP-1",
      },
      { id: "cpu", entryId: "acme/meters:cpu", instanceSlug: "default", outputId: "dp-1" },
    ];
    expect(
      partitionPluginBarWidgets(registrations, undefined, monitor).right.map((s) => s.id),
    ).toEqual(["weather", "weather-dp-1", "cpu"]);

    const scoped = { entry: "acme/weather:widget", instance: "default", output: "DP-1" };
    const config = { left: ["acme/missing:widget"], center: [scoped], right: [], hidden: [] };
    const rows = buildPluginBarWidgetRows(registrations, config, [monitor]);
    expect(rows.left[0]).toMatchObject({
      entry: "acme/missing:widget",
      mounted: false,
      saved: true,
    });
    expect(rows.center[0]).toMatchObject({ output: "DP-1", mounted: true, saved: true });
    expect(
      partitionPluginBarWidgets(registrations, config, { id: "hdmi-1", name: "HDMI-A-1" }).center,
    ).toEqual([]);

    const reordered = patchPluginBarWidgetLayout(rows, rows.right[1]!, { kind: "reorder", by: -1 });
    expect(reordered).toEqual({ right: ["acme/meters:cpu", "acme/weather:widget"] });
    expect(
      partitionPluginBarWidgets(registrations, { ...config, ...reordered }, monitor).right.map(
        (s) => s.id,
      ),
    ).toEqual(["cpu", "weather"]);

    const hide = patchPluginBarWidgetLayout(rows, rows.center[0]!, {
      kind: "move",
      zone: "hidden",
    });
    expect(hide).toEqual({ center: [], hidden: [scoped] });
    expect(
      partitionPluginBarWidgets(registrations, { ...config, ...hide }, monitor).center,
    ).toEqual([]);
    expect(patchPluginBarWidgetLayout(rows, rows.left[0]!, { kind: "reset" })).toEqual({
      left: [],
    });
  });

  test("deduplicates slugless monitor clones, minimizes reorder prefixes, and discloses clipboard readOutsideGesture", () => {
    const entry = "acme/weather:widget";
    const slugless = ["dp-1", "hdmi-1"].flatMap((outputId) => [
      { id: "w1", entryId: entry, outputId },
      { id: "w2", entryId: entry, outputId },
    ]);
    const empty = { left: [], center: [], right: [], hidden: [] };
    const slugRows = buildPluginBarWidgetRows(slugless, empty);
    expect(slugRows.right.map((r) => r.instance)).toEqual(["w1", "w2"]);
    const movePatch = patchPluginBarWidgetLayout(slugRows, slugRows.right[1]!, {
      kind: "move",
      zone: "center",
    });
    expect(movePatch).toEqual({ center: [{ entry, instance: "w2" }] });
    for (const id of ["dp-1", "hdmi-1"]) {
      const bar = partitionPluginBarWidgets(slugless, { ...empty, ...movePatch }, { id });
      expect([bar.center.map((s) => s.id), bar.right.map((s) => s.id)]).toEqual([["w2"], ["w1"]]);
    }

    const slots = (["a", "b", "c", "d", "e"] as const).map((k) => ({
      id: k,
      entryId: `acme/m:${k}`,
      instanceSlug: "default",
      outputId: "dp-1",
    }));
    const explicit = { entry: "acme/m:a", instance: "default" };
    const cfg = { left: [], center: [], right: [explicit, "acme/m:b"], hidden: [] };
    const cross = patchPluginBarWidgetLayout(
      buildPluginBarWidgetRows(slots, cfg),
      buildPluginBarWidgetRows(slots, cfg).right[1]!,
      { kind: "reorder", by: 1 },
    );
    expect(cross).toEqual({ right: [explicit, "acme/m:c", "acme/m:b"] });
    expect(
      partitionPluginBarWidgets(slots, { ...cfg, ...cross }, { id: "dp-1" }).right.map((s) => s.id),
    ).toEqual(["a", "c", "b", "d", "e"]);

    const baseCaps = {
      commands: [],
      imagePrefixes: [],
      unixSockets: [],
      namedSockets: [],
      shellSurfaces: false,
      controlChannel: false,
    };
    expect(
      describePluginHostCapabilities({ ...baseCaps, clipboard: { readOutsideGesture: false } }),
    ).toEqual([]);
    expect(
      describePluginHostCapabilities({ ...baseCaps, clipboard: { readOutsideGesture: true } }),
    ).toHaveLength(1);
  });
});
