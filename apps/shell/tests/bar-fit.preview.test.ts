import { expect } from "bun:test";
import {
  makeImeTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeNotification,
  makeNotificationsTopic,
  makePowerTopic,
  makeSampleTelemetrySnapshot,
  makeSettings,
  makeTrayItem,
  makeWindow,
  makeWorkspacesTopic,
  writePreviewScenario,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
import {
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  hasNode,
  pixel,
  pixelChannelDiff,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
  type DeviceBounds,
  type PreviewCapture,
  type PreviewTree,
} from "./preview-harness.ts";

// A centered line box can still put the digits above the visual center. Check the ink.
function expectCenteredInk(
  { image }: PreviewCapture,
  { x, y, width, height }: DeviceBounds,
  box: DeviceBounds,
  label: string,
) {
  const background = pixel(image, Math.round(x + width / 2), Math.round(y + 2));
  let top = Infinity;
  let bottom = -Infinity;
  for (let row = Math.round(box.y); row < Math.round(box.y + box.height); row++) {
    for (let col = Math.round(box.x); col < Math.round(box.x + box.width); col++) {
      if (pixelChannelDiff(background, pixel(image, col, row)) < 60) continue;
      top = Math.min(top, row);
      bottom = Math.max(bottom, row + 1);
    }
  }
  expect(Math.abs((top + bottom) / 2 - (y + height / 2)), label).toBeLessThanOrEqual(0.5);
}

function expectBadgeCentered(capture: PreviewCapture, count: string) {
  const badge = treeNode(capture.tree, "bar-notifications-badge");
  expect(badge.text).toBe(count);
  const children = capture.tree.nodes.filter((node) => node.parent === badge.token);
  expect(children).toHaveLength(2);
  for (const child of children) {
    expectCenteredInk(
      capture,
      badge.boundsDevice!,
      child.boundsDevice!,
      `badge ${count}: ${child.kind}`,
    );
  }
}

function expectWorkspaceCentered(capture: PreviewCapture, number: number, button = `ws-${number}`) {
  const indicator = treeNode(capture.tree, "bar-workspace-indicator").boundsDevice!;
  expect(treeNode(capture.tree, button).text).toBe(String(number));
  const { x, y, width, height } = indicator;
  // Ignore the rounded corners of the active fill.
  const interior = { x: x + 5, y: y + 4, width: width - 10, height: height - 8 };
  expectCenteredInk(capture, indicator, interior, `workspace ${number}`);
}

function expectSeparated(tree: PreviewTree, width: number) {
  const ids = [
    "bar-launcher",
    "bar-workspaces",
    "bar-active-window",
    "bar-clock",
    "bar-media",
    "bar-sysmon",
    "bar-tray",
    "bar-system-capsule",
    "bar-more",
  ];
  let end = 0;
  for (const id of ids) {
    const box = tree.nodes.find((node) => node.testId === id)?.boundsLogical;
    if (!box) continue;
    expect(box.x, `${id} on ${width}px`).toBeGreaterThanOrEqual(end);
    expect(box.width, id).toBeGreaterThanOrEqual(24);
    end = box.x + box.width;
  }
  expect(end).toBeLessThanOrEqual(width);
}

previewTest(
  "top bar workspace styles follow the active workspace and keep navigation accessible",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-workspace-styles-");
    try {
      const bar = "bar-dp-1";
      const settings = "settings-window";
      const t = createVirtualTimeline();
      const topicUpdates: FixtureTopicUpdate[] = [];
      const commands: FixtureCommandExpectation[] = [];
      const workspaces = (active: number, count = 5) =>
        makeWorkspacesTopic(
          Array.from({ length: count }, (_, i) => ({
            id: i + 11,
            active: i === active,
            name: i === 0 ? "Editor" : String(i + 1),
          })),
        );
      function update(topic: "settings" | "wayland.workspaces", data: unknown) {
        topicUpdates.push({ topic, data, revision: topicUpdates.length + 2, atMs: t.after(16) });
      }
      function select(
        choice: string,
        patch: Record<string, string | null>,
        saved: Record<string, string>,
      ) {
        t.click(settings, `settings-workspaces-${choice}`);
        const data = makeSettings({ bar: saved });
        commands.push({
          socket: "host",
          name: "settings.patch",
          payload: { bar: patch },
          atMs: t.after(),
          result: { data },
        });
        update("settings", data);
      }

      t.boot([makeMonitor()], 200);
      t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
      t.advance("open-settings", 250);
      const rail = { workspace_style: "rail" };
      const stack = { workspace_style: "stack" };
      const horizontal = { workspace_direction: "horizontal" };
      select("rail", rail, rail);
      t.capture(bar, "rail-first", 400);
      t.capture(settings, "workspace-options");
      t.wheel(bar, "bar-overview", 48);
      commands.push({
        name: "wayland.workspace.activate",
        payload: { workspace_id: 12 },
        atMs: t.after(),
      });
      update("wayland.workspaces", workspaces(1));
      t.capture(bar, "rail-next", 400);
      update("wayland.workspaces", workspaces(9, 10));
      t.capture(bar, "rail-many", 400);
      select("horizontal", horizontal, { ...rail, ...horizontal });
      t.capture(bar, "horizontal-many", 400);
      t.capture(settings, "horizontal-options");
      update("wayland.workspaces", workspaces(0));
      t.capture(bar, "horizontal-first", 400);
      t.step({
        id: "scroll-right",
        op: "wheel",
        target: { surface: bar, testId: "bar-overview" },
        delta: { x: 48, y: 0, unit: "pixels" },
      });
      commands.push({
        name: "wayland.workspace.activate",
        payload: { workspace_id: 12 },
        atMs: t.after(),
      });
      update("wayland.workspaces", workspaces(1));
      t.capture(bar, "horizontal-next", 400);
      select("stack", stack, { ...stack, ...horizontal });
      t.capture(bar, "stack-horizontal-middle", 400);
      update("wayland.workspaces", workspaces(0));
      t.capture(bar, "stack-horizontal-first", 400);
      update("wayland.workspaces", workspaces(9, 10));
      t.capture(bar, "stack-horizontal-last", 400);
      select("vertical", { workspace_direction: null }, stack);
      t.capture(bar, "stack-last", 400);
      t.wheel(bar, "bar-overview", -48);
      commands.push({
        name: "wayland.workspace.activate",
        payload: { workspace_id: 19 },
        atMs: t.after(),
      });
      update("wayland.workspaces", workspaces(8, 10));
      t.capture(bar, "stack-middle", 400);
      update("wayland.workspaces", workspaces(0));
      t.capture(bar, "stack-first", 400);
      update("settings", makeSettings({ bar: { position: "left", workspace_style: "stack" } }));
      t.capture(bar, "side", 500);
      update(
        "settings",
        makeSettings({
          bar: { style: "floating", workspace_style: "stack", workspace_numbers: false },
        }),
      );
      update("wayland.workspaces", workspaces(0, 1));
      t.capture(bar, "stack-single", 500);
      select("list", { workspace_style: null }, {});
      t.capture(bar, "restored", 500);
      update("settings", makeSettings({ bar: { workspace_style: "rail" } }));
      update("wayland.workspaces", workspaces(0, 0));
      t.capture(bar, "empty", 400);
      update("wayland.workspaces", workspaces(2));
      t.advance("workspaces-returned", 350);
      t.click(bar, "bar-overview");
      t.capture("overview-overlay", "overview", 450);

      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "workspace-styles",
        { initialTopics: { "wayland.workspaces": workspaces(0) }, commands, topicUpdates },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 19, 0);
      const capture = (id: string) => readCapture(out, bar, id).tree;
      const first = capture("rail-first");
      const next = capture("rail-next");
      const railMany = readCapture(out, bar, "rail-many");
      const many = railMany.tree;
      const marker = (tree: PreviewTree) => treeNode(tree, "bar-workspace-marker").boundsLogical!;
      expect(marker(first).y).toBeLessThan(marker(next).y);
      expect(marker(next).y).toBeLessThan(marker(many).y);
      expect(treeNode(first, "bar-overview").boundsLogical!.width).toBe(
        treeNode(many, "bar-overview").boundsLogical!.width,
      );
      expectWorkspaceCentered(railMany, 10, "bar-overview");
      const leftMarker = marker(capture("horizontal-first"));
      const rightMarker = marker(capture("horizontal-next"));
      expect(leftMarker.y).toBe(rightMarker.y);
      expect(leftMarker.x).toBeLessThan(rightMarker.x);
      expect(rightMarker.x).toBeLessThan(marker(capture("horizontal-many")).x);
      const last = capture("stack-last");
      const stackMiddle = readCapture(out, bar, "stack-middle");
      expectWorkspaceCentered(stackMiddle, 9, "bar-overview");
      const mid = stackMiddle.tree;
      const top = capture("stack-first");
      const single = capture("stack-single");
      const face = (tree: PreviewTree) => treeNode(tree, "bar-workspace-indicator").boundsLogical!;
      for (const [axis, start, middle, end] of [
        ["y", top, mid, last],
        [
          "x",
          capture("stack-horizontal-first"),
          capture("stack-horizontal-middle"),
          capture("stack-horizontal-last"),
        ],
      ] as const) {
        expect(hasNode(end, "bar-workspace-next")).toBe(false);
        expect(hasNode(start, "bar-workspace-previous")).toBe(false);
        expect(treeNode(middle, "bar-workspace-previous").boundsLogical![axis]).toBeLessThan(
          treeNode(middle, "bar-workspace-next").boundsLogical![axis],
        );
        expect(face(start)[axis]).toBeLessThan(face(middle)[axis]);
        expect(face(middle)[axis]).toBeLessThan(face(end)[axis]);
      }
      expect(treeNode(single, "bar-overview").text).toBe("Editor");
      expect(
        hasNode(single, "bar-workspace-previous") || hasNode(single, "bar-workspace-next"),
      ).toBe(false);
      expect(treeNode(capture("side"), "ws-15").role).toBe("button");
      expect(treeNode(capture("restored"), "ws-11").text).toBe("1");
      expect(treeNode(capture("empty"), "bar-overview").name).toBe("Overview");
      expect(
        treeNode(readCapture(out, "overview-overlay", "overview").tree, "overview-ws-13").role,
      ).toBe("button");
    } finally {
      cleanup();
    }
  },
  30_000,
);

previewTest(
  "top bar keeps controls separate across content pressure, More handoff and live recovery",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-bar-fit-");
    try {
      const bar = "bar-dp-1";
      const t = createVirtualTimeline();
      const output = (width: number, scale = 1) =>
        makeMonitor("dp-1", "DP-1", width * scale, 1200 * scale, { scale });
      t.boot([output(1680)], 250);
      t.capture(bar, "wide");
      t.monitors([output(1680, 1.75)]);
      t.capture(bar, "scaled", 650);
      for (const width of [1045, 600, 268]) {
        t.monitors([output(width)]);
        t.capture(bar, `fit-${width}`, 650);
      }
      t.click(bar, "bar-more");
      t.capture("bar-more", "overflow", 400);
      t.click("bar-more", "bar-sysmon");
      t.capture("panel-system-monitor", "handoff", 400);
      t.step({ id: "close-monitor", op: "popupDone", surface: "panel-system-monitor" });
      t.monitors([output(1680)]);
      t.capture(bar, "restored", 650);
      const twoDigitsAt = t.after(10);
      t.capture(bar, "two-digits", 400);
      const dndAt = t.after(10);
      t.capture(bar, "do-not-disturb", 400);
      const floatingAt = t.after(10);
      t.capture(bar, "floating", 650);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "bar-fit",
        {
          topicUpdates: [
            {
              topic: "settings",
              atMs: floatingAt,
              revision: 2,
              data: makeSettings({ bar: { style: "floating" } }),
            },
            {
              topic: "wayland.workspaces",
              atMs: floatingAt,
              revision: 2,
              data: makeWorkspacesTopic(
                Array.from({ length: 10 }, (_, i) => ({ id: i + 1, active: i === 9 })),
              ),
            },
            {
              topic: "desktop.notifications",
              atMs: twoDigitsAt,
              revision: 2,
              data: makeNotificationsTopic(
                [],
                Array.from({ length: 17 }, (_, i) => makeNotification(i + 1)),
              ),
            },
            {
              topic: "desktop.notifications",
              atMs: dndAt,
              revision: 3,
              data: makeNotificationsTopic([], [], { dnd: true }),
            },
          ],
          initialTopics: {
            settings: makeSettings({ bar: { clock_seconds: true, clock_24h: false } }),
            "desktop.tray": {
              available: true,
              items: Array.from({ length: 7 }, (_, i) => makeTrayItem(`app-${i}`)),
            },
            "desktop.media": makeMediaTopic([
              makeMediaPlayer("music", {
                metadata: {
                  title: "An exceptionally long ambient track title with multiple movements",
                },
              }),
            ]),
            "desktop.ime": makeImeTopic(),
            "desktop.notifications": makeNotificationsTopic([], [makeNotification(1)]),
            "wayland.workspaces": makeWorkspacesTopic([
              { id: 1, active: true, name: "development" },
              { id: 2 },
              { id: 3 },
            ]),
            "wayland.windows": {
              capability: "connected",
              windows: [
                makeWindow(1, "editor", "Design notes for an adaptive top bar — Editor", {
                  activated: true,
                }),
              ],
            },
            "system.power": makePowerTopic(),
            "system.telemetry": makeSampleTelemetrySnapshot(),
            "system.privacy": {
              audio_capture: { state: "active" },
              camera: { state: "unknown" },
              screencast: { state: "unknown" },
            },
          },
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 11, 0);
      const portrait = readCapture(out, bar, "fit-1045");
      expectWorkspaceCentered(portrait, 1);
      expectWorkspaceCentered(readCapture(out, bar, "floating"), 10);
      expectBadgeCentered(portrait, "1");
      expectBadgeCentered(readCapture(out, bar, "scaled"), "1");
      expectBadgeCentered(readCapture(out, bar, "two-digits"), "17");
      expectBadgeCentered(readCapture(out, bar, "do-not-disturb"), "0");
      const capture = (id: string) => readCapture(out, bar, id).tree;
      for (const id of ["wide", "restored"]) {
        const tree = capture(id);
        expectSeparated(tree, 1680);
        const clock = treeNode(tree, "bar-clock").boundsLogical!;
        expect(clock.x + clock.width / 2).toBeCloseTo(840, 0);
        expect(treeNode(tree, "bar-sysmon-ram").text).toBe("36%");
        expect(treeNode(tree, "tray-item-app-6").role).toBe("button");
      }
      for (const width of [1045, 600, 268]) expectSeparated(capture(`fit-${width}`), width);
      const small = capture("fit-600");
      expect(treeNode(small, "bar-sysmon").name).toContain("CPU 24% · RAM 36%");
      expect(small.nodes.some((node) => node.testId === "bar-sysmon-cpu")).toBe(false);
      expect(treeNode(small, "bar-clock-text").text).toMatch(/^\d{1,2}:\d{2}:\d{2} [AP]M$/);
      expect(treeNode(small, "bar-privacy").role).toBe("button");
      expect(treeNode(readCapture(out, "bar-more", "overflow").tree, "bar-sysmon").role).toBe(
        "button",
      );
      expect(
        treeNode(readCapture(out, "panel-system-monitor", "handoff").tree, "sysmon-popout").role,
      ).toBe("button");
    } finally {
      cleanup();
    }
  },
  30_000,
);
