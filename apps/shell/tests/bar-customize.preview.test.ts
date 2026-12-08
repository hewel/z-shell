import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildShellApplication } from "@z-shell/composer";
import { createBarLayoutDraft, decodeBarLayout, type BarLayoutWire } from "../src/bar-items.ts";
import {
  barSurfaceOrigin,
  resolveBarDropTarget,
  type BarGeometrySnapshot,
} from "../src/surfaces/bar-customize/drag.ts";
import { createBarEditor, type BarPatch } from "../src/surfaces/bar-customize/editor.ts";
import { pluginWidgetEdit } from "../src/surfaces/bar-customize/model.ts";
import { DEFAULT_BAR_SETTINGS, buildPluginBarWidgetRows } from "../src/topics.ts";
import {
  makeImeTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeSettings,
  writePreviewScenario,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  previewAvailable,
  previewSurfaces,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

const monitor = makeMonitor();
const bar = "bar-dp-1";
const palette = "bar-customize-dp-1";
const plugin = { entry: "acme/meter:usage", instance: "desk", output: "DP-1" };
let dist: string;
let cleanBuild: (() => void) | undefined;

beforeAll(async () => {
  if (!previewAvailable) return;
  const { workspace, cleanup } = createPreviewWorkspace("bar-customize-build-");
  cleanBuild = cleanup;
  const staged = join(workspace, "shell");
  mkdirSync(staged);
  for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
    cpSync(join(shellDir, entry), join(staged, entry), { recursive: true });
  }
  symlinkSync(join(repoRoot, "node_modules"), join(staged, "node_modules"), "dir");
  const main = join(staged, "src/main.tsx");
  // Production main.tsx mounts BarCustomizeOverlay; inject only the synthetic test plugin here.
  writeFileSync(
    main,
    `import { createEffect } from "@hewel/zgui";
${readFileSync(main, "utf8").replace(
  "const store = createShellStore();",
  `const store = createShellStore();
  createEffect(
    () => store.settings.data()?.configured_plugins.includes("acme/meter"),
    (enabled) => {
      if (!enabled) return;
      return store.registerPluginBarWidget({
        id: "test-meter", title: "Power Meter · Office Display",
        pluginId: "acme/meter", entryId: "${plugin.entry}", instanceSlug: "${plugin.instance}",
        outputId: "dp-1", scopedOutputId: "DP-1",
        render: () => <text testId="test-meter-reading">24 W</text>,
      });
    },
  );`,
)}`,
  );
  dist = (await buildShellApplication({ app: "shell", appDirectory: staged })).dist;
}, 30_000);

afterAll(() => cleanBuild?.());

previewTest(
  "default joins system indicators and centers the real clock; custom rail spacers keep their main-axis size",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("bar-customize-geometry-");
    try {
      const t = createVirtualTimeline();
      t.boot([monitor], 60);
      t.capture(bar, "default");
      const layout = {
        left: ["workspaces", "blank_spacer", "separator"],
        center: ["flex_spacer", "clock", "flex_spacer", "separator"],
        right: ["system", "ime"],
      } satisfies BarLayoutWire;
      const updates: FixtureTopicUpdate[] = [];
      for (const position of ["top", "left", "right"] as const) {
        updates.push({
          topic: "settings",
          revision: updates.length + 2,
          atMs: t.after(),
          data: makeSettings({ bar: { layout, position } }),
        });
        t.capture(bar, position, 80);
      }
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-customize-geometry",
        {
          topicUpdates: updates,
          initialTopics: { "desktop.ime": makeImeTopic({ available: true }) },
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 4, 0);
      const legacy = readCapture(out, bar, "default").tree;
      const clock = treeNode(legacy, "bar-clock").boundsLogical!;
      expect(clock.x + clock.width / 2).toBeCloseTo(monitor.width / 2, 0);
      const capsule = treeNode(legacy, "bar-system-capsule").boundsLogical!;
      expect(treeNode(legacy, "bar-ime").boundsLogical!.x).toBeGreaterThan(capsule.x);
      expect(treeNode(legacy, "bar-quick-settings").boundsLogical!.x).toBeLessThan(
        capsule.x + capsule.width,
      );
      for (const position of ["top", "left", "right"]) {
        const { tree } = readCapture(out, bar, position);
        const vertical = position !== "top";
        const blank = treeNode(tree, "bar-blank-1").boundsLogical!;
        const separator = treeNode(tree, "bar-separator-2").boundsLogical!;
        expect(vertical ? blank.height : blank.width).toBe(24);
        expect([separator.width, separator.height]).toEqual(vertical ? [14, 1] : [1, 14]);
        const workspaces = treeNode(tree, "bar-workspaces").boundsLogical!;
        expect(
          vertical
            ? separator.y - (workspaces.y + workspaces.height)
            : separator.x - (workspaces.x + workspaces.width),
        ).toBeCloseTo(24, 0);
        const flex = tree.nodes.filter((node) => node.testId?.endsWith("-flex_spacer"));
        expect(
          flex.map((node) => (vertical ? node.boundsLogical!.height : node.boundsLogical!.width)),
        ).toEqual([expect.any(Number), expect.any(Number)]);
        const sizes = flex.map((node) =>
          vertical ? node.boundsLogical!.height : node.boundsLogical!.width,
        );
        expect(sizes[0]).toBeGreaterThan(40);
        expect(Math.abs(sizes[0]! - sizes[1]!)).toBeLessThanOrEqual(1);
      }
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "context menu and settings open the live editor; keyboard placement, identical spacers, and save recovery",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("bar-customize-flow-");
    try {
      const t = createVirtualTimeline();
      t.boot([monitor], 60);
      let layout: BarLayoutWire = {
        left: [
          "launcher",
          "blank_spacer",
          { kind: "blank_spacer", width: 12 },
          "blank_spacer",
          "workspaces",
        ],
        center: ["clock"],
        right: ["media", "system"],
      };
      const initial = makeSettings({ bar: { layout } });
      const commands: FixtureCommandExpectation[] = [];
      const updates: FixtureTopicUpdate[] = [];
      function save(next: BarLayoutWire) {
        layout = next;
        const data = makeSettings({ bar: { layout } });
        updates.push({ topic: "settings", revision: updates.length + 2, data, atMs: t.after(16) });
        commands.push({
          socket: "host",
          name: "settings.patch",
          payload: { bar: { layout } },
          result: { data },
          atMs: t.after(20),
        });
        t.advance(`saved-${commands.length}`, 40);
      }
      t.click(bar, "bar-media", "secondary");
      t.capture("bar-context", "media-context", 180);
      t.click("bar-context", "bar-context-secondary");
      commands.push({
        name: "media.play-pause",
        payload: { player_id: "music" },
        atMs: t.after(20),
      });
      t.advance("media-command", 40);
      t.click(bar, "bar-clock", "secondary");
      t.advance("clock-menu", 170);
      t.click("bar-context", "bar-context-customize");
      t.capture(palette, "opened-from-bar", 120);
      for (const width of [24, 48, 12] as const) {
        t.click(bar, "bar-edit-width-2");
        save({
          ...layout,
          left: [
            "launcher",
            "blank_spacer",
            width === 24 ? "blank_spacer" : { kind: "blank_spacer", width },
            "blank_spacer",
            "workspaces",
          ],
        });
        t.capture(bar, `width-${width}`);
      }
      t.click(bar, "bar-edit-remove-2");
      save({ ...layout, left: ["launcher", "blank_spacer", "blank_spacer", "workspaces"] });
      t.click(palette, "bar-customize-add-separator");
      t.click(palette, "bar-customize-zone-center");
      t.key(palette, "ArrowRight");
      t.click(palette, "bar-customize-place");
      save({ ...layout, right: ["media", "system", "separator"] });
      t.click(palette, "bar-customize-done");
      t.capture(bar, "edited", 80);
      t.control(
        ["settings", "widgets"],
        '{"settingsWindowOpen":true,"settingsWindowTab":"widgets"}',
      );
      t.capture("settings-window", "settings-widgets", 250);
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.capture("settings-window", "settings-bar-top", 250);
      t.click("settings-window", "settings-customize-desktop-widgets");
      t.advance("widgets-editor-open", 120);
      t.monitors([monitor], "after-widgets-from-settings");
      t.click("widgets-edit-dp-1", "widget-editor-done");
      t.advance("widgets-editor-close", 80);
      t.monitors([monitor], "after-widgets-done");
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.advance("settings-reopen", 250);
      t.click("settings-window", "settings-customize-bar");
      t.capture(palette, "opened-from-settings", 100);
      t.monitors([monitor], "after-bar-from-settings");
      t.click(palette, "bar-customize-add-clock");
      t.click(palette, "bar-customize-zone-left");
      t.click(palette, "bar-customize-place");
      const failedId = 3 + commands.filter((command) => command.socket === "host").length;
      const moved = {
        ...layout,
        left: [...layout.left, "clock"],
        center: [],
      } satisfies BarLayoutWire;
      commands.push({
        socket: "host",
        name: "settings.patch",
        payload: { bar: { layout: moved } },
        atMs: t.after(20),
      });
      t.capture(palette, "failed", 60);
      t.click(palette, "bar-customize-discard");
      t.click(palette, "bar-customize-done");
      t.capture(bar, "discarded", 80);
      t.click(bar, "bar-clock", "secondary");
      t.advance("move-menu", 180);
      t.click("bar-context", "bar-context-zone-left");
      save(moved);
      t.capture(bar, "clock-left");
      t.click(bar, "bar-clock");
      t.capture("panel-calendar", "clock-calendar", 180);
      t.click(bar, "bar-clock");
      t.advance("calendar-closed", 180);
      t.click(bar, "bar-clock", "secondary");
      t.advance("remove-menu", 180);
      t.click("bar-context", "bar-context-remove");
      save({ ...layout, left: layout.left.slice(0, -1) });
      t.capture(bar, "clock-removed");
      t.click(bar, "bar-zone-left", "secondary");
      t.capture("bar-context", "empty-menu", 180);
      t.click("bar-context", "bar-context-insert-blank");
      save({ ...layout, left: [...layout.left, "blank_spacer"] });
      t.capture(bar, "inserted");
      t.click(bar, "bar-zone-left", "secondary");
      t.advance("restore-menu", 180);
      t.click("bar-context", "bar-context-customize");
      t.advance("restore-palette", 80);
      t.click(palette, "bar-customize-restore");
      const reset = {
        layout: null,
        position: "top",
        gaps: 14,
        edge_overrides: null,
        style: "docked",
        clock_24h: true,
        workspace_numbers: true,
        dock_enabled: true,
      };
      const restoredSettings = makeSettings();
      commands.push({
        socket: "host",
        name: "settings.patch",
        payload: { bar: reset },
        result: { data: restoredSettings },
        atMs: t.after(20),
      });
      updates.push({
        topic: "settings",
        revision: updates.length + 2,
        data: restoredSettings,
        atMs: t.after(16),
      });
      t.advance("restored", 40);
      t.click(palette, "bar-customize-done");
      t.capture(bar, "defaults-restored", 80);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-customize-flow",
        {
          initialTopics: {
            settings: initial,
            "desktop.media": makeMediaTopic([makeMediaPlayer("music")]),
          },
          commands,
          topicUpdates: updates,
        },
        t.steps,
        {
          mutateFixture: (value) => {
            const failed = value.services.sockets[1]!.events.find(
              (event) => typeof event.text === "string" && JSON.parse(event.text).id === failedId,
            )!;
            failed.text = JSON.stringify({
              jsonrpc: "2.0",
              id: failedId,
              error: { code: "invalid_params", message: "Settings file is read-only" },
            });
          },
        },
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 17, 0);
      const widgetsPane = readCapture(out, "settings-window", "settings-widgets").tree;
      expect(treeNode(widgetsPane, "settings-widgets-enabled").role).toBe("switch");
      expect(treeNode(widgetsPane, "settings-widgets-customize").role).toBe("button");
      const barTop = readCapture(out, "settings-window", "settings-bar-top").tree;
      expect(treeNode(barTop, "settings-bar-desktop-widgets-toggle").role).toBe("switch");
      expect(previewSurfaces(out, "after-widgets-from-settings")).toContain("widgets-edit-dp-1");
      expect(previewSurfaces(out, "after-widgets-from-settings")).not.toContain("settings-window");
      expect(previewSurfaces(out, "after-widgets-done")).not.toContain("widgets-edit-dp-1");
      expect(previewSurfaces(out, "after-bar-from-settings")).toContain(palette);
      expect(previewSurfaces(out, "after-bar-from-settings")).not.toContain("settings-window");
      const menu = readCapture(out, "bar-context", "media-context").tree;
      expect(treeNode(menu, "bar-context-secondary").text).toBe("Pause media");
      expect(treeNode(menu, "bar-context-zone-right").role).toBe("menuItemCheckBox");
      expect(treeNode(menu, "bar-context-widgets-toggle").role).toBe("menuItemCheckBox");
      expect(treeNode(menu, "bar-context-widgets-customize").text).toContain("desktop widgets");
      for (const width of [24, 48, 12]) {
        const tree = readCapture(out, bar, `width-${width}`).tree;
        expect(treeNode(tree, "bar-edit-width-2").name).toContain(`${width} pixels`);
      }
      const edited = readCapture(out, bar, "edited").tree;
      expect(
        edited.nodes
          .filter((node) => node.testId?.startsWith("bar-blank-"))
          .map((node) => node.testId),
      ).toEqual(["bar-blank-1", "bar-blank-3"]);
      expect(edited.nodes.some((node) => node.testId?.startsWith("bar-separator-"))).toBe(true);
      const failed = readCapture(out, palette, "failed").tree;
      expect(treeNode(failed, "bar-customize-done").state?.enabled).toBe(false);
      expect(failed.nodes.some((node) => node.text?.includes("Settings file is read-only"))).toBe(
        true,
      );
      const restored = readCapture(out, bar, "discarded").tree;
      expect(treeNode(restored, "bar-clock").boundsLogical!.x).toBe(
        treeNode(edited, "bar-clock").boundsLogical!.x,
      );
      const left = readCapture(out, bar, "clock-left").tree;
      expect(treeNode(left, "bar-clock").boundsLogical!.x).toBeLessThan(monitor.width / 3);
      const removed = readCapture(out, bar, "clock-removed").tree;
      expect(removed.nodes.some((node) => node.testId === "bar-clock")).toBe(false);
      const empty = readCapture(out, "bar-context", "empty-menu").tree;
      expect(empty.nodes.some((node) => node.testId === "bar-context-remove")).toBe(false);
      const inserted = readCapture(out, bar, "inserted").tree;
      expect(inserted.nodes.filter((node) => node.testId?.startsWith("bar-blank-"))).toHaveLength(
        3,
      );
      const resetBar = readCapture(out, bar, "defaults-restored").tree;
      const restoredClock = treeNode(resetBar, "bar-clock").boundsLogical!;
      expect(restoredClock.x + restoredClock.width / 2).toBeCloseTo(monitor.width / 2, 0);
      expect(resetBar.nodes.some((node) => node.testId?.startsWith("bar-blank-"))).toBe(false);
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "plugin settings move and hide a mounted scoped widget without overriding its private configuration",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("bar-customize-plugin-");
    try {
      const t = createVirtualTimeline();
      const key = `${plugin.entry}/${plugin.instance}/${plugin.output}`;
      const ref = { plugin: plugin.entry, instance: plugin.instance, output: plugin.output };
      const start = {
        left: ["launcher", "workspaces", "active_window"],
        center: ["clock"],
        right: [ref, "media", "system"],
      } satisfies BarLayoutWire;
      const settings = (bar: Record<string, unknown>) =>
        makeSettings({ bar, configured_plugins: ["acme/meter"] });
      const initial = settings({
        layout: start,
        plugins: { left: [], center: [], right: [plugin], hidden: [] },
      });
      const commands: FixtureCommandExpectation[] = [];
      const updates: FixtureTopicUpdate[] = [];
      t.boot([monitor], 80);
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.advance("settings-open", 250);
      t.click("settings-window", "settings-bar-plugins-configure");
      t.capture("settings-window", "plugin-row", 250);
      const left = {
        ...start,
        left: [...start.left, ref],
        right: ["media", "system"],
      } satisfies BarLayoutWire;
      const hidden = { ...left, left: start.left } satisfies BarLayoutWire;
      function change(
        zone: "left" | "hidden",
        layout: BarLayoutWire,
        patch: Record<string, unknown>,
      ) {
        t.click("settings-window", `bar-plugins-set-${key}-${zone}`);
        const data = settings({
          layout,
          plugins: { left: [], center: [], right: [], hidden: [], ...patch },
        });
        commands.push({
          socket: "host",
          name: "settings.patch",
          payload: { bar: { layout, plugins: patch } },
          result: { data },
          atMs: t.after(20),
        });
        updates.push({ topic: "settings", revision: updates.length + 2, data, atMs: t.after(16) });
        t.capture(bar, zone, 80);
      }
      change("left", left, { right: [], left: [plugin] });
      change("hidden", hidden, { left: [], hidden: [plugin] });
      t.click("settings-window", "settings-bar-plugins-customize");
      t.capture(palette, "plugin-shortcut", 80);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-customize-plugin",
        { initialTopics: { settings: initial }, commands, topicUpdates: updates },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 4, 0);
      const row = readCapture(out, "settings-window", "plugin-row").tree;
      expect(treeNode(row, `bar-plugins-row-${key}`).text).toContain(
        "Power Meter · Office Display",
      );
      expect(treeNode(row, `bar-plugins-row-${key}`).text).toContain("Mounted");
      const placed = readCapture(out, bar, "left").tree;
      expect(treeNode(placed, "test-meter-reading").boundsLogical!.x).toBeLessThan(
        monitor.width / 3,
      );
      const removed = readCapture(out, bar, "hidden").tree;
      expect(removed.nodes.some((node) => node.testId === "test-meter-reading")).toBe(false);
    } finally {
      cleanup();
    }
  },
  30_000,
);

test("moving and hiding a configured plugin sends identity-only atomic patches; fast edits coalesce", async () => {
  const monitor = { id: "dp-1", name: "DP-1" };
  const registrations = [
    {
      entryId: plugin.entry,
      id: "mount-id",
      title: "Meter",
      outputId: monitor.id,
      scopedOutputId: monitor.id,
      instanceSlug: plugin.instance,
    },
  ];
  const initial = {
    ...DEFAULT_BAR_SETTINGS,
    plugins: { left: [], center: [], right: [plugin], hidden: [] },
  };
  const first = Promise.withResolvers<{ readonly ok: true }>();
  const writes: BarPatch[] = [];
  const editor = createBarEditor(
    initial,
    (bar) =>
      createBarLayoutDraft(
        decodeBarLayout(bar.layout),
        buildPluginBarWidgetRows(registrations, bar.plugins, [monitor]),
      ),
    (patch) => {
      writes.push(patch);
      return writes.length === 1 ? first.promise : Promise.resolve({ ok: true });
    },
  );
  const draft = createBarLayoutDraft(
    undefined,
    buildPluginBarWidgetRows(registrations, initial.plugins, [monitor]),
  );
  const widget = draft.plugins.right[0]!;
  editor.apply(pluginWidgetEdit(draft, widget, { zone: "left" })!);
  const movedKey = draft.zones.right[0]!.key;
  editor.apply({ kind: "remove", key: movedKey });
  editor.patch({ dock_enabled: false });
  expect(writes).toHaveLength(1);
  first.resolve({ ok: true });
  await first.promise;
  await Promise.resolve();
  expect(writes[0]?.plugins).toEqual({ left: [plugin], right: [] });
  expect(writes[0]?.layout?.left.at(-1)).toEqual({
    plugin: plugin.entry,
    instance: plugin.instance,
    output: plugin.output,
  });
  expect(writes[1]?.plugins).toEqual({ left: [], hidden: [plugin] });
  expect(writes[1]?.layout?.left).not.toContainEqual({
    plugin: plugin.entry,
    instance: plugin.instance,
    output: plugin.output,
  });
  expect(writes[1]?.dock_enabled).toBe(false);
});

test("bar drag drop targeting resolves midpoints on horizontal and vertical rails and supports drop-to-remove", () => {
  const verticalBar: BarGeometrySnapshot = {
    vertical: true,
    barRect: { x: 0, y: 0, width: 32, height: 900 },
    zones: [
      {
        zone: "left",
        rect: { x: 0, y: 0, width: 32, height: 240 },
        items: [
          { key: "0", rect: { x: 0, y: 10, width: 32, height: 48 } },
          { key: "1", rect: { x: 0, y: 66, width: 32, height: 48 } },
        ],
      },
      {
        zone: "center",
        rect: { x: 0, y: 380, width: 32, height: 140 },
        items: [{ key: "2", rect: { x: 0, y: 410, width: 32, height: 60 } }],
      },
      {
        zone: "right",
        rect: { x: 0, y: 700, width: 32, height: 200 },
        items: [{ key: "3", rect: { x: 0, y: 740, width: 32, height: 50 } }],
      },
    ],
  };
  const paletteRect = { x: 240, y: 120, width: 960, height: 640 };

  // Upper half of item "1" (midpoint y=90) inserts before "1"; lower half inserts at end of zone.
  expect(
    resolveBarDropTarget({ x: 18, y: 82 }, verticalBar, {
      source: "bar",
      draggedKey: "2",
      paletteRect,
    }),
  ).toEqual({ kind: "slot", slot: { zone: "left", before: "1" } });
  expect(
    resolveBarDropTarget({ x: 76, y: 98 }, verticalBar, {
      source: "bar",
      draggedKey: "2",
      paletteRect,
    }),
  ).toEqual({ kind: "slot", slot: { zone: "left", before: null } });

  // Dragging item "0" across its own midpoint skips itself and targets before "1".
  expect(
    resolveBarDropTarget({ x: 16, y: 50 }, verticalBar, {
      source: "bar",
      draggedKey: "0",
      paletteRect,
    }),
  ).toEqual({ kind: "slot", slot: { zone: "left", before: "1" } });

  // Dropping an existing bar item over the palette card removes it; dragging from palette stays null.
  expect(
    resolveBarDropTarget({ x: 420, y: 300 }, verticalBar, {
      source: "bar",
      draggedKey: "0",
      paletteRect,
    }),
  ).toEqual({ kind: "remove" });
  expect(
    resolveBarDropTarget({ x: 420, y: 300 }, verticalBar, { source: "palette", paletteRect }),
  ).toBeNull();

  // Right-edge vertical bar surface origin accounts for monitor width and margin.
  expect(
    barSurfaceOrigin(
      { position: "right", width: 54, margin: { top: 4, right: 0, bottom: 0, left: 0 } },
      { width: 1440, height: 900 },
    ),
  ).toEqual({ x: 1386, y: 4 });
});
