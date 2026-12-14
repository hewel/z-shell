import { beforeAll, describe, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PublishedApplication } from "@z-shell/composer";
import {
  emptyThemeList,
  makeClipboardEntry,
  makeClipboardTopic,
  makeMonitor,
  makeNotification,
  makeNotificationsTopic,
  makeOutput,
  makeOutputsTopic,
  makeSamplePluginsTopicSnapshot,
  makeSettings,
  makeSolidPngBytes,
  makeWallpaperCatalog,
  makeWallpaperTopic,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  assertMinHitTargets,
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  diffNode,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  pixel,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
  type DeviceBounds,
  type PreviewTree,
  type PreviewTreeNode,
} from "./preview-harness.ts";

let published: PublishedApplication;

beforeAll(async () => {
  published = await buildPublishedShell();
}, 60_000);

function focusedNodes(tree: PreviewTree): readonly PreviewTreeNode[] {
  return tree.nodes.filter((node) => node.state?.focused === true);
}

function insideBounds(inner: DeviceBounds, outer: DeviceBounds): boolean {
  return (
    inner.x >= outer.x - 1 &&
    inner.y >= outer.y - 1 &&
    inner.x + inner.width <= outer.x + outer.width + 1 &&
    inner.y + inner.height <= outer.y + outer.height + 1
  );
}

describe("Wave 2 Track D1 — Settings window modal host, notifications, clipboard, and sub-view close", () => {
  previewTest(
    "SettingsWindow mounts plugin dialogs at window level over sidebar, traps & restores focus, transitions install to approval, and guards busy dismiss",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace(
        "z-shell-preview-track-d1-modals-",
      );
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const surface = "settings-window";

        const emptyHost = {
          commands: [],
          imagePrefixes: [],
          unixSockets: [],
          namedSockets: [],
          shellSurfaces: false,
          controlChannel: false,
        };
        const demoHost = {
          commands: ["git"],
          imagePrefixes: [],
          unixSockets: [],
          namedSockets: [],
          shellSurfaces: false,
          controlChannel: false,
        };
        const demoBus = {
          topicsRead: ["theme"],
          topicsPublish: ["plugin.acme.demo"],
          commandsRegister: ["demo.refresh"],
          inhibitors: false,
        };

        const storePlugins = makeSamplePluginsTopicSnapshot();
        const catalogData = {
          total: 1,
          offset: 0,
          limit: 30,
          items: [
            {
              id: "acme/weather",
              preferred_source_id: "official",
              name: "Weather Strip",
              summary: "Bar weather indicator",
              category: "widgets",
              latest_version: "1.2.0",
              icon: null,
              has_icon: false,
              update_available: false,
              installed: storePlugins.plugins[0],
              sources: [
                {
                  source_id: "official",
                  source_name: "Official Registry",
                  priority: 100,
                  latest_version: "1.2.0",
                  yanked: false,
                  advisories: [],
                },
              ],
            },
          ],
        };

        const stagedInstallResponse = {
          stage_token: "stage-tok-demo-1",
          staged: {
            id: "acme/demo",
            name: "Demo Plugin",
            version: "0.9.0",
            source_identity: "path:/home/hewel/plugins/demo",
            content_digest: "sha256:9f86d081884c7d659a2feaa0c55ad015",
            requested_capabilities: { host: demoHost, bus: demoBus },
            net_added_host_capabilities: demoHost,
          },
        };

        const t = createVirtualTimeline();
        t.boot([dp1]);

        const subPluginsAt = t.after(10);
        const catInit1At = t.after(14);
        const catInit2At = t.after(22);
        t.control(
          ["settings", "plugins"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"plugins"}',
        );
        t.capture(surface, "plugins-idle", 260);

        // Open Sources modal from toolbar
        const listSourcesAt = t.after(12);
        t.click(surface, "plugins-sources-btn");
        t.capture(surface, "sources-open", 240);

        // Tab through modal controls multiple times: focus must stay trapped inside dialog
        for (let i = 0; i < 6; i++) {
          t.key(surface, "Tab");
          t.advance(`tab-sources-${i}`, 15);
        }
        t.capture(surface, "sources-tabbed", 60);

        // Press Escape while idle: dismisses dialog and restores focus to opener
        t.key(surface, "Escape");
        t.capture(surface, "sources-closed-esc", 120);

        // Re-open Sources and click backdrop over sidebar (x=40, y=120): closes dialog without switching sidebar tab
        const listSources2At = t.after(12);
        t.click(surface, "plugins-sources-btn");
        t.advance("sources-reopen", 200);
        t.step({
          id: "click-backdrop-over-sidebar",
          op: "pointer.click",
          surface,
          position: { x: 40, y: 120 },
          button: "primary",
        });
        t.capture(surface, "sources-closed-backdrop", 120);

        // Open Install Custom modal -> enter local path -> stage (with delayed host reply to test busy guard)
        t.click(surface, "plugins-install-custom-btn");
        t.capture(surface, "install-open", 220);

        t.click(surface, "plugin-install-location-input");
        t.text(surface, "/home/hewel/plugins/demo");
        t.advance("typed-location", 20);

        const stageReplyAt = t.after(180);
        t.click(surface, "plugin-install-custom-stage");
        t.advance("busy-mid-stage", 40);

        // While busy: Escape and backdrop click over sidebar must NOT close the dialog
        t.key(surface, "Escape");
        t.step({
          id: "busy-backdrop-click",
          op: "pointer.click",
          surface,
          position: { x: 40, y: 120 },
          button: "primary",
        });
        t.capture(surface, "install-busy-blocked", 40);

        // Advance past stage reply -> transitions directly into ApprovalReviewDialog
        t.capture(surface, "approval-open", 240);

        // Confirm approval -> commits install, refreshes catalog, closes modal, restores focus to opener
        const commitAt = t.after(12);
        const catAfterCommitAt = t.after(28);
        t.click(surface, "plugin-approval-confirm");
        t.capture(surface, "approval-committed", 180);

        // Close Settings window cleanly
        const unsubPluginsAt = t.after(12);
        t.click(surface, "settings-window-close");
        t.advance("close-window", 160);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-d1-modals",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
            },
            publicTopicSubscriptions: [
              { topic: "plugins", id: 26, atMs: subPluginsAt, data: storePlugins },
            ],
            publicTopicUnsubscribes: [{ topic: "plugins", id: 30, atMs: unsubPluginsAt }],
            commands: [
              {
                socket: "public",
                id: 27,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: catInit1At,
                result: { data: catalogData },
              },
              {
                socket: "public",
                id: 28,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: catInit2At,
                result: { data: catalogData },
              },
              {
                socket: "host",
                name: "plugins.sources.list",
                payload: {},
                atMs: listSourcesAt,
                result: {
                  data: {
                    sources: [
                      {
                        source: {
                          id: "official",
                          name: "Official catalog",
                          kind: "https_json",
                          url: "https://catalog.z-shell.dev/index.json",
                          enabled: true,
                          priority: 100,
                        },
                        cached: true,
                      },
                      {
                        source: {
                          id: "local-dev",
                          name: "Local dev feed",
                          kind: "local_file",
                          url: "/home/hewel/catalog.json",
                          enabled: false,
                          priority: 50,
                        },
                        cached: false,
                      },
                    ],
                  },
                },
              },
              {
                socket: "host",
                name: "plugins.sources.list",
                payload: {},
                atMs: listSources2At,
                result: {
                  data: {
                    sources: [
                      {
                        source: {
                          id: "official",
                          name: "Official catalog",
                          kind: "https_json",
                          url: "https://catalog.z-shell.dev/index.json",
                          enabled: true,
                          priority: 100,
                        },
                        cached: true,
                      },
                    ],
                  },
                },
              },
              {
                socket: "host",
                name: "plugins.stage-install",
                payload: { kind: "path", path: "/home/hewel/plugins/demo" },
                atMs: stageReplyAt,
                result: { data: stagedInstallResponse },
              },
              {
                socket: "host",
                name: "plugins.commit-install",
                payload: {
                  stage_token: "stage-tok-demo-1",
                  expected_source_identity: "path:/home/hewel/plugins/demo",
                  expected_content_digest: "sha256:9f86d081884c7d659a2feaa0c55ad015",
                  expected_capabilities: { host: demoHost, bus: demoBus },
                  approve_on_commit: true,
                },
                atMs: commitAt,
                result: { data: { ok: true } },
              },
              {
                socket: "public",
                id: 29,
                name: "plugins.catalog.list",
                payload: { query: "", offset: 0, limit: 30 },
                atMs: catAfterCommitAt,
                result: { data: catalogData },
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 9, 0);

        const cap = (id: string) => readCapture(out, surface, id);

        // Idle plugins view: sidebar has dedicated scroll container, modal host absent
        const idle = cap("plugins-idle");
        expectNodes(idle.tree, [
          "settings-window-root",
          "settings-window-shell",
          "settings-sidebar-scroll",
          "settings-window-close",
          "plugins-sources-btn",
          "plugins-install-custom-btn",
        ]);
        expect(hasNode(idle.tree, "settings-modal-host")).toBe(false);
        assertMinHitTargets(idle.tree, "plugins-idle");

        // Sources modal covers full 820x600 window (including sidebar & header)
        const sourcesOpen = cap("sources-open");
        expectNodes(sourcesOpen.tree, [
          "settings-modal-host",
          "plugin-sources-dialog-backdrop",
          "plugin-sources-dialog",
          "plugin-source-row-official",
          "plugin-source-row-local-dev",
        ]);
        const hostBounds = treeNode(sourcesOpen.tree, "settings-modal-host").boundsLogical!;
        const backdropBounds = treeNode(
          sourcesOpen.tree,
          "plugin-sources-dialog-backdrop",
        ).boundsLogical!;
        const dialogBounds = treeNode(sourcesOpen.tree, "plugin-sources-dialog").boundsLogical!;
        expect(hostBounds).toEqual({ x: 0, y: 0, width: 820, height: 600 });
        expect(backdropBounds).toEqual({ x: 0, y: 0, width: 820, height: 600 });
        expect(insideBounds(dialogBounds, hostBounds)).toBe(true);
        expect(hasText(sourcesOpen.tree, "1 enabled · 1 disabled")).toBe(true);

        // Focus moved inside SourcesDialog on open and stayed trapped after 6 Tabs
        const focusedOpen = focusedNodes(sourcesOpen.tree);
        expect(focusedOpen.length).toBeGreaterThan(0);
        expect(insideBounds(focusedOpen[0]!.boundsLogical!, dialogBounds)).toBe(true);

        const sourcesTabbed = cap("sources-tabbed");
        const tabbedDialogBounds = treeNode(
          sourcesTabbed.tree,
          "plugin-sources-dialog",
        ).boundsLogical!;
        const focusedAfterTabs = focusedNodes(sourcesTabbed.tree);
        expect(focusedAfterTabs.length).toBeGreaterThan(0);
        expect(insideBounds(focusedAfterTabs[0]!.boundsLogical!, tabbedDialogBounds)).toBe(true);

        // Escape dismissed SourcesDialog and restored focus to opener button
        const sourcesClosedEsc = cap("sources-closed-esc");
        expect(hasNode(sourcesClosedEsc.tree, "settings-modal-host")).toBe(false);
        expect(treeNode(sourcesClosedEsc.tree, "plugins-sources-btn").state?.focused).toBe(true);

        // Backdrop click over sidebar dismissed SourcesDialog without navigating away from Plugins
        const sourcesClosedBackdrop = cap("sources-closed-backdrop");
        expect(hasNode(sourcesClosedBackdrop.tree, "settings-modal-host")).toBe(false);
        expect(hasNode(sourcesClosedBackdrop.tree, "settings-plugins-root")).toBe(true);
        expect(treeNode(sourcesClosedBackdrop.tree, "plugins-sources-btn").state?.focused).toBe(
          true,
        );

        // Install modal opened and blocked Escape + backdrop dismiss while staging was in flight
        const installOpen = cap("install-open");
        expectNodes(installOpen.tree, ["plugin-install-custom-dialog"]);
        const installBusy = cap("install-busy-blocked");
        expectNodes(installBusy.tree, ["plugin-install-custom-dialog"]);
        expect(hasText(installBusy.tree, "Staging…")).toBe(true);
        expect(treeNode(installBusy.tree, "plugin-install-custom-cancel").state?.enabled).toBe(
          false,
        );

        // Staging transitioned cleanly into window-level ApprovalReviewDialog
        const approvalOpen = cap("approval-open");
        expect(hasNode(approvalOpen.tree, "plugin-install-custom-dialog")).toBe(false);
        expectNodes(approvalOpen.tree, [
          "settings-modal-host",
          "plugin-approval-dialog-backdrop",
          "plugin-approval-dialog",
          "plugin-approve-on-commit-switch",
          "plugin-approval-confirm",
        ]);
        expect(
          treeNode(approvalOpen.tree, "plugin-approval-dialog-backdrop").boundsLogical,
        ).toEqual({ x: 0, y: 0, width: 820, height: 600 });
        expect(hasText(approvalOpen.tree, "path:/home/hewel/plugins/demo")).toBe(true);
        expect(hasText(approvalOpen.tree, "sha256:9f86d081884c7d659a2feaa0c55ad015")).toBe(true);
        expect(hasText(approvalOpen.tree, "+1 net-new host")).toBe(true);
        const approvalBounds = treeNode(approvalOpen.tree, "plugin-approval-dialog").boundsLogical!;
        const approvalFocused = focusedNodes(approvalOpen.tree);
        expect(approvalFocused.length).toBeGreaterThan(0);
        expect(insideBounds(approvalFocused[0]!.boundsLogical!, approvalBounds)).toBe(true);
        assertMinHitTargets(approvalOpen.tree, "approval-open");

        // Confirm committed install, closed modal, and restored focus to original Install button
        const approvalCommitted = cap("approval-committed");
        expect(hasNode(approvalCommitted.tree, "settings-modal-host")).toBe(false);
        expect(treeNode(approvalCommitted.tree, "plugins-install-custom-btn").state?.focused).toBe(
          true,
        );
        // Satisfy unused local helper check while documenting expected host capability shape
        expect(emptyHost.commands.length).toBe(0);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "NotificationsPane renders 3x2 screen anchor grid, independent Follow clock, disconnected display warning, fullscreen guard, DND, and 2-row retention",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-d1-notif-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const surface = "settings-window";
        const initialNotifs = makeSettings({
          theme: { motion_scheme: "reduced" },
          notifications: {
            output: "HDMI-A-1",
            position: "clock",
            show_over_fullscreen: "none",
            persist_history: true,
            max_entries: 100,
          },
        });

        const t = createVirtualTimeline();
        t.boot([dp1]);

        t.control(
          ["settings", "notifications"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"notifications"}',
        );
        t.capture(surface, "notif-initial", 240);

        // Select connected DP-1 from Popup display picker
        t.click(surface, "settings-notification-popup-display");
        t.capture(surface, "notif-display-open", 180);
        const patchDisplayAt = t.after(12);
        const updateDisplayAt = t.after(24);
        t.click(surface, "settings-notification-popup-display-DP-1");
        t.advance("select-dp1", 140);

        // Select Top-right on the 3x2 anchor grid
        const patchTopRightAt = t.after(12);
        const updateTopRightAt = t.after(24);
        t.click(surface, "settings-notification-popup-position-top-right");
        t.capture(surface, "notif-top-right", 160);

        // Toggle Follow clock back on
        const patchClockAt = t.after(12);
        const updateClockAt = t.after(24);
        t.click(surface, "settings-notification-popup-position-clock");
        t.advance("follow-clock-restored", 120);

        // Switch fullscreen policy to Critical only (second immediate click guarded while in-flight)
        const patchFullscreenAt = t.after(80);
        const updateFullscreenAt = t.after(95);
        t.click(surface, "settings-notification-popup-fullscreen-critical");
        t.advance("double-click-gap", 15);
        t.click(surface, "settings-notification-popup-fullscreen-critical");
        t.advance("fullscreen-settled", 120);

        // Toggle Do Not Disturb
        const dndAt = t.after(12);
        const dndTopicAt = t.after(24);
        t.click(surface, "settings-privacy-dnd");
        t.advance("dnd-settled", 100);

        // Edit retention via numeric input: out-of-range resets without patching, valid 150 + Enter commits
        t.click(surface, "settings-privacy-notifications-max-input");
        t.key(surface, "End");
        t.key(surface, "Backspace");
        t.key(surface, "Backspace");
        t.key(surface, "Backspace");
        t.text(surface, "999");
        t.key(surface, "Enter");
        t.advance("invalid-max-reset", 30);
        t.key(surface, "End");
        t.key(surface, "Backspace");
        t.key(surface, "Backspace");
        t.key(surface, "Backspace");
        t.text(surface, "150");
        const patchMaxAt = t.after(12);
        const updateMaxAt = t.after(24);
        t.key(surface, "Enter");
        t.capture(surface, "notif-updated", 160);

        const notifHistory = [makeNotification(1), makeNotification(2)];

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-d1-notif",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "desktop.notifications": makeNotificationsTopic([], notifHistory),
              settings: initialNotifs,
            },
            topicUpdates: [
              {
                atMs: updateDisplayAt,
                topic: "settings",
                revision: 2,
                data: makeSettings({
                  theme: { motion_scheme: "reduced" },
                  notifications: {
                    output: "DP-1",
                    position: "clock",
                    show_over_fullscreen: "none",
                    persist_history: true,
                    max_entries: 100,
                  },
                }),
              },
              {
                atMs: updateTopRightAt,
                topic: "settings",
                revision: 3,
                data: makeSettings({
                  theme: { motion_scheme: "reduced" },
                  notifications: {
                    output: "DP-1",
                    position: "top-right",
                    show_over_fullscreen: "none",
                    persist_history: true,
                    max_entries: 100,
                  },
                }),
              },
              {
                atMs: updateClockAt,
                topic: "settings",
                revision: 4,
                data: makeSettings({
                  theme: { motion_scheme: "reduced" },
                  notifications: {
                    output: "DP-1",
                    position: "clock",
                    show_over_fullscreen: "none",
                    persist_history: true,
                    max_entries: 100,
                  },
                }),
              },
              {
                atMs: updateFullscreenAt,
                topic: "settings",
                revision: 5,
                data: makeSettings({
                  theme: { motion_scheme: "reduced" },
                  notifications: {
                    output: "DP-1",
                    position: "clock",
                    show_over_fullscreen: "critical",
                    persist_history: true,
                    max_entries: 100,
                  },
                }),
              },
              {
                atMs: dndTopicAt,
                topic: "desktop.notifications",
                revision: 2,
                data: makeNotificationsTopic([], notifHistory, { dnd: true }),
              },
              {
                atMs: updateMaxAt,
                topic: "settings",
                revision: 6,
                data: makeSettings({
                  theme: { motion_scheme: "reduced" },
                  notifications: {
                    output: "DP-1",
                    position: "clock",
                    show_over_fullscreen: "critical",
                    persist_history: true,
                    max_entries: 150,
                  },
                }),
              },
            ],
            commands: [
              {
                socket: "host",
                name: "settings.patch",
                payload: { notifications: { output: "DP-1" } },
                atMs: patchDisplayAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { notifications: { position: "top-right" } },
                atMs: patchTopRightAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { notifications: { position: "clock" } },
                atMs: patchClockAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { notifications: { show_over_fullscreen: "critical" } },
                atMs: patchFullscreenAt,
              },
              {
                socket: "public",
                name: "notifications.set-dnd",
                payload: { dnd: true },
                atMs: dndAt,
              },
              {
                socket: "host",
                name: "settings.patch",
                payload: { notifications: { max_entries: 150 } },
                atMs: patchMaxAt,
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 4, 0);

        const cap = (id: string) => readCapture(out, surface, id);

        const initial = cap("notif-initial");
        expectNodes(initial.tree, [
          "settings-notification-popup-display",
          "settings-notification-popup-display-warning",
          "settings-notification-position-grid",
          "settings-notification-popup-position-clock",
          "settings-notification-popup-position-top-left",
          "settings-notification-popup-position-top-center",
          "settings-notification-popup-position-top-right",
          "settings-notification-popup-position-bottom-left",
          "settings-notification-popup-position-bottom-center",
          "settings-notification-popup-position-bottom-right",
          "settings-privacy-dnd",
          "settings-privacy-notifications-retention",
          "settings-privacy-notifications-max-25",
          "settings-privacy-notifications-max-500",
          "settings-privacy-notifications-max-input",
        ]);
        expect(treeNode(initial.tree, "settings-notification-popup-display").text).toBe(
          "HDMI-A-1 (disconnected)",
        );
        expect(treeNode(initial.tree, "settings-notification-popup-display-warning").text).toBe(
          "Using the active display until it reconnects",
        );

        // Verify Popup display trigger icons (leading desktop + trailing chevron) stay vertically centered
        const assertDisplayTriggerIconsCentered = (tree: PreviewTree) => {
          const trigger = treeNode(tree, "settings-notification-popup-display");
          const triggerBounds = trigger.boundsLogical!;
          const triggerCenterY = triggerBounds.y + triggerBounds.height / 2;
          const byParent = new Map<string, PreviewTreeNode[]>();
          for (const node of tree.nodes) {
            if (!node.parent) continue;
            const siblings = byParent.get(node.parent) ?? [];
            siblings.push(node);
            byParent.set(node.parent, siblings);
          }
          const vectors: PreviewTreeNode[] = [];
          const stack = [trigger.token!];
          while (stack.length > 0) {
            for (const child of byParent.get(stack.pop()!) ?? []) {
              if (child.kind === "vector") vectors.push(child);
              if (child.token) stack.push(child.token);
            }
          }
          expect(vectors.length).toBe(2);
          for (const vector of vectors) {
            const bounds = vector.boundsLogical!;
            expect(Math.abs(bounds.y + bounds.height / 2 - triggerCenterY)).toBeLessThanOrEqual(
              0.5,
            );
            const parent = tree.nodes.find((node) => node.token === vector.parent)!;
            const parentBounds = parent.boundsLogical!;
            expect(
              Math.abs(parentBounds.y + parentBounds.height / 2 - triggerCenterY),
            ).toBeLessThanOrEqual(0.5);
          }
          const trailingChevron = vectors.reduce((rightmost, node) =>
            node.boundsLogical!.x > rightmost.boundsLogical!.x ? node : rightmost,
          );
          const chevronWrapper = tree.nodes.find((node) => node.token === trailingChevron.parent)!;
          expect(chevronWrapper.boundsLogical!.height).toBe(trailingChevron.boundsLogical!.height);
        };
        assertDisplayTriggerIconsCentered(initial.tree);
        assertDisplayTriggerIconsCentered(cap("notif-display-open").tree);

        // Verify 3x2 visual anchor grid geometry
        const tl = treeNode(
          initial.tree,
          "settings-notification-popup-position-top-left",
        ).boundsLogical!;
        const tc = treeNode(
          initial.tree,
          "settings-notification-popup-position-top-center",
        ).boundsLogical!;
        const tr = treeNode(
          initial.tree,
          "settings-notification-popup-position-top-right",
        ).boundsLogical!;
        const bl = treeNode(
          initial.tree,
          "settings-notification-popup-position-bottom-left",
        ).boundsLogical!;
        const bc = treeNode(
          initial.tree,
          "settings-notification-popup-position-bottom-center",
        ).boundsLogical!;
        const br = treeNode(
          initial.tree,
          "settings-notification-popup-position-bottom-right",
        ).boundsLogical!;
        expect(Math.abs(tl.y - tc.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(tc.y - tr.y)).toBeLessThanOrEqual(2);
        expect(tl.x + tl.width).toBeLessThanOrEqual(tc.x);
        expect(tc.x + tc.width).toBeLessThanOrEqual(tr.x);
        expect(Math.abs(bl.y - bc.y)).toBeLessThanOrEqual(2);
        expect(Math.abs(bc.y - br.y)).toBeLessThanOrEqual(2);
        expect(bl.x + bl.width).toBeLessThanOrEqual(bc.x);
        expect(bc.x + bc.width).toBeLessThanOrEqual(br.x);
        expect(bl.y).toBeGreaterThanOrEqual(tl.y + tl.height);

        // Verify 2-row retention block (controls sit below block top / row 1 header)
        const retentionBlock = treeNode(
          initial.tree,
          "settings-privacy-notifications-retention",
        ).boundsLogical!;
        const preset25 = treeNode(
          initial.tree,
          "settings-privacy-notifications-max-25",
        ).boundsLogical!;
        const maxInput = treeNode(
          initial.tree,
          "settings-privacy-notifications-max-input",
        ).boundsLogical!;
        expect(preset25.y).toBeGreaterThan(retentionBlock.y + 14);
        expect(Math.abs(preset25.y - maxInput.y)).toBeLessThanOrEqual(2);
        assertMinHitTargets(initial.tree, "notif-initial");

        const topRight = cap("notif-top-right");
        expect(hasNode(topRight.tree, "settings-notification-popup-display-warning")).toBe(false);
        expect(treeNode(topRight.tree, "settings-notification-popup-display").text).toBe("DP-1");
        // Rendered active highlight visibly shifts from Follow clock to Top-right
        expect(
          diffNode(initial, topRight, "settings-notification-popup-position-top-right"),
        ).toBeGreaterThan(20);
        expect(
          diffNode(initial, topRight, "settings-notification-popup-position-clock"),
        ).toBeGreaterThan(20);

        const updated = cap("notif-updated");
        // Toggling Follow clock back visibly restores Follow clock and clears Top-right
        expect(
          diffNode(topRight, updated, "settings-notification-popup-position-clock"),
        ).toBeGreaterThan(20);
        expect(
          diffNode(topRight, updated, "settings-notification-popup-position-top-right"),
        ).toBeGreaterThan(20);
        expect(treeNode(updated.tree, "settings-privacy-notifications-count").text).toBe(
          "2 / 150 kept",
        );
        assertMinHitTargets(updated.tree, "notif-updated");
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "ClipboardPane renders truthful 2-card layout without fabricated byte totals and separates Clear unpinned from Clear all",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-d1-clip-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const surface = "settings-window";
        const entries = [
          makeClipboardEntry(1, "Pinned token", { pinned: true }),
          makeClipboardEntry(2, "Pinned command", { pinned: true }),
          makeClipboardEntry(3, "Recent snippet"),
          makeClipboardEntry(4, "Another snippet"),
          makeClipboardEntry(5, "Scratch note"),
        ];

        const t = createVirtualTimeline();
        t.boot([dp1]);

        t.control(
          ["settings", "clipboard"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"clipboard"}',
        );
        t.capture(surface, "clip-no-keyring", 240);

        const encryptedUpdateAt = t.after(15);
        t.capture(surface, "clip-encrypted", 120);

        const clearUnpinnedAt = t.after(12);
        t.click(surface, "settings-privacy-clipboard-clear-unpinned");
        t.advance("after-clear-unpinned", 60);

        const clearAllAt = t.after(12);
        t.click(surface, "settings-privacy-clipboard-clear-all");
        t.advance("after-clear-all", 60);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-d1-clip",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
              clipboard: makeClipboardTopic(entries, {
                persistence: {
                  mode: "memory_only",
                  reason: "Secret Service unavailable on session bus",
                },
              }),
            },
            topicUpdates: [
              {
                atMs: encryptedUpdateAt,
                topic: "clipboard",
                revision: 2,
                data: makeClipboardTopic(entries, {
                  persistence: { mode: "encrypted" },
                }),
              },
            ],
            commands: [
              {
                socket: "public",
                name: "clipboard.clear",
                payload: { include_pinned: false },
                atMs: clearUnpinnedAt,
              },
              {
                socket: "public",
                name: "clipboard.clear",
                payload: { include_pinned: true },
                atMs: clearAllAt,
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 2, 0);

        const cap = (id: string) => readCapture(out, surface, id);

        const noKeyring = cap("clip-no-keyring");
        expectNodes(noKeyring.tree, [
          "settings-privacy-clipboard-card",
          "settings-privacy-clipboard-protection-card",
          "settings-privacy-clipboard-status",
          "settings-privacy-clipboard-count",
          "settings-privacy-clipboard-retention",
          "settings-privacy-clipboard-maintenance-summary",
          "settings-privacy-clipboard-clear-unpinned",
          "settings-privacy-clipboard-clear-all",
        ]);

        // Two distinct vertically stacked cards
        const card1 = treeNode(noKeyring.tree, "settings-privacy-clipboard-card").boundsLogical!;
        const card2 = treeNode(
          noKeyring.tree,
          "settings-privacy-clipboard-protection-card",
        ).boundsLogical!;
        expect(card2.y).toBeGreaterThanOrEqual(card1.y + card1.height);

        // Truthful Secret Service unavailable badge (must NOT claim Encrypted)
        expect(treeNode(noKeyring.tree, "settings-privacy-clipboard-status").text).toBe(
          "Memory only · No keyring",
        );
        expect(hasText(noKeyring.tree, "Encrypted · Keyring")).toBe(false);
        expect(treeNode(noKeyring.tree, "settings-privacy-clipboard-count").text).toBe(
          "5 / 100 kept",
        );
        expect(
          treeNode(noKeyring.tree, "settings-privacy-clipboard-maintenance-summary").text,
        ).toBe("3 unpinned · 2 pinned");
        // Never fabricate byte totals
        const allText = noKeyring.tree.nodes.map((n) => n.text ?? "").join(" ");
        expect(allText).not.toMatch(/\b\d+(?:\.\d+)?\s*(?:KB|MB|GB|KiB|MiB)\b/i);
        assertMinHitTargets(noKeyring.tree, "clip-no-keyring");

        // When Secret Service encryption is active, badge truthfully reports Encrypted
        const encrypted = cap("clip-encrypted");
        expect(treeNode(encrypted.tree, "settings-privacy-clipboard-status").text).toBe(
          "Encrypted · Keyring",
        );
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Reopening a plugin detail keeps its Discover page as the Back destination",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-plugin-resume-");
      try {
        const surface = "settings-window";
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);
        const plugins = makeSamplePluginsTopicSnapshot({
          plugins: [],
          counts: { total: 0, enabled: 0, approved: 0, pending_approval: 0, revoked: 0 },
        });
        const item = {
          id: "acme/weather",
          name: "Weather Strip",
          category: "widgets",
          latest_version: "1.2.0",
          installed: null,
        };
        const list = {
          name: "plugins.catalog.list",
          payload: { query: "", offset: 0, limit: 30 },
          result: { data: { total: 1, offset: 0, limit: 30, items: [item] } },
        };
        const detail = {
          name: "plugins.catalog.detail",
          payload: { id: item.id },
          result: { data: { ...item, offerings: [] } },
        };
        const openAt = t.nowMs;
        t.control(
          ["settings", "plugins"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"plugins"}',
        );
        t.advance("installed", 240);
        t.click(surface, "plugins-mode-discover");
        t.advance("discover", 240);
        const detailAt = t.after(10);
        t.click(surface, "plugin-card-action-acme/weather");
        t.advance("detail", 240);
        const closeAt = t.after(10);
        t.control(["settings", "close"], '{"settingsWindowOpen":false}');
        t.advance("closed", 180);
        const reopenAt = t.nowMs;
        t.control(["settings"], '{"settingsWindowOpen":true,"settingsWindowTab":"plugins"}');
        t.capture(surface, "resumed-detail", 240);
        t.click(surface, "plugin-detail-back");
        t.capture(surface, "back-to-discover", 240);
        const finalCloseAt = t.after(10);
        t.click(surface, "settings-window-close");
        t.advance("closed-again", 180);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-plugin-resume",
          {
            publicTopicSubscriptions: [
              { topic: "plugins", id: 26, atMs: openAt + 10, data: plugins },
              { topic: "plugins", id: 31, atMs: reopenAt + 10, data: plugins },
            ],
            publicTopicUnsubscribes: [
              { topic: "plugins", id: 30, atMs: closeAt },
              { topic: "plugins", id: 35, atMs: finalCloseAt },
            ],
            commands: [
              { ...list, id: 27, atMs: openAt + 15 },
              { ...list, id: 28, atMs: openAt + 20 },
              { ...detail, id: 29, atMs: detailAt },
              { ...list, id: 32, atMs: reopenAt + 15 },
              { ...list, id: 33, atMs: reopenAt + 20 },
              { ...detail, id: 34, atMs: reopenAt + 25 },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 2, 0);
        const resumed = readCapture(out, surface, "resumed-detail").tree;
        expectNodes(resumed, ["plugin-detail-view"]);
        expect(hasText(resumed, item.name)).toBe(true);
        expectNodes(readCapture(out, surface, "back-to-discover").tree, [
          "plugins-cat-all",
          "plugin-card-acme/weather",
        ]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Settings closes from every sub-view and resumes the last one unless a tab is requested",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-d1-close-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const surface = "settings-window";

        const t = createVirtualTimeline();
        t.boot([dp1]);

        // 1. Top-level Appearance header
        const wpList1At = t.after(15);
        t.control(["settings"], '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}');
        t.capture(surface, "header-top-level", 240);

        // 2. WallpaperLibraryView sub-view (returning to Appearance reuses cached catalog)
        const wpList2At = t.after(15);
        t.click(surface, "settings-wp-browse");
        t.capture(surface, "subview-wallpaper", 240);
        t.click(surface, "wp-library-back");
        const themeBackAt = t.after(15);
        t.advance("back-from-wp", 160);

        // 3. BarLayoutEditorView sub-view
        t.click(surface, "settings-nav-bar");
        t.advance("on-bar-tab", 180);
        t.click(surface, "settings-customize-bar");
        t.capture(surface, "subview-bar-layout", 240);
        t.click(surface, "settings-bar-layout-back");
        t.advance("back-from-bar-layout", 180);

        // 4. TrayRulesView sub-view
        t.click(surface, "settings-bar-tray-configure");
        t.capture(surface, "subview-tray", 240);
        t.click(surface, "settings-tray-rules-back");
        t.advance("back-from-tray", 180);

        // 5. PluginWidgetsView sub-view + click Close settings to close entire window
        t.click(surface, "settings-bar-plugins-configure");
        t.capture(surface, "subview-plugin-widgets", 240);
        t.click(surface, "settings-window-close");
        t.advance("closed-from-subview", 180);
        t.control(["settings", "open"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
        t.capture(surface, "resumed-plugin-widgets", 240);
        t.control(["settings", "bar"], '{"settingsWindowOpen":true,"settingsWindowTab":"bar"}');
        t.capture(surface, "explicit-bar", 240);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-d1-close",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
            },
            commands: [
              {
                socket: "public",
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: wpList1At,
                result: { data: { items: [], total: 0 } },
              },
              emptyThemeList(wpList1At),
              {
                socket: "public",
                name: "wallpaper.list",
                payload: {},
                atMs: wpList2At,
                result: { data: { items: [], total: 0 } },
              },
              emptyThemeList(themeBackAt),
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 7, 0);

        const cap = (id: string) => readCapture(out, surface, id);
        for (const [captureId, subviewNode] of [
          ["header-top-level", "settings-content-pane"],
          ["subview-wallpaper", "settings-wallpaper-library"],
          ["subview-bar-layout", "settings-bar-layout-view"],
          ["subview-tray", "settings-tray-rules-view"],
          ["subview-plugin-widgets", "settings-bar-plugins-view"],
          ["resumed-plugin-widgets", "settings-bar-plugins-view"],
          ["explicit-bar", "settings-bar-pane"],
        ] as const) {
          const captured = cap(captureId);
          expectNodes(captured.tree, [subviewNode, "settings-window-close"]);
          const closeBtn = treeNode(captured.tree, "settings-window-close");
          expect(closeBtn.name).toBe("Close settings");
          expect(closeBtn.boundsLogical!.width).toBe(32);
          expect(closeBtn.boundsLogical!.height).toBe(32);
          expect(closeBtn.boundsLogical!.x).toBeGreaterThan(750);
          assertMinHitTargets(captured.tree, captureId);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Quick Settings resumes tabs and subpages while the wallpaper tile always opens the library",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-wp-route-");
      try {
        const surface = "settings-window";
        const quickSettings = "panel-quick-settings";
        const bar = "bar-dp-1";
        const items = makeWallpaperCatalog(["Aurora.png", "Evening.png"]);
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);

        t.click(bar, "bar-quick-settings");
        t.advance("quick-settings-ready", 240);
        t.click(quickSettings, "qs-tile-wallpaper");
        const listAt = t.after(15);
        t.capture(surface, "direct-library", 240);
        t.click(surface, "wp-library-slideshow");
        t.advance("custom-options-ready", 220);
        t.key(surface, "Tab");
        t.capture(surface, "custom-interval");
        t.click(surface, "wp-lib-slide-0");
        const disableAt = t.after(15);
        const disabledAt = t.after(25);
        t.advance("slideshow-disabled", 220);
        t.click(surface, "wp-library-slideshow");
        t.advance("preset-options-ready", 220);
        t.key(surface, "Tab");
        t.capture(surface, "off-interval");

        t.click(surface, "wp-library-filter");
        t.text(surface, "Aurora");
        t.capture(surface, "filtered-library", 120);
        t.click(surface, "wp-library-back");
        const themeListAt = t.after(15);
        t.capture(surface, "back-to-appearance", 240);
        t.click(surface, "settings-nav-bar");
        t.advance("bar-pane-ready", 240);
        t.click(surface, "settings-window-close");
        t.settle();
        t.click(bar, "bar-quick-settings");
        t.advance("quick-settings-ready-for-bar", 240);
        t.click(quickSettings, "qs-open-settings");
        t.capture(surface, "gear-reopened-bar", 240);

        t.click(bar, "bar-quick-settings");
        t.advance("quick-settings-ready-again", 240);
        t.click(quickSettings, "qs-tile-wallpaper");
        t.capture(surface, "retargeted-library", 240);

        t.click(bar, "bar-quick-settings");
        t.advance("quick-settings-ready-for-gear", 240);
        t.click(quickSettings, "qs-open-settings");
        t.capture(surface, "gear-kept-library", 240);

        t.click(surface, "settings-window-close");
        t.settle();
        const fixedSeedAt = t.after(15);
        t.click(bar, "bar-quick-settings");
        t.advance("quick-settings-ready-after-close", 240);
        t.click(quickSettings, "qs-open-settings");
        t.capture(surface, "gear-reopened-library", 240);
        t.click(surface, "wp-library-back");
        const themeReopenAt = t.after(15);
        t.capture(surface, "back-after-reopen", 240);

        const config = (slideshow_seconds: number, seed_color: string | null = null) =>
          makeSettings({ theme: { seed_color }, wallpaper: { slideshow_seconds } });
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-wallpaper-route",
          {
            initialTopics: {
              settings: config(300),
              wallpaper: makeWallpaperTopic(null, items.length),
            },
            topicUpdates: [
              { topic: "settings", data: config(0), atMs: disabledAt, revision: 2 },
              { topic: "settings", data: config(0, "#1976D2"), atMs: fixedSeedAt, revision: 3 },
            ],
            commands: [
              {
                name: "wallpaper.list",
                payload: {},
                atMs: listAt,
                result: { data: { items, total: items.length } },
              },
              emptyThemeList(themeListAt),
              emptyThemeList(themeReopenAt),
              {
                socket: "host",
                name: "settings.patch",
                payload: { wallpaper: { slideshow_seconds: 0 } },
                atMs: disableAt,
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 10, 0);
        const tree = (id: string) => readCapture(out, surface, id).tree;
        expectNodes(tree("gear-reopened-bar"), ["settings-bar-pane"]);
        for (const id of [
          "direct-library",
          "retargeted-library",
          "gear-kept-library",
          "gear-reopened-library",
        ]) {
          const library = tree(id);
          expectNodes(library, [
            "settings-wallpaper-library",
            "wp-lib-item-wp-1",
            "wp-library-clear",
          ]);
          expect(hasNode(library, "settings-appearance-pane")).toBe(false);
          expect(hasText(library, "Showing 2 of 2")).toBe(false);
        }
        const custom = tree("custom-interval");
        const customOption = treeNode(custom, "wp-lib-slide-custom");
        expect(customOption.state?.focused).toBe(true);
        expect(customOption.text).toBe("5m");
        const off = tree("off-interval");
        expect(hasNode(off, "wp-lib-slide-custom")).toBe(false);
        expect(treeNode(off, "wp-lib-slide-0").state?.focused).toBe(true);

        const filtered = tree("filtered-library");
        expect(hasText(filtered, "Showing 1 of 2")).toBe(true);
        expect(hasNode(filtered, "wp-lib-item-wp-2")).toBe(false);

        for (const id of ["back-to-appearance", "back-after-reopen"]) {
          const appearance = tree(id);
          expectNodes(appearance, ["settings-appearance-pane", "settings-backend-toggle"]);
          expect(hasNode(appearance, "settings-wallpaper-library")).toBe(false);
          expect(
            appearance.nodes.filter((node) => node.role === "button" && node.text === "Reapply"),
          ).toHaveLength(1);
          expect(appearance.nodes.some((node) => node.text?.startsWith("Backend:"))).toBe(false);
        }
        const noFixedSeed = tree("back-to-appearance");
        expect(hasText(noFixedSeed, "Wallpaper sync on")).toBe(true);
        expect(hasText(noFixedSeed, "Use wallpaper")).toBe(false);
        expect(hasText(tree("back-after-reopen"), "Use wallpaper")).toBe(true);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Wallpaper previews load without empty-state flash, spring remounts, or cover double-decode across Appearance and WallpaperLibraryView",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-wp-flash-");
      try {
        const runtimeDir = "/zgui-preview-only/runtime";
        const filesBase64: Record<string, string> = {};
        const items = Array.from({ length: 8 }, (_, idx) => {
          const id = `wp-${idx + 1}`;
          const path = `${runtimeDir}/z-shell/media/wallpapers/thumb-${id}.png`;
          filesBase64[`file://${path}`] = Buffer.from(
            makeSolidPngBytes(320, 180, 230, 50 + idx * 15, 50),
          ).toString("base64");
          return {
            id,
            name: `Wallpaper ${idx + 1}`,
            source_path: `/wallpapers/${id}.png`,
            width: 1920,
            height: 1080,
            thumbnail: { kind: "runtime_path" as const, path, mime: "image/png", revision: 1 },
          };
        });

        const surface = "settings-window";
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1280, 720)]);

        const openAt = t.nowMs;
        const appListAt = t.after(5);
        t.control(
          ["settings", "appearance"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"appearance"}',
        );
        t.capture(surface, "appearance-loaded", 200);

        const setAt = t.after(5);
        t.click(surface, "settings-wp-wp-2");
        t.advance("after-select", 50);

        const browseAt = t.nowMs;
        const libListAt = t.after(15);
        t.click(surface, "settings-wp-browse");
        t.capture(surface, "library-loaded", 450);

        const backAt = t.nowMs;
        t.click(surface, "wp-library-back");
        t.capture(surface, "back-loaded", 450);

        t.click(surface, "settings-nav-idle");
        t.advance("on-idle", 350);
        const tabBackAt = t.nowMs;
        t.click(surface, "settings-nav-appearance");
        t.capture(surface, "tab-back-loaded", 450);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-wp-preview-stability",
          {
            initialTopics: {
              wallpaper: makeWallpaperTopic(items[0]!.source_path, items.length, {
                current: {
                  source_path: items[0]!.source_path,
                  media: items[0]!.thumbnail,
                  width: 1920,
                  height: 1080,
                  fit: "cover",
                },
              }),
            },
            topicUpdates: [
              {
                topic: "wallpaper",
                atMs: setAt + 2,
                revision: 2,
                data: makeWallpaperTopic(items[1]!.source_path, items.length, {
                  current: {
                    source_path: items[1]!.source_path,
                    media: items[1]!.thumbnail,
                    width: 1920,
                    height: 1080,
                    fit: "cover",
                  },
                }),
              },
            ],
            commands: [
              {
                socket: "public",
                name: "wallpaper.list",
                payload: { offset: 0, limit: 16 },
                atMs: appListAt,
                result: { data: { items, total: items.length } },
              },
              emptyThemeList(appListAt),
              {
                socket: "public",
                name: "wallpaper.set",
                payload: { path: items[1]!.source_path, output: null, fit: "cover" },
                atMs: setAt,
                result: { data: {} },
              },
              {
                socket: "public",
                name: "wallpaper.list",
                payload: {},
                atMs: libListAt,
                result: { data: { items, total: items.length } },
              },
              emptyThemeList(backAt + 15),
              emptyThemeList(tabBackAt + 15),
            ],
            images: { filesBase64 },
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 4, 0);

        type EvidenceFrame = {
          readonly surface: string;
          readonly validationFrame: { readonly timeUs: number };
          readonly resources?: {
            readonly resources?: readonly {
              readonly source?: string;
              readonly attachedVariant?: number | null;
            }[];
          };
        };

        const evidenceDir = join(out, "evidence");
        const settingsFrames = readdirSync(evidenceDir)
          .filter((name) => name.endsWith(".frame.json"))
          .sort()
          .map((file) => {
            const frame = JSON.parse(
              readFileSync(join(evidenceDir, file), "utf8"),
            ) as EvidenceFrame;
            if (frame.surface !== surface) return null;
            const tree = JSON.parse(
              readFileSync(join(evidenceDir, file.replace(".frame.json", ".tree.json")), "utf8"),
            ) as PreviewTree;
            return { frame, tree };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        // 1. Direct open: no empty-state flash, no vertical layout jump, no intermediate 128px cover decode.
        const openFrames = settingsFrames.filter(
          ({ frame }) =>
            frame.validationFrame.timeUs >= openAt * 1000 &&
            frame.validationFrame.timeUs < setAt * 1000,
        );
        expect(openFrames.length).toBeGreaterThan(0);
        const seedYs = new Set<number>();
        const wp1Attached = new Set<number>();
        for (const { frame, tree } of openFrames) {
          expect(hasText(tree, "No wallpapers indexed")).toBe(false);
          const seedNode = tree.nodes.find((node) => node.text === "Color seed");
          if (seedNode?.boundsLogical) seedYs.add(Math.round(seedNode.boundsLogical.y));
          for (const res of frame.resources?.resources ?? []) {
            if (String(res.source ?? "").includes("wp-1") && res.attachedVariant != null) {
              wp1Attached.add(res.attachedVariant);
            }
          }
        }
        expect(seedYs.size).toBe(1);
        expect([...wp1Attached]).toEqual([256]);

        // 2. Browse folder -> WallpaperLibraryView under standard motion: tiles present on every frame, single mount.
        const libraryFrames = settingsFrames.filter(
          ({ frame }) =>
            frame.validationFrame.timeUs >= browseAt * 1000 &&
            frame.validationFrame.timeUs < backAt * 1000,
        );
        const libTokens = new Set<string>();
        for (const { tree } of libraryFrames) {
          expect(hasNode(tree, "wp-library-empty")).toBe(false);
          if (hasNode(tree, "settings-wallpaper-library")) {
            libTokens.add(treeNode(tree, "wp-lib-item-wp-1").token);
          }
        }
        expect(libTokens.size).toBe(1);

        // 3. Back -> AppearancePane under standard motion: cached tiles present on every frame, single mount.
        const backFrames = settingsFrames.filter(
          ({ frame }) =>
            frame.validationFrame.timeUs >= backAt * 1000 &&
            frame.validationFrame.timeUs < tabBackAt * 1000,
        );
        const backTokens = new Set<string>();
        for (const { tree } of backFrames) {
          if (hasNode(tree, "settings-appearance-pane")) {
            backTokens.add(treeNode(tree, "settings-wp-wp-1").token);
          }
        }
        expect(backTokens.size).toBe(1);

        // 4. Tab switch Idle -> Appearance under standard motion: cached tiles present on every frame, single mount.
        const tabFrames = settingsFrames.filter(
          ({ frame }) => frame.validationFrame.timeUs >= tabBackAt * 1000,
        );
        const tabTokens = new Set<string>();
        for (const { tree } of tabFrames) {
          if (hasNode(tree, "settings-appearance-pane")) {
            tabTokens.add(treeNode(tree, "settings-wp-wp-1").token);
          }
        }
        expect(tabTokens.size).toBe(1);

        // 5. Final pixel & 1:1 probe/decode check (no redundant cover decodes).
        const libCap = readCapture(out, surface, "library-loaded");
        const tileBounds = treeNode(libCap.tree, "wp-lib-item-wp-1").boundsDevice!;
        const sample = pixel(
          libCap.image,
          Math.round(tileBounds.x + tileBounds.width / 2),
          Math.round(tileBounds.y + tileBounds.height / 2),
        );
        expect(sample[0]).toBeGreaterThan(200);
        expect(sample[1]).toBeLessThan(80);
        expect(sample[2]).toBeLessThan(80);

        const metrics = JSON.parse(readFileSync(join(out, "metrics.json"), "utf8")) as {
          readonly workCounts?: {
            readonly imageProbesKicked?: number;
            readonly imageDecodesKicked?: number;
          };
        };
        expect(metrics.workCounts?.imageDecodesKicked).toBe(metrics.workCounts?.imageProbesKicked);
      } finally {
        cleanup();
      }
    },
    30_000,
  );
});
