import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildShellPreviewFixture, makeSampleSettingsSnapshot } from "./fixture-builder.ts";
import {
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
} from "./preview-harness.ts";

previewTest(
  "an overflowing bottom toast group follows the bottom until scrolled away",
  async () => {
    const published = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-bottom-scroll-");
    try {
      const fixture = join(workspace, "fixture.json");
      const scenario = join(workspace, "scenario.json");
      const surface = "notification-toasts";
      const scrollId = "toast-expanded-scroll";
      const monitor = { id: "DP-1", name: "DP-1", x: 0, y: 0, width: 800, height: 500, scale: 1 };
      const settings = makeSampleSettingsSnapshot();
      const popup = (id: number) => ({
        id,
        revision: 1,
        app_name: "Chat",
        summary: `Message ${id}`,
        body: "A message in a running conversation",
        actions: [],
        icon: null,
        attachment: null,
        urgency: 1,
      });
      const popups = Array.from({ length: 12 }, (_, index) => popup(100 - index));
      const notifications = { available: true, dnd: false, history: [], popups };
      const timeline = createVirtualTimeline();
      const capture = (id: string) => timeline.step({ id, op: "capture", surface, captureId: id });
      const wheel = (id: string, testId: string, y: number) =>
        timeline.step({
          id,
          op: "wheel",
          target: { surface, testId },
          delta: { x: 0, y, unit: "pixels" },
        });
      timeline.step({ id: "attach-monitor", op: "monitors.set", monitors: [monitor] });
      timeline.advance("settle-entry", 450);
      capture("collapsed");
      const pauseAt = timeline.after(20);
      timeline.step({
        id: "expand-group",
        op: "pointer.click",
        target: { surface, testId: "toast-group-toggle-100" },
        button: "primary",
      });
      timeline.advance("settle-expansion", 450);
      capture("expanded");
      wheel("scroll-up-to-older-cards", "toast-card-100", -360);
      timeline.advance("settle-wheel-up", 150);
      capture("scrolled-away");
      const deliverAt = timeline.after(20);
      timeline.advance("receive-new-notification", 450);
      capture("scrolled-after-update");
      wheel("scroll-down-to-newest-card", scrollId, 720);
      timeline.advance("settle-wheel-down", 150);
      capture("returned-to-bottom");
      const clearAt = timeline.after(10);
      const resumeAt = timeline.after(20);
      timeline.advance("settle-clear", 300);

      writeFileSync(
        fixture,
        JSON.stringify(
          buildShellPreviewFixture({
            initialTopics: {
              settings: {
                ...settings,
                notifications: { ...settings.notifications, position: "bottom-right" },
              },
              "desktop.notifications": notifications,
            },
            topicUpdates: [
              {
                topic: "desktop.notifications",
                atMs: deliverAt,
                revision: 2,
                data: { ...notifications, popups: [popup(101), ...popups] },
              },
              {
                topic: "desktop.notifications",
                atMs: clearAt,
                revision: 3,
                data: { ...notifications, popups: [] },
              },
            ],
            commands: [
              {
                id: 26,
                name: "notifications.set-paused",
                payload: { paused: true },
                atMs: pauseAt,
              },
              {
                id: 27,
                name: "notifications.set-paused",
                payload: { paused: false },
                atMs: resumeAt,
              },
            ],
          }),
        ),
      );
      writeFileSync(
        scenario,
        JSON.stringify({
          schemaVersion: 1,
          id: "notification-bottom-scroll",
          requiredCapabilities: [
            "pixels",
            "capture.transparent",
            "surface.multiple",
            "virtual-time",
          ],
          steps: timeline.steps,
        }),
      );
      expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 5, 0);

      const captureAt = (id: string) => readCapture(out, surface, id);
      const collapsed = captureAt("collapsed");
      const expanded = captureAt("expanded");
      const scrolled = captureAt("scrolled-away");
      const updated = captureAt("scrolled-after-update");
      const returned = captureAt("returned-to-bottom");
      const scrollMetrics = (capture: typeof expanded) =>
        treeNode(capture.tree, scrollId).scrollMetrics!;
      const headGap = (capture: typeof expanded, id: number) => {
        const card = treeNode(capture.tree, `toast-card-${id}`).boundsLogical!;
        expect(card.y).toBeGreaterThanOrEqual(0);
        const gap = capture.image.height - card.y - card.height;
        expect(gap).toBeGreaterThanOrEqual(0);
        return gap;
      };
      expect(scrollMetrics(expanded).overflowY).toBe(true);
      expect(scrollMetrics(expanded).offsetY!).toBeGreaterThan(0);
      const collapsedGap = headGap(collapsed, 100);
      expect(Math.abs(headGap(expanded, 100) - collapsedGap)).toBeLessThanOrEqual(1);
      expect(scrollMetrics(scrolled).offsetY!).toBeLessThan(scrollMetrics(expanded).offsetY! - 100);
      expect(scrollMetrics(updated).contentHeight!).toBeGreaterThan(
        scrollMetrics(scrolled).contentHeight!,
      );
      const readingBefore = treeNode(scrolled.tree, "toast-card-95").boundsLogical!;
      const readingAfter = treeNode(updated.tree, "toast-card-95").boundsLogical!;
      expect(readingBefore.y).toBeGreaterThan(0);
      expect(readingBefore.y + readingBefore.height).toBeLessThan(scrolled.image.height);
      expect(Math.abs(readingAfter.y - readingBefore.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(headGap(returned, 101) - collapsedGap)).toBeLessThanOrEqual(1);
    } finally {
      cleanup();
    }
  },
);
