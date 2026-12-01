import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { NotificationSettings, PublicSettingsSummary } from "../src/topics.ts";
import {
  DEFAULT_FIXTURE_BAR_SETTINGS,
  buildShellPreviewFixture,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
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
  "Privacy & history configures notification popup display and fullscreen policy",
  async () => {
    const published = await buildPublishedShell();
    const { workspace, out, cleanup } = createPreviewWorkspace(
      "z-shell-preview-notification-settings-",
    );
    try {
      const fixture = join(workspace, "fixture.json");
      const scenario = join(workspace, "scenario.json");
      const surface = "settings-window";
      const display = "settings-notification-popup-display";
      const fullscreen = "settings-notification-popup-fullscreen";
      const internal = {
        id: "output-1",
        name: "eDP-1",
        x: 0,
        y: 0,
        width: 1440,
        height: 900,
        scale: 1,
        refreshRateMilliHz: 60000,
      };
      const external = { ...internal, id: "output-2", name: "HDMI-A-1", x: 1440 };
      const initialNotifications: NotificationSettings = {
        persist_history: true,
        max_entries: 100,
      };
      const initialSettings: PublicSettingsSummary = {
        general: { offline_mode: false, log_level: "info" },
        bar: DEFAULT_FIXTURE_BAR_SETTINGS,
        theme: {
          mode: "dark",
          variant: "tonal",
          seed_color: null,
          backend: "builtin",
          gtk_linking: false,
        },
        ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
        polkit: { enabled: true },
        wallpaper: { directories: [], fit: "cover", sync_theme: true, slideshow_seconds: 300 },
        pre_action_fade_seconds: 0,
        configured_plugins: [],
        notifications: initialNotifications,
      };
      const timeline = createVirtualTimeline();
      const commands: FixtureCommandExpectation[] = [];
      const topicUpdates: FixtureTopicUpdate[] = [];
      let notifications = initialNotifications;
      const click = (id: string, testId: string) => {
        timeline.step({ id, op: "pointer.click", target: { surface, testId }, button: "primary" });
      };
      const capture = (captureId: string) => {
        timeline.step({ id: `capture-${captureId}`, op: "capture", surface, captureId });
      };
      const expectPatch = (id: string, patch: Partial<NotificationSettings>) => {
        notifications = { ...notifications, ...patch };
        const data = { ...initialSettings, notifications };
        commands.push({
          socket: "host",
          name: "settings.patch",
          payload: { notifications: patch },
          atMs: timeline.after(10),
        });
        topicUpdates.push({
          topic: "settings",
          atMs: timeline.after(15),
          revision: topicUpdates.length + 2,
          data,
        });
        timeline.advance(`${id}-settle`, 250);
      };
      const select = (id: string, testId: string, patch: Partial<NotificationSettings>) => {
        click(id, testId);
        expectPatch(id, patch);
      };

      timeline.step({ id: "outputs", op: "monitors.set", monitors: [internal, external] });
      timeline.advance("daemon-events", 30);
      timeline.step({ id: "ready", op: "settle" });
      timeline.step({
        id: "open-settings",
        op: "service.emit",
        channel: "control.message",
        value: {
          args: ["settings", "idle"],
          reply: { text: '{"settingsWindowOpen":true,"settingsWindowTab":"idle"}' },
        },
      });
      timeline.advance("settings-open-settle", 250);
      click("nav-privacy", "settings-nav-privacy");
      timeline.advance("privacy-tab-settle", 300);
      capture("defaults");
      click("keep-fullscreen-hidden", `${fullscreen}-none`);

      click("open-display-choices", display);
      timeline.advance("display-choices-settle", 300);
      capture("display-choices");
      select("choose-external", `${display}-HDMI-A-1`, { output: "HDMI-A-1" });
      select("choose-critical", `${fullscreen}-critical`, { show_over_fullscreen: "critical" });
      capture("external-critical");

      timeline.step({ id: "disconnect-external", op: "monitors.set", monitors: [internal] });
      timeline.advance("disconnect-settle", 100);
      capture("disconnected");
      click("reopen-display-choices", display);
      timeline.advance("reopen-choices-settle", 300);
      capture("disconnected-display-choices");
      timeline.step({ id: "focus-active-display", op: "key.press", surface, key: "Tab" });
      timeline.step({ id: "choose-active", op: "key.press", surface, key: "Enter" });
      expectPatch("choose-active", { output: "active" });
      select("choose-all", `${fullscreen}-all`, { show_over_fullscreen: "all" });
      capture("active-all");
      select("choose-never", `${fullscreen}-none`, { show_over_fullscreen: "none" });

      writeFileSync(
        fixture,
        JSON.stringify(
          buildShellPreviewFixture({
            initialTopics: { settings: initialSettings },
            commands,
            topicUpdates,
          }),
        ),
      );
      writeFileSync(
        scenario,
        JSON.stringify({
          schemaVersion: 1,
          id: "z-shell-notification-settings",
          requiredCapabilities: [
            "pixels",
            "capture.transparent",
            "surface.multiple",
            "virtual-time",
          ],
          steps: timeline.steps,
        }),
      );
      expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 6, 0);

      const tree = (id: string) => readCapture(out, surface, id).tree;
      expect(treeNode(tree("defaults"), display).text).toBe("Active display");
      const choices = tree("display-choices");
      expect(treeNode(choices, `${display}-eDP-1`).text).toBe("eDP-1");
      expect(treeNode(choices, `${display}-HDMI-A-1`).text).toBe("HDMI-A-1");
      expect(treeNode(tree("external-critical"), display).text).toBe("HDMI-A-1");
      const disconnected = tree("disconnected");
      expect(treeNode(disconnected, display).text).toBe("HDMI-A-1 (disconnected)");
      expect(
        disconnected.nodes.some(
          (node) => node.text === "Using the active display until it reconnects",
        ),
      ).toBe(true);
      expect(treeNode(tree("disconnected-display-choices"), `${display}-HDMI-A-1`).text).toBe(
        "HDMI-A-1 (disconnected)",
      );
      expect(treeNode(tree("active-all"), display).text).toBe("Active display");
    } finally {
      cleanup();
    }
  },
);
