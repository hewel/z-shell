import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildShellApplication } from "@z-shell/composer";
import { createBarLayoutDraft, decodeBarLayout, type BarLayoutWire } from "../src/bar-items.ts";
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
const settingsSurface = "settings-window";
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
  // Inject only the synthetic test plugin into the staged production main.tsx.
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
        t.capture(bar, position, 650);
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
  "Settings bar clock preview follows seconds and 12/24-hour format",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("bar-clock-settings-preview-");
    try {
      const t = createVirtualTimeline();
      t.boot([monitor], 60);
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.capture(settingsSurface, "24-hour-minutes", 240);
      const secondsAt = t.after(15);
      t.capture(settingsSurface, "24-hour-seconds", 50);
      const twelveHourAt = t.after(15);
      t.capture(settingsSurface, "12-hour-seconds", 50);

      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-clock-settings-preview",
        {
          topicUpdates: [
            {
              topic: "settings",
              revision: 2,
              atMs: secondsAt,
              data: makeSettings({ bar: { clock_seconds: true } }),
            },
            {
              topic: "settings",
              revision: 3,
              atMs: twelveHourAt,
              data: makeSettings({ bar: { clock_24h: false, clock_seconds: true } }),
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 3, 0);
      for (const [capture, timePattern] of [
        ["24-hour-minutes", / · \d{2}:\d{2}$/],
        ["24-hour-seconds", / · \d{2}:\d{2}:\d{2}$/],
        ["12-hour-seconds", / · \d{1,2}:\d{2}:\d{2} [AP]M$/],
      ] as const) {
        const { tree } = readCapture(out, settingsSurface, capture);
        expect(tree.nodes.some((node) => timePattern.test(node.text ?? ""))).toBe(true);
        expect(tree.nodes.some((node) => node.text === "Calendar always shows seconds")).toBe(true);
      }
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "Settings bar layout editor edits items live, recovers from failed saves, and keeps direct bar right-click actions",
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
      const initial = makeSettings({ bar: { layout, style: "floating" } });
      const commands: FixtureCommandExpectation[] = [];
      const updates: FixtureTopicUpdate[] = [];
      function save(next: BarLayoutWire) {
        layout = next;
        const data = makeSettings({ bar: { layout, style: "floating" } });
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

      // Direct module right-click invokes play/pause without opening any bar context menu.
      t.click(bar, "bar-media", "secondary");
      commands.push({
        name: "media.play-pause",
        payload: { player_id: "music" },
        atMs: t.after(20),
      });
      t.advance("media-right-click", 60);
      t.monitors([monitor], "after-media-right-click");

      // Right-clicking empty bar space does not open a context menu.
      t.click(bar, "bar-zone-left", "secondary");
      t.advance("empty-right-click", 60);
      t.monitors([monitor], "after-empty-right-click");

      // Open Settings -> Bar & layout -> Bar layout subpage.
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.capture(settingsSurface, "settings-bar-pane", 250);
      t.click(settingsSurface, "settings-customize-bar");
      t.capture(settingsSurface, "settings-bar-layout", 250);
      t.monitors([monitor], "after-open-bar-layout");

      // Cycle blank_spacer (key 2) width: 12 -> 24 -> 48 -> 12.
      for (const width of [24, 48, 12] as const) {
        t.click(settingsSurface, "bar-layout-width-2");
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
        t.capture(settingsSurface, `width-${width}`);
      }

      // Remove the middle blank spacer (key 2) and reorder workspaces earlier.
      t.click(settingsSurface, "bar-layout-remove-2");
      save({ ...layout, left: ["launcher", "blank_spacer", "blank_spacer", "workspaces"] });

      // Switch to Right zone and append a separator.
      t.click(settingsSurface, "bar-layout-zone-right");
      t.advance("zone-right", 60);
      t.click(settingsSurface, "bar-layout-add-separator");
      save({ ...layout, right: ["media", "system", "separator"] });
      t.capture(bar, "edited", 80);

      // Switch to Center zone, trigger a failed move of clock to Left, verify error & discard.
      t.click(settingsSurface, "bar-layout-zone-center");
      t.advance("zone-center", 60);
      t.click(settingsSurface, "bar-layout-move-5-left");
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
      t.capture(settingsSurface, "failed", 80);
      t.click(settingsSurface, "bar-layout-discard");
      t.capture(bar, "discarded", 80);

      // Move clock from Center to Left successfully, verify live bar and calendar click.
      t.click(settingsSurface, "bar-layout-move-5-left");
      save(moved);
      t.capture(bar, "clock-left");
      t.click(bar, "bar-clock");
      t.capture("panel-calendar", "clock-calendar", 180);
      t.click(bar, "bar-clock");
      t.advance("calendar-closed", 180);

      // Switch to Left zone, remove clock, verify it appears in available modules, and add blank spacer.
      t.click(settingsSurface, "bar-layout-zone-left");
      t.advance("zone-left", 260);
      t.click(settingsSurface, "bar-layout-remove-5");
      save({ ...layout, left: layout.left.slice(0, -1) });
      t.capture(bar, "clock-removed");
      t.capture(settingsSurface, "clock-available");
      t.click(settingsSurface, "bar-layout-add-blank_spacer");
      save({ ...layout, left: [...layout.left, "blank_spacer"] });
      t.capture(bar, "inserted");

      // Reset defaults sends layout: null only, keeping floating style intact.
      t.click(settingsSurface, "bar-layout-reset");
      const restoredSettings = makeSettings({ bar: { style: "floating" } });
      commands.push({
        socket: "host",
        name: "settings.patch",
        payload: { bar: { layout: null } },
        result: { data: restoredSettings },
        atMs: t.after(20),
      });
      updates.push({
        topic: "settings",
        revision: updates.length + 2,
        data: restoredSettings,
        atMs: t.after(16),
      });
      t.advance("restored", 60);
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
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 14, 0);

      expect(previewSurfaces(out, "after-media-right-click")).not.toContain("bar-context");
      expect(previewSurfaces(out, "after-empty-right-click")).not.toContain("bar-context");
      expect(previewSurfaces(out, "after-open-bar-layout")).toContain(settingsSurface);
      expect(previewSurfaces(out, "after-open-bar-layout")).not.toContain("bar-customize-dp-1");

      const barPane = readCapture(out, settingsSurface, "settings-bar-pane").tree;
      expect(treeNode(barPane, "settings-bar-layout-card").role).toBeDefined();
      expect(treeNode(barPane, "settings-customize-bar").role).toBe("button");

      const layoutView = readCapture(out, settingsSurface, "settings-bar-layout").tree;
      expect(treeNode(layoutView, "settings-bar-layout-view").role).toBeDefined();
      expect(treeNode(layoutView, "bar-layout-preview").role).toBeDefined();

      for (const width of [24, 48, 12]) {
        const tree = readCapture(out, settingsSurface, `width-${width}`).tree;
        expect(treeNode(tree, "bar-layout-width-2").text).toContain(`${width}px`);
      }

      const edited = readCapture(out, bar, "edited").tree;
      expect(
        edited.nodes
          .filter((node) => node.testId?.startsWith("bar-blank-"))
          .map((node) => node.testId),
      ).toEqual(["bar-blank-1", "bar-blank-3"]);
      expect(edited.nodes.some((node) => node.testId?.startsWith("bar-separator-"))).toBe(true);

      const failed = readCapture(out, settingsSurface, "failed").tree;
      expect(failed.nodes.some((node) => node.text?.includes("Settings file is read-only"))).toBe(
        true,
      );
      expect(treeNode(failed, "bar-layout-reset").state?.enabled).toBe(false);

      const restored = readCapture(out, bar, "discarded").tree;
      expect(treeNode(restored, "bar-clock").boundsLogical!.x).toBe(
        treeNode(edited, "bar-clock").boundsLogical!.x,
      );

      const left = readCapture(out, bar, "clock-left").tree;
      expect(treeNode(left, "bar-clock").boundsLogical!.x).toBeLessThan(monitor.width / 3);

      const removed = readCapture(out, bar, "clock-removed").tree;
      expect(removed.nodes.some((node) => node.testId === "bar-clock")).toBe(false);

      const clockAvailable = readCapture(out, settingsSurface, "clock-available").tree;
      expect(treeNode(clockAvailable, "bar-layout-add-clock").role).toBe("button");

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
  "plugin settings move and hide a mounted scoped widget and link to in-Settings bar layout editor",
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
      t.click(settingsSurface, "settings-bar-plugins-configure");
      t.capture(settingsSurface, "plugin-row", 250);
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
        t.click(settingsSurface, `bar-plugins-set-${key}-${zone}`);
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
      t.click(settingsSurface, "settings-bar-plugins-customize");
      t.capture(settingsSurface, "plugin-shortcut", 250);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-customize-plugin",
        { initialTopics: { settings: initial }, commands, topicUpdates: updates },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 4, 0);
      const row = readCapture(out, settingsSurface, "plugin-row").tree;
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
      const layoutShortcut = readCapture(out, settingsSurface, "plugin-shortcut").tree;
      expect(treeNode(layoutShortcut, "settings-bar-layout-view").role).toBeDefined();
      expect(treeNode(layoutShortcut, `bar-layout-add-plugin-${key}`).role).toBe("button");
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
