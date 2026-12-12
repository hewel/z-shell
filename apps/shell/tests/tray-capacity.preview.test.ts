import { expect } from "bun:test";
import type { TrayItem } from "../src/topics.ts";
import {
  makeImeTopic,
  makeMonitor,
  makeSettings,
  makeTrayItem,
  writePreviewScenario,
  type FixtureCommandExpectation,
} from "./fixture-builder.ts";
import {
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  previewSurfaces,
  previewTest,
  readCapture,
  runPreview,
  type PreviewTree,
} from "./preview-harness.ts";

function itemIds(tree: PreviewTree, prefix: string): string[] {
  return tree.nodes.flatMap(({ testId }) =>
    testId?.startsWith(prefix) ? [testId.slice(prefix.length)] : [],
  );
}

previewTest(
  "narrow output folds tray icons into a live, interactive overflow without changing the wide output",
  async () => {
    const { dist } = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-tray-capacity-");
    try {
      const wide = makeMonitor();
      const narrow = makeMonitor("hdmi-1", "HDMI-A-1", 320, 720, { x: wide.width });
      const wideBar = "bar-dp-1";
      const narrowBar = "bar-hdmi-1";
      const overflow = "tray-overflow";
      const toggle = "bar-tray-overflow-toggle";
      const ime = makeTrayItem("fcitx5");
      const hidden = makeTrayItem("hidden");
      const saved = makeTrayItem("saved");
      const first = makeTrayItem("app-0");
      const second = makeTrayItem("app-1");
      const third = makeTrayItem("app-2");
      const rest = Array.from({ length: 13 }, (_, i) => makeTrayItem(`app-${i + 3}`));
      const traySnapshot = (items: readonly TrayItem[]) => ({ available: true, items });
      const t = createVirtualTimeline();
      t.boot([wide, narrow], 240);
      t.capture(wideBar, "wide-bar");
      t.capture(narrowBar, "narrow-bar");
      t.click(wideBar, toggle);
      t.capture(overflow, "wide-overflow", 350);
      t.step({ id: "dismiss-wide-overflow", op: "popupDone", surface: overflow });
      t.advance("close-wide-overflow", 350);
      t.click(narrowBar, toggle);
      t.capture(overflow, "narrow-overflow", 350);

      const commands: FixtureCommandExpectation[] = [
        { name: "tray.activate", payload: { id: "app-2" }, atMs: t.after(10) },
      ];
      t.click(overflow, "tray-overflow-item-app-2");
      t.advance("activate-folded-icon", 20);
      commands.push({ name: "tray.context-menu", payload: { id: "app-3" }, atMs: t.after(10) });
      t.click(overflow, "tray-overflow-item-app-3", "secondary");
      t.advance("close-after-context-menu", 350);
      t.monitors([wide, narrow], "after-context-menu");
      t.click(narrowBar, toggle);
      t.advance("reopen-narrow-overflow", 350);

      const compactToFullAtMs = t.after(10);
      t.capture(overflow, "narrow-overflow-after-shrink", 450);
      const removeSavedAtMs = t.after(10);
      t.advance("close-empty-overflow", 450);
      t.monitors([wide, narrow], "after-removing-last-collapsed-icon");
      t.capture(narrowBar, "narrow-bar-after-shrink");

      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "tray-capacity",
        {
          commands,
          initialTopics: {
            "desktop.ime": makeImeTopic(),
            "desktop.tray": traySnapshot([ime, first, hidden, second, third, saved, ...rest]),
            settings: makeSettings({
              bar: {
                layout: { left: ["ime"], center: [], right: ["tray"] },
                tray: { default_action: "show", rules: { hidden: "hide", saved: "collapse" } },
              },
            }),
          },
          topicUpdates: [
            {
              topic: "desktop.tray",
              atMs: compactToFullAtMs,
              revision: 2,
              data: traySnapshot([ime, first, hidden, second, third, saved]),
            },
            {
              topic: "desktop.tray",
              atMs: removeSavedAtMs,
              revision: 3,
              data: traySnapshot([ime, first, hidden, second, third]),
            },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 6, 0);
      const barIds = (surface: string, id: string) =>
        itemIds(readCapture(out, surface, id).tree, "tray-item-");
      const overflowIds = (id: string) =>
        itemIds(readCapture(out, overflow, id).tree, "tray-overflow-item-");
      expect(barIds(wideBar, "wide-bar")).toEqual([
        "app-0",
        "app-1",
        "app-2",
        ...rest.map((i) => i.id),
      ]);
      expect(barIds(narrowBar, "narrow-bar")).toEqual(["app-0", "app-1"]);
      expect(overflowIds("wide-overflow")).toEqual(["saved"]);
      expect(overflowIds("narrow-overflow")).toEqual(["app-2", "saved", ...rest.map((i) => i.id)]);
      expect(previewSurfaces(out, "after-context-menu")).not.toContain(overflow);
      expect(overflowIds("narrow-overflow-after-shrink")).toEqual(["saved"]);
      expect(previewSurfaces(out, "after-removing-last-collapsed-icon")).not.toContain(overflow);
      expect(barIds(narrowBar, "narrow-bar-after-shrink")).toEqual(["app-0", "app-1", "app-2"]);
    } finally {
      cleanup();
    }
  },
  30_000,
);
