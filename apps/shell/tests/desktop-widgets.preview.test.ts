import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { buildShellApplication } from "@z-shell/composer";
import {
  DEFAULT_DESKTOP_WIDGETS,
  applyDesktopWidgetEdit,
  type DesktopWidgetMaterial,
  type DesktopWidgetsSettings,
  type WidgetPlacement,
} from "../src/desktop-widget-layout.ts";
import { isoWeek, utcOffset } from "../src/surfaces/desktop-widgets/clock.ts";
import {
  resolveWidgetDropTarget,
  resolveWidgetGrid,
} from "../src/surfaces/desktop-widgets/geometry.ts";
import {
  SHELL_TOPIC_ORDER,
  makeIdleTopic,
  makeLockTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeOutput,
  makeSettings,
  writePreviewScenario,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
import {
  blurRegionCoversPoint,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  hasNode,
  hasText,
  pixel,
  previewAvailable,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

const quotaTopic = "plugin.z-shell.ai-usage.quotas";
const firstPublicId = SHELL_TOPIC_ORDER.length + 2;
const surface = "widgets-dp-1";
const editSurface = "widgets-edit-dp-1";
const epoch = 1_700_000_000_000;
const enabled = { ...DEFAULT_DESKTOP_WIDGETS, enabled: true };
const snapshot = (
  desktopWidgets: DesktopWidgetsSettings,
  bar: Record<string, unknown> = {},
  backdropBlur = false,
) =>
  makeSettings({
    desktop_widgets: desktopWidgets,
    bar: { dock_enabled: false, ...bar },
    theme: { backdrop_blur: backdropBlur },
  });
let dist: string;
let cleanBuild: (() => void) | undefined;

beforeAll(async () => {
  if (!previewAvailable) return;
  const { workspace, cleanup } = createPreviewWorkspace("desktop-widgets-build-");
  cleanBuild = cleanup;
  const staged = join(workspace, "shell");
  mkdirSync(staged);
  for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
    cpSync(join(shellDir, entry), join(staged, entry), { recursive: true });
  }
  symlinkSync(join(repoRoot, "node_modules"), join(staged, "node_modules"), "dir");
  const config = join(staged, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...JSON.parse(readFileSync(config, "utf8")),
      include: ["src/main.tsx", "src/*.d.ts"],
    }),
  );
  // Use the shell's motion policy even in this isolated layer preview.
  writeFileSync(
    join(staged, "src/main.tsx"),
    `
import { Button, LayerSurface, renderShell } from "@hewel/zgui";
import { M3Motion } from "@z-shell/sdk/primitives";
import { createShellStore, ShellProvider } from "./store.ts";
import { DesktopWidgetsLayer } from "./surfaces/DesktopWidgetsLayer.tsx";
import { useShellTheme } from "./theme.ts";
function Preview() {
  const store = createShellStore();
  useShellTheme(store.theme.data, store.backdropBlurEnabled);
  return <ShellProvider value={store}>
    <M3Motion role="defaultSpatial"><DesktopWidgetsLayer /></M3Motion>
    <LayerSurface name="widget-preview-controls" output="dp-1" layer="overlay" width={120} height={40} anchor={["bottom", "right"]} exclusiveZone={-1}>
      <Button testId="open-editor" onClick={() => store.openLayoutEditor({ kind: "widgets", monitorId: "dp-1" })}><text>Edit widgets</text></Button>
    </LayerSurface>
  </ShellProvider>;
}
export const hostApiVersion = 1;
export function mount() { return renderShell(() => <Preview />); }
`,
  );
  dist = (await buildShellApplication({ app: "shell", appDirectory: staged })).dist;
}, 30_000);

afterAll(() => cleanBuild?.());

test("ISO week follows the local date across the year boundary", () => {
  expect(isoWeek(new Date(2021, 0, 1))).toBe(53);
  expect(isoWeek(new Date(2021, 0, 4))).toBe(1);
  expect(isoWeek(new Date(2024, 11, 30))).toBe(1);
  expect(utcOffset(new Date(2024, 11, 30))).toMatch(/^UTC[+−]\d{2}:\d{2}$/);
});

test("widget drag targeting snaps across clusters, swaps compatible cards atomically, and blocks invalid overlaps", () => {
  const grid = resolveWidgetGrid(
    enabled.items,
    { width: 1440, height: 900 },
    { position: "top", exclusiveZone: 32 },
    false,
    true,
  );
  const clock = enabled.items[0]!; // left row 0 (2x1)
  const aiQuota = enabled.items[2]!; // left row 2 col 0 (1x1)

  // Dragging clock onto right row 0 (system-telemetry, 2x1) resolves an atomic swap.
  const swapTarget = resolveWidgetDropTarget(
    enabled.items,
    clock,
    { x: 1240, y: 120 },
    grid.metrics,
  );
  expect(swapTarget).toMatchObject({
    kind: "swap",
    cell: { side: "right", row: 0, col: 0 },
    otherId: "system-telemetry",
    otherCell: { side: "left", row: 0, col: 0 },
  });
  if (swapTarget?.kind === "swap") {
    const applied = applyDesktopWidgetEdit(enabled, {
      kind: "swap",
      connector: "DP-1",
      first: { ...swapTarget.cell, id: clock.id },
      second: { ...swapTarget.otherCell, id: swapTarget.otherId },
    });
    expect(applied?.patch.desktop_widgets.outputs?.["DP-1"]?.items).toContainEqual({
      id: "clock-weather",
      side: "right",
      row: 0,
      col: 0,
    });
    expect(applied?.patch.desktop_widgets.outputs?.["DP-1"]?.items).toContainEqual({
      id: "system-telemetry",
      side: "left",
      row: 0,
      col: 0,
    });
  }

  // Dragging 1x1 ai-quota onto sibling 1x1 keep-awake (col 1) swaps them cleanly.
  const colSwap = resolveWidgetDropTarget(enabled.items, aiQuota, { x: 280, y: 500 }, grid.metrics);
  expect(colSwap).toMatchObject({
    kind: "swap",
    cell: { side: "left", row: 2, col: 1 },
    otherId: "keep-awake",
    otherCell: { side: "left", row: 2, col: 0 },
  });

  // Dragging a 2x1 widget onto a row containing two 1x1 widgets is blocked.
  const blocked = resolveWidgetDropTarget(enabled.items, clock, { x: 190, y: 500 }, grid.metrics);
  expect(blocked?.kind).toBe("blocked");

  // Dragging into an open cell on the opposite side resolves a direct place.
  const open = resolveWidgetDropTarget(enabled.items, clock, { x: 1240, y: 700 }, grid.metrics);
  expect(open).toMatchObject({ kind: "place", cell: { side: "right", row: 3, col: 0 } });
});

previewTest(
  "per-output geometry preserves saved cells, gutters and bar struts; missing sources stay explicit",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("desktop-widgets-grid-");
    try {
      const t = createVirtualTimeline();
      const narrow = "widgets-dp-2";
      const displays = [makeMonitor(), makeMonitor("dp-2", "DP-2", 875, 1562, { scale: 1.25 })];
      t.boot(displays, 75);
      t.capture(surface, "floating");
      t.capture(narrow, "reflow");
      const topicUpdates: FixtureTopicUpdate[] = [];
      for (const position of ["top", "left", "right"] as const) {
        topicUpdates.push({
          topic: "settings",
          revision: topicUpdates.length + 2,
          atMs: t.after(),
          data: snapshot(enabled, { style: "docked", position }),
        });
        t.capture(surface, position, 650);
      }
      const widened = makeMonitor("dp-2", "DP-2", 1250, 1562, { scale: 1.25 });
      topicUpdates.push({
        topic: "wayland.outputs",
        revision: 2,
        atMs: t.after(),
        data: {
          capability: { status: "available" },
          outputs: [makeOutput(), makeOutput(2, "DP-2", 1000, 1250, { scale: 1.25 })],
        },
      });
      t.monitors([displays[0]!, widened]);
      t.capture(narrow, "restored", 650);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "desktop-widgets-grid",
        {
          initialTopics: {
            settings: snapshot({ ...enabled, material: "frosted" }, { style: "floating" }, true),
            "desktop.media": makeMediaTopic([]),
            "wayland.outputs": {
              capability: { status: "available" },
              outputs: [makeOutput(), makeOutput(2, "DP-2", 700, 1250, { scale: 1.25 })],
            },
          },
          commands: [
            {
              socket: "host",
              name: "state.get-table",
              payload: { key: "quick_tasks", fresh: true },
              result: { data: { key: "quick_tasks", value: null } },
              atMs: 45,
            },
          ],
          extraPublicSends: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: firstPublicId,
              method: "topic.subscribe",
              params: { topic: quotaTopic },
            }),
          ],
          extraPublicEvents: [
            {
              kind: "message",
              atMs: 45,
              text: JSON.stringify({
                jsonrpc: "2.0",
                id: firstPublicId,
                error: { code: "not_found", message: "Unknown topic" },
              }),
            },
          ],
          topicUpdates,
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 6, 0);
      const wide = readCapture(out, surface, "floating");
      expect(wide.frame.layer).toMatchObject({
        namespace: "z-shell-widgets",
        output: "dp-1",
        layer: "bottom",
        exclusiveZone: -1,
        keyboard: "none",
      });
      expect(wide.frame.layer?.anchor.toSorted()).toEqual(["bottom", "left", "right", "top"]);
      expect(wide.frame.blurRegion ?? "none").toBe("none");
      expect(pixel(wide.image, 720, 90)[3]).toBe(0);
      expect(pixel(wide.image, 25, 100)[3]).toBe(255);
      expect(treeNode(wide.tree, "widget-clock-weather").boundsLogical).toEqual({
        x: 14,
        y: 62,
        width: 356,
        height: 170,
      });
      expect(treeNode(wide.tree, "widget-system-telemetry").boundsLogical).toEqual({
        x: 1070,
        y: 62,
        width: 356,
        height: 170,
      });
      expect(treeNode(wide.tree, "widget-keep-awake").boundsLogical).toEqual({
        x: 200,
        y: 434,
        width: 170,
        height: 170,
      });
      for (const item of DEFAULT_DESKTOP_WIDGETS.items)
        expect(hasNode(wide.tree, `widget-${item.id}`)).toBe(true);
      for (const text of [
        "No weather provider",
        "Nothing playing",
        "No quota publisher",
        "No agenda provider",
        "No tasks yet",
        "No telemetry history",
        "Extension unsupported",
      ]) {
        expect(hasText(wide.tree, text), text).toBe(true);
      }
      expect(hasText(wide.tree, "Now playing")).toBe(false);
      expect(hasText(wide.tree, "0 / 0 completed")).toBe(false);
      const narrowTree = readCapture(out, narrow, "reflow").tree;
      const bounds = treeNode(narrowTree, "widget-system-telemetry").boundsLogical!;
      expect([bounds.x, bounds.y, bounds.width, bounds.height].map(Math.round)).toEqual([
        330, 620, 356, 170,
      ]);
      expect(
        treeNode(readCapture(out, surface, "top").tree, "widget-clock-weather").boundsLogical?.y,
      ).toBe(54);
      expect(
        treeNode(readCapture(out, surface, "left").tree, "widget-clock-weather").boundsLogical,
      ).toEqual({ x: 60, y: 14, width: 356, height: 170 });
      expect(
        treeNode(readCapture(out, surface, "right").tree, "widget-system-telemetry").boundsLogical
          ?.x,
      ).toBe(1024);
      expect(
        Math.round(
          treeNode(readCapture(out, narrow, "restored").tree, "widget-system-telemetry")
            .boundsLogical!.y,
        ),
      ).toBe(14);
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "trusted task writes retain the draft on failure, clear on lock and reread on unlock; media and lease controls route live commands",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("desktop-widgets-live-");
    try {
      const t = createVirtualTimeline();
      const commands: FixtureCommandExpectation[] = [];
      const topicUpdates: FixtureTopicUpdate[] = [];
      const file = (items: { id: number; text: string; done: boolean }[]) => ({
        version: 1,
        next_id: items.length + 1,
        items,
      });
      const privateTask = { id: 1, text: "Review private plans", done: false };
      const added = { id: 2, text: "Build grid", done: false };
      const radio = makeMediaPlayer("radio", {
        metadata: { title: "Selected station", artists: [], length_us: null },
        capabilities: { can_go_previous: false },
      });
      const freshRead = (atMs: number, items: Parameters<typeof file>[0]) =>
        commands.push({
          socket: "host",
          name: "state.get-table",
          payload: { key: "quick_tasks", fresh: true },
          result: { data: { key: "quick_tasks", value: file(items) } },
          atMs,
        });
      const quota = {
        quotas: [{ remainingPercent: 0, resetsAt: new Date(epoch + 3600_000).toISOString() }],
        updatedAt: epoch,
        stale: false,
        offlineBlocked: false,
        lastError: null,
      };
      freshRead(45, [privateTask]);
      t.boot([makeMonitor()], 75);
      t.capture(surface, "live");
      t.click(surface, "widget-media-next");
      commands.push({
        id: firstPublicId + 1,
        name: "media.next",
        payload: { player_id: "radio" },
        atMs: t.after(),
      });
      t.advance("next", 45);
      t.click(surface, "widget-keep-awake-extend");
      commands.push({
        id: firstPublicId + 2,
        name: "idle.caffeine",
        payload: { extend_seconds: 900 },
        atMs: t.after(),
      });
      t.advance("extend", 45);
      t.click(surface, "widget-task-input");
      t.text(surface, added.text);
      t.key(surface, "Enter");
      commands.push({
        socket: "host",
        name: "quick-tasks.apply",
        payload: { op: "add", text: added.text },
        atMs: t.after(),
      });
      t.capture(surface, "failed", 60);
      t.key(surface, "Enter");
      commands.push({
        socket: "host",
        name: "quick-tasks.apply",
        payload: { op: "add", text: added.text },
        result: { data: file([privateTask, added]) },
        atMs: t.after(),
      });
      t.capture(surface, "added", 60);
      t.click(surface, "widget-task-1");
      commands.push({
        socket: "host",
        name: "quick-tasks.apply",
        payload: { op: "set_done", id: 1, done: true },
        result: { data: file([{ ...privateTask, done: true }, added]) },
        atMs: t.after(),
      });
      t.capture(surface, "checked", 60);
      t.click(surface, "widget-task-1");
      commands.push({
        socket: "host",
        name: "quick-tasks.apply",
        payload: { op: "set_done", id: 1, done: false },
        result: { data: file([privateTask, added]) },
        atMs: t.after(),
      });
      t.capture(surface, "unchecked", 60);
      t.click(surface, "widget-task-input");
      t.text(surface, "Unsaved secret");
      topicUpdates.push({
        topic: "session.lock",
        revision: 2,
        data: makeLockTopic("locked", 1),
        atMs: t.after(),
      });
      topicUpdates.push({
        topic: quotaTopic,
        revision: 2,
        data: { ...quota, stale: true },
        atMs: t.after(),
      });
      topicUpdates.push({
        topic: "session.idle",
        revision: 2,
        data: makeIdleTopic({
          caffeine: true,
          caffeine_extend_supported: true,
          caffeine_expires_at_ms: null,
        }),
        atMs: t.after(),
      });
      t.capture(surface, "locked", 60);
      topicUpdates.push({
        topic: "session.lock",
        revision: 3,
        data: makeLockTopic("unlocked", null),
        atMs: t.after(),
      });
      topicUpdates.push({
        topic: quotaTopic,
        revision: 3,
        data: { ...quota, stale: true, lastError: { code: "failed" } },
        atMs: t.after(),
      });
      topicUpdates.push({
        topic: "session.idle",
        revision: 3,
        data: makeIdleTopic({
          caffeine: true,
          caffeine_extend_supported: true,
          caffeine_expires_at_ms: epoch + t.after() + 86_400_000 + 5000,
        }),
        atMs: t.after(),
      });
      freshRead(t.after(45), [{ ...privateTask, text: "Changed while locked" }]);
      t.capture(surface, "unlocked", 80);
      topicUpdates.push({
        topic: "session.idle",
        revision: 4,
        data: makeIdleTopic({ caffeine_extend_supported: true }),
        atMs: t.after(),
      });
      topicUpdates.push({
        topic: "desktop.media",
        revision: 2,
        data: makeMediaTopic([{ ...radio, metadata: { ...radio.metadata, title: null } }]),
        atMs: t.after(),
      });
      t.capture(surface, "inactive", 50);
      topicUpdates.push({
        topic: "settings",
        revision: 2,
        atMs: t.after(),
        data: snapshot(DEFAULT_DESKTOP_WIDGETS),
      });
      const unsubscribeAt = t.after(40);
      t.advance("hide-widgets", 60);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "desktop-widgets-live",
        {
          initialTopics: {
            settings: snapshot(enabled),
            "system.telemetry": {
              cpu_usage_percent: 24,
              temperatures: [],
              memory: { total_bytes: 1000, available_bytes: 640, used_bytes: 360 },
              history: {
                window_60s: {
                  bucket_seconds: 1,
                  latest_bucket_id: 60,
                  cpu_percent: Array.from({ length: 60 }, (_, i) =>
                    i === 28 ? null : 24 + Math.round(19 * Math.sin(i / 6)),
                  ),
                  memory_percent: Array.from({ length: 60 }, (_, i) => 31 + Math.floor(i / 10)),
                },
              },
            },
            "session.idle": makeIdleTopic({
              caffeine: true,
              caffeine_extend_supported: true,
              caffeine_duration_seconds: 1800,
              caffeine_expires_at_ms: epoch + 1800_000,
              sleep_block_status: { status: "held" },
            }),
            "desktop.media": makeMediaTopic([makeMediaPlayer("podcast"), radio], "radio"),
          },
          publicTopicSubscriptions: [
            { topic: quotaTopic, id: firstPublicId, atMs: 45, data: quota },
          ],
          publicTopicUnsubscribes: [
            { topic: quotaTopic, id: firstPublicId + 3, atMs: unsubscribeAt },
          ],
          commands,
          topicUpdates,
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 8, 0);
      const read = (id: string) => readCapture(out, surface, id).tree;
      const live = read("live");
      expect(hasText(live, "24%")).toBe(true);
      expect(hasText(live, "36%")).toBe(true);
      expect(hasText(live, "No telemetry history")).toBe(false);
      expect(live.nodes.some((node) => node.state?.visible && node.name?.endsWith("B/s"))).toBe(
        false,
      );
      expect(hasText(live, "Selected station")).toBe(true);
      expect(hasText(live, radio.identity)).toBe(true);
      expect(hasText(live, "0%")).toBe(true);
      expect(treeNode(live, "widget-media-previous").state?.enabled).toBe(false);
      expect(hasNode(live, "widget-media-progress-thumb")).toBe(false);
      expect(treeNode(live, "widget-keep-awake-extend").state?.enabled).not.toBe(false);
      const failed = readCapture(out, surface, "failed");
      expect(failed.frame.layer).toMatchObject({ keyboard: "on-demand" });
      expect(treeNode(failed.tree, "widget-task-input").text).toBe(added.text);
      expect(hasText(failed.tree, "Couldn’t confirm task change")).toBe(true);
      expect(hasText(read("added"), added.text)).toBe(true);
      expect(hasText(read("checked"), "1 / 2 completed")).toBe(true);
      expect(hasText(read("unchecked"), "0 / 2 completed")).toBe(true);
      const locked = read("locked");
      expect(hasNode(locked, "widget-task-input")).toBe(false);
      expect(
        locked.nodes.some(
          (node) => node.text === privateTask.text || node.name === privateTask.text,
        ),
      ).toBe(false);
      expect(hasText(locked, "Tasks hidden while locked")).toBe(true);
      expect(readCapture(out, surface, "locked").frame.layer).toMatchObject({ keyboard: "none" });
      expect(hasText(locked, "Stale reading")).toBe(true);
      expect(hasText(locked, "Forever")).toBe(true);
      expect(treeNode(locked, "widget-keep-awake-extend").state?.enabled).toBe(false);
      const unlocked = read("unlocked");
      expect(hasText(unlocked, "Changed while locked")).toBe(true);
      expect(hasText(unlocked, "Quota update failed")).toBe(true);
      expect(hasText(unlocked, "At the 24h limit")).toBe(true);
      expect(treeNode(unlocked, "widget-task-input").state?.focused).not.toBe(true);
      expect(JSON.stringify(treeNode(unlocked, "widget-task-input"))).not.toContain(
        "Unsaved secret",
      );
      const inactive = read("inactive");
      expect(
        inactive.nodes.filter((node) => node.kind === "text" && node.text === radio.identity),
      ).toHaveLength(1);
      expect(treeNode(inactive, "widget-media-play-pause").state?.enabled).not.toBe(false);
      expect(hasText(inactive, "Start a timed lease")).toBe(true);
      expect(treeNode(inactive, "widget-keep-awake-extend").state?.enabled).toBe(false);
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "empty edit overlay opens, adds, moves, changes material, and unmounts on Done, lock, and disconnect",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("desktop-widgets-editor-");
    try {
      const t = createVirtualTimeline();
      const monitor = makeMonitor();
      const initial = { ...enabled, outputs: { "DP-1": { items: [] } } };
      const commands: FixtureCommandExpectation[] = [];
      const topicUpdates: FixtureTopicUpdate[] = [];
      const layers = (name?: string) =>
        t.control(
          ["layer-namespaces"],
          JSON.stringify(name ? [{ name, output: "dp-1", namespace: "z-shell-widgets" }] : []),
        );
      const edit = () => {
        t.click("widget-preview-controls", "open-editor");
        t.settle();
      };
      let current: DesktopWidgetsSettings = initial;
      const settings = (widgets: DesktopWidgetsSettings) => snapshot(widgets, {}, true);
      function save(
        change:
          | { material: DesktopWidgetMaterial }
          | { outputs: { "DP-1": { items: WidgetPlacement[] } } },
      ) {
        current = { ...current, ...change };
        const data = settings(current);
        topicUpdates.push({
          topic: "settings",
          data,
          revision: topicUpdates.length + 2,
          atMs: t.after(),
        });
        commands.push({
          socket: "host",
          name: "settings.patch",
          payload: { desktop_widgets: change },
          result: { data },
          atMs: t.after(),
        });
        t.advance(`saved-${commands.length}`, 60);
      }
      t.boot([monitor], 75);
      t.capture(surface, "before");
      edit();
      t.capture(editSurface, "empty");
      layers(editSurface);
      t.click(editSurface, "widget-editor-add");
      t.capture(editSurface, "picker", 200);
      t.click(editSurface, "widget-picker-clock-weather");
      save({
        outputs: { "DP-1": { items: [{ side: "left", row: 0, col: 0, id: "clock-weather" }] } },
      });
      t.advance("drawer-exit", 170);
      t.click(editSurface, "widget-cluster-clock-weather");
      save({
        outputs: { "DP-1": { items: [{ side: "right", row: 0, col: 0, id: "clock-weather" }] } },
      });
      t.click(editSurface, "widget-material-frosted");
      save({ material: "frosted" });
      t.capture(editSurface, "moving");
      t.capture(editSurface, "frosted", 650);
      t.click(editSurface, "widget-material-minimal");
      save({ material: "minimal" });
      t.click(editSurface, "widget-editor-done");
      t.capture(surface, "done", 55);
      layers(surface);
      const overflow = {
        ...enabled,
        outputs: { "DP-1": { items: [{ id: "clock-weather", side: "right", row: 31, col: 0 }] } },
      } as const;
      topicUpdates.push({
        topic: "settings",
        data: settings(overflow),
        revision: topicUpdates.length + 2,
        atMs: t.after(),
      });
      t.advance("overflow-applied", 50);
      edit();
      t.click(editSurface, "widget-editor-overflow");
      t.capture(editSurface, "overflow", 200);
      topicUpdates.push({
        topic: "session.lock",
        revision: 2,
        data: makeLockTopic("locked", 1),
        atMs: t.after(),
      });
      t.advance("lock-editor", 60);
      layers(surface);
      t.capture(surface, "locked");
      topicUpdates.push({
        topic: "session.lock",
        revision: 3,
        data: makeLockTopic("unlocked", null),
        atMs: t.after(),
      });
      t.advance("unlock-editor", 60);
      edit();
      t.monitors([], "unplug-editor");
      t.advance("unplugged", 60);
      layers();
      t.monitors([monitor]);
      t.capture(surface, "reconnected", 60);
      layers(surface);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "desktop-widgets-editor",
        { initialTopics: { settings: settings(initial) }, commands, topicUpdates },
        t.steps,
      );
      const profilePath = join(shellDir, "preview/profile.json");
      const base = JSON.parse(readFileSync(profilePath, "utf8"));
      const profile = join(workspace, "profile.json");
      writeFileSync(
        profile,
        JSON.stringify({
          ...base,
          backgroundBlur: true,
          fonts: {
            ...base.fonts,
            manifest: relative(workspace, resolve(dirname(profilePath), base.fonts.manifest)),
          },
        }),
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out, { profile }), 9, 0);
      const before = readCapture(out, surface, "before");
      expect(pixel(before.image, 30, 90)[3]).toBe(0);
      const editor = readCapture(out, editSurface, "empty");
      expect(editor.frame.layer).toMatchObject({ layer: "top", keyboard: "on-demand" });
      const toolbar = treeNode(editor.tree, "widget-edit-toolbar").boundsLogical!;
      expect(toolbar.x + toolbar.width / 2).toBe(720);
      expect(hasText(editor.tree, "16px snap")).toBe(true);
      expect(hasNode(editor.tree, "widget-editor-enabled")).toBe(true);
      const moving = readCapture(out, editSurface, "moving");
      const tile = treeNode(moving.tree, "widget-clock-weather").boundsLogical!;
      expect(tile.x).toBeGreaterThan(14);
      expect(tile.x).toBeLessThan(1070);
      expect(blurRegionCoversPoint(moving.frame.blurRegion, tile.x + tile.width / 2, 100)).toBe(
        true,
      );
      expect(blurRegionCoversPoint(moving.frame.blurRegion, 120, 100)).toBe(false);
      const frosted = readCapture(out, editSurface, "frosted");
      expect(blurRegionCoversPoint(frosted.frame.blurRegion, 1200, 100)).toBe(true);
      expect(blurRegionCoversPoint(frosted.frame.blurRegion, 720, 860)).toBe(false);
      expect(
        hasNode(readCapture(out, editSurface, "picker").tree, "widget-picker-calendar-agenda"),
      ).toBe(true);
      const done = readCapture(out, surface, "done");
      expect(treeNode(done.tree, "widget-clock-weather").boundsLogical?.x).toBe(1070);
      expect(pixel(done.image, 1075, 60)[3]).toBe(0);
      const overflowTree = readCapture(out, editSurface, "overflow").tree;
      expect(hasText(overflowTree, "Doesn't fit")).toBe(true);
      expect(hasNode(overflowTree, "widget-remove-clock-weather")).toBe(true);
    } finally {
      cleanup();
    }
  },
  30_000,
);
