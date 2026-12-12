import { describe, expect } from "bun:test";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildShellApplication, composePlugins } from "@z-shell/composer";
import {
  makeImeTopic,
  makeMonitor,
  makeOutput,
  makeOutputsTopic,
  makeSampleTelemetrySnapshot,
  makeSettings,
  makeTrayItem,
  makeWorkspacesTopic,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  previewSurfaces,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

function resolveCliBin(): string {
  const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(meta.exitCode, meta.stderr.toString()).toBe(0);
  const { target_directory } = JSON.parse(meta.stdout.toString()) as { target_directory: string };
  const cliBin = join(target_directory, "debug", "z-shell");
  if (!existsSync(cliBin)) throw new Error(`Missing ${cliBin}; run 'cargo build --bins' first`);
  return cliBin;
}

describe("first-party plugins headless preview", () => {
  previewTest(
    "previews composed first-party plugins, including quota density during a live output resize",
    async () => {
      const cliBin = resolveCliBin();
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-first-party-plugins-");
      try {
        const [configDir, stateDir] = [join(workspace, "config"), join(workspace, "state")];
        const runCli = (args: string[]) => {
          const res = Bun.spawnSync(
            [cliBin, "--config-dir", configDir, "--state-dir", stateDir, "--json", ...args],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(res.exitCode, `${args.join(" ")}: ${res.stderr.toString()}`).toBe(0);
        };
        for (const name of ["ai-usage", "niri", "theme-bridges"] as const) {
          runCli(["plugin", "add", "--path", join(repoRoot, "plugins", name)]);
          for (const action of ["audit", "approve", "enable"] as const)
            runCli(["plugin", action, `z-shell/${name}`]);
        }

        const stagedShellDir = join(workspace, "shell");
        mkdirSync(stagedShellDir, { recursive: true });
        for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
          cpSync(join(shellDir, entry), join(stagedShellDir, entry), { recursive: true });
        }
        symlinkSync(join(repoRoot, "node_modules"), join(stagedShellDir, "node_modules"), "dir");

        const entryInstances = (
          [
            ["ai-usage", "bar-quota", "ai-quota-widget"],
            ["ai-usage", "panel", "ai-quota-panel"],
            ["ai-usage", "settings", "ai-usage-settings"],
            ["niri", "overview", "niri-overview"],
            ["niri", "settings", "z-shell-niri-settings"],
            ["theme-bridges", "bridges", "theme-bridges-settings"],
          ] as const
        ).map(([p, e, instanceId]) => ({
          pluginId: `z-shell/${p}`,
          entryId: `z-shell/${p}:${e}`,
          instanceId,
        }));
        const report = composePlugins({
          registryPath: join(stateDir, "plugins", "registry.json"),
          outDir: join(stagedShellDir, "src", "plugins", "generated"),
          candidateId: "first-party-preview",
          entryInstances,
        });
        expect(report.status).toBe("candidate_published");

        // Drive composed UI entries with fixture topics without spawning external service daemons.
        writeFileSync(
          join(stagedShellDir, "src", "plugins", "composed.ts"),
          `import { entryImports, entryInstances, type ComposedServiceDescriptor } from "./generated/composed-plugins.ts";
export type { ComposedEntryInstanceDescriptor, ComposedServiceDescriptor } from "./generated/composed-plugins.ts";
export type { ComposedPluginBundle } from "./PluginHost.tsx";
export { entryImports, entryInstances };
export const services: readonly ComposedServiceDescriptor[] = [];
export const composedPlugins = { entryImports, services, entryInstances } as const;
export default composedPlugins;
`,
        );

        const staged = await buildShellApplication({ app: "shell", appDirectory: stagedShellDir });
        const monitor = makeMonitor("dp-1", "DP-1", 1440, 900);
        const niriBase = {
          capability: "available",
          resetting: false,
          open: false,
          nativeOverviewOpen: false,
          outputs: [
            {
              name: "DP-1",
              logical: { x: 0, y: 0, width: 1440, height: 900, scale: 1, transform: "Normal" },
              modes: [
                { width: 1440, height: 900, refreshRate: 60000 },
                { width: 1920, height: 1080, refreshRate: 144000 },
              ],
              currentMode: 0,
              customMode: false,
              vrrSupported: false,
              vrrEnabled: false,
            },
          ],
          keyboardLayouts: { names: ["English (US)"], currentIndex: 0 },
          version: "25.05",
          layouts: [
            {
              workspaceId: 1,
              index: 1,
              name: "main",
              output: "DP-1",
              active: true,
              focused: true,
              x: 0,
              y: 0,
              width: 1440,
              height: 900,
              windows: [
                {
                  id: 11,
                  appId: "org.example.editor",
                  title: "Editor",
                  focused: true,
                  urgent: false,
                  floating: false,
                  x: 40,
                  y: 40,
                  width: 640,
                  height: 500,
                },
              ],
            },
            {
              workspaceId: 2,
              index: 2,
              name: null,
              output: "DP-1",
              active: false,
              focused: false,
              x: 0,
              y: 0,
              width: 1440,
              height: 900,
              windows: [],
            },
          ],
          focusedColumn: 1,
          floating: false,
          urgent: false,
          configFailed: false,
          configStatus: "ok",
          includeWired: true,
          kdlLoaded: true,
          configRoot: "/home/hewel/.config/niri/config.kdl",
          includeSnippet: 'include "z-shell/managed.kdl"',
          chromeXrayRuleSupported: true,
          shadowWarnings: [],
          inputBaseline: null,
          bindConflicts: [],
          pendingOutputConfirmation: null,
          outputRestorePending: null,
          lastRollback: null,
          lastError: null,
          config: {},
        };
        const aiUsageData = {
          quotas: [
            {
              provider: "Codex",
              label: "5-hour window",
              usedPercent: 28,
              remainingPercent: 72,
              resetsAt: "2023-11-14T22:00:00Z",
              detail: null,
              status: "ok",
            },
            {
              provider: "Codex",
              label: "Weekly window",
              usedPercent: 40,
              remainingPercent: 60,
              resetsAt: null,
              detail: null,
              status: "ok",
            },
          ],
          resetCredits: [
            {
              provider: "Codex",
              available: 2,
              credits: [
                { title: "Bonus reset 1", expiresAt: "2026-12-31T00:00:00Z" },
                { title: "Bonus reset 2", expiresAt: "2027-01-15T00:00:00Z" },
              ],
            },
          ],
          codexResets: {
            forecastChancePercent: 84,
            latest: { kind: "Rolling", announcedAt: "2026-12-07T00:12:00Z", scheduledFor: null },
            scheduled: { kind: "Weekly", announcedAt: null, scheduledFor: "2026-12-11T06:00:00Z" },
          },
          updatedAt: Date.UTC(2023, 10, 14, 22, 10, 0),
          lastError: null,
          stale: false,
          offlineBlocked: false,
          backoffMs: 0,
        };
        const feedUrl = "https://status.example.test/codex.json";

        const quotaTopic = "plugin.z-shell.ai-usage.quotas";
        const t = createVirtualTimeline();
        t.boot([monitor], 40);
        t.capture("bar-dp-1", "bar-ai-waiting", 100);
        t.capture("bar-dp-1", "bar-ai-depleted", 1500);
        const removalAt = t.after(10);
        const restoredAt = t.after(1100);
        t.capture("bar-dp-1", "bar-ai-widget", 1600);

        // 1. ai-usage bar widget -> panel -> expand & collapse reset credits -> dismiss
        const aiPanelSubAt = t.after(10);
        t.click("bar-dp-1", "plugin-ai-usage-widget");
        t.capture("plugin-panel-ai-quota-panel", "ai-panel-collapsed", 350);
        t.click("plugin-panel-ai-quota-panel", "reset-credits-toggle-Codex");
        t.capture("plugin-panel-ai-quota-panel", "ai-panel-expanded", 300);
        t.click("plugin-panel-ai-quota-panel", "reset-credits-toggle-Codex");
        t.capture("plugin-panel-ai-quota-panel", "ai-panel-recollapsed", 300);
        t.click("bar-dp-1", "plugin-ai-usage-widget");
        t.advance("ai-panel-dismiss", 350);

        const portraitAt = t.after(10);
        const portraitWidth = 1045;
        t.monitors([{ ...monitor, width: portraitWidth }]);
        t.capture("bar-dp-1", "bar-ai-widget-portrait", 500);
        const narrowOutputAt = t.after(10);
        const narrowWidth = 420;
        t.monitors([{ ...monitor, width: narrowWidth }]);
        t.capture("bar-dp-1", "bar-ai-widget-narrow", 300);
        const wideOutputAt = t.after(10);
        t.monitors([monitor]);
        t.capture("bar-dp-1", "bar-ai-widget-wide-again", 300);

        // 2. niri overview layer -> icon-only move action, focus workspace & window -> Escape closes
        const niriOpenAt = t.after(10);
        t.capture("niri-workspaces-dp-1", "niri-overview", 350);
        const wsActAt = t.after(5);
        t.click("niri-workspaces-dp-1", "niri-ws-1");
        const winActAt = t.after(10);
        t.click("niri-workspaces-dp-1", "niri-win-11");
        const winMoveAt = t.after(15);
        t.click("niri-workspaces-dp-1", "niri-win-move-next-11");
        const [escAt, niriCloseAt] = [t.after(20), t.after(30)];
        t.key("niri-workspaces-dp-1", "Escape");
        t.advance("niri-close", 700);
        t.monitors([monitor], "after-niri-close");

        // 3. Settings pages: niri (4 sub-tabs, display pickers, persistent confirmation), ai-usage, theme-bridges -> clean shutdown
        const [niriSetSubAt, niriReadAt] = [t.after(8), t.after(10)];
        t.control(
          ["settings", "z-shell-niri-settings"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"z-shell-niri-settings"}',
        );
        t.capture("settings-window", "niri-settings", 300);

        t.click("settings-window", "niri-tab-displays");
        t.capture("settings-window", "niri-settings-displays", 150);
        t.click("settings-window", "niri-mode-picker");
        t.capture("settings-window", "niri-mode-menu-open", 250);
        t.click("settings-window", "niri-mode-option-1");
        t.advance("niri-mode-picked", 200);

        const niriPendingAt = t.after(10);
        t.advance("niri-pending-arrive", 100);
        t.click("settings-window", "niri-tab-rules");
        t.capture("settings-window", "niri-pending-other-tab", 150);
        const [niriRevertAt, niriClearPendingAt] = [t.after(10), t.after(20)];
        t.click("settings-window", "niri-output-revert");
        t.advance("niri-revert-settle", 100);

        const [aiSetSubAt, aiReadAt] = [t.after(10), t.after(15)];
        t.control(
          ["settings", "ai-usage-settings"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"ai-usage-settings"}',
        );
        t.capture("settings-window", "ai-settings", 300);
        const aiPatchAt = t.after(10);
        t.click("settings-window", "ai-settings-save-url");
        t.capture("settings-window", "ai-settings-saved", 150);

        const [bridgesSubAt, bridgesReadAt] = [t.after(10), t.after(15)];
        t.control(
          ["settings", "theme-bridges-settings"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"theme-bridges-settings"}',
        );
        t.capture("settings-window", "bridges-settings", 300);

        const unsubBridgesAt = t.after(10);
        t.click("settings-window", "settings-window-close");
        t.advance("settings-close", 250);
        const socketCloseAt = t.after(5);
        t.advance("socket-close", 20);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-first-party-plugins",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "wayland.workspaces": makeWorkspacesTopic([{ id: 1, active: true }, { id: 2 }]),
              "desktop.ime": makeImeTopic(),
              "desktop.tray": {
                available: true,
                items: ["music", "chat", "browser", "sync"].map((id) => makeTrayItem(id)),
              },
              "system.telemetry": makeSampleTelemetrySnapshot(),
              settings: makeSettings({
                bar: {
                  layout: {
                    left: ["launcher", "workspaces"],
                    center: ["clock"],
                    right: ["sysmon", "tray", "ime", "system"],
                  },
                  plugins: {
                    left: [],
                    center: [],
                    hidden: [],
                    right: [{ entry: "z-shell/ai-usage:bar-quota", instance: "ai-quota-widget" }],
                  },
                },
              }),
            },
            publicTopicSubscriptions: [
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                id: 26,
                atMs: 25,
                data: niriBase,
              },
              {
                topic: quotaTopic,
                id: 27,
                atMs: 25,
                error: { code: "not_found", message: "Unknown topic" },
              },
              {
                topic: quotaTopic,
                topicInstanceId: 28,
                id: 28,
                atMs: 1100,
                data: {
                  ...aiUsageData,
                  quotas: [
                    { ...aiUsageData.quotas[0]!, remainingPercent: null, usedPercent: null },
                    { ...aiUsageData.quotas[1]!, remainingPercent: 0, usedPercent: 100 },
                  ],
                },
              },
              {
                topic: quotaTopic,
                topicInstanceId: 26,
                id: 29,
                atMs: restoredAt,
                data: aiUsageData,
              },
              {
                topic: quotaTopic,
                topicInstanceId: 26,
                id: 30,
                atMs: aiPanelSubAt,
                data: aiUsageData,
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                id: 35,
                atMs: niriSetSubAt,
                data: niriBase,
              },
              {
                topic: quotaTopic,
                topicInstanceId: 26,
                id: 37,
                atMs: aiSetSubAt,
                data: aiUsageData,
              },
              {
                topic: "plugin.z-shell.theme-bridges.status",
                topicInstanceId: 27,
                id: 38,
                atMs: bridgesSubAt,
                data: {
                  lastThemeRevision: 1,
                  shojiwm: {
                    state: "applied",
                    target: "/run/user/1000/shojiwm.sock",
                    lastRevision: 1,
                    message: null,
                  },
                  zenBrowser: {
                    state: "disabled",
                    target: null,
                    lastRevision: null,
                    message: null,
                  },
                },
              },
            ],
            publicTopicUnsubscribes: [
              { topic: "plugin.z-shell.theme-bridges.status", id: 39, atMs: unsubBridgesAt },
            ],
            extraPublicEvents: [
              {
                kind: "message",
                atMs: removalAt,
                text: JSON.stringify({
                  jsonrpc: "2.0",
                  method: "topic.removed",
                  params: {
                    daemon_instance_id: "preview-daemon",
                    topic_instance_id: 28,
                    topic: quotaTopic,
                  },
                }),
              },
              { kind: "close", atMs: socketCloseAt },
            ],
            topicUpdates: [
              {
                topic: "wayland.outputs",
                atMs: portraitAt,
                revision: 2,
                data: makeOutputsTopic(makeOutput(1, "DP-1", portraitWidth, monitor.height)),
              },
              {
                topic: "wayland.outputs",
                atMs: narrowOutputAt,
                revision: 3,
                data: makeOutputsTopic(makeOutput(1, "DP-1", narrowWidth, monitor.height)),
              },
              {
                topic: "wayland.outputs",
                atMs: wideOutputAt,
                revision: 4,
                data: makeOutputsTopic(makeOutput(1, "DP-1", monitor.width, monitor.height)),
              },
              {
                topic: quotaTopic,
                topicInstanceId: 26,
                atMs: wideOutputAt,
                revision: 2,
                data: {
                  ...aiUsageData,
                  quotas: [
                    { ...aiUsageData.quotas[0]!, usedPercent: 0, remainingPercent: 100 },
                    aiUsageData.quotas[1],
                  ],
                },
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                atMs: niriOpenAt,
                revision: 2,
                data: { ...niriBase, open: true },
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                atMs: niriCloseAt,
                revision: 3,
                data: niriBase,
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                atMs: niriPendingAt,
                revision: 4,
                data: {
                  ...niriBase,
                  pendingOutputConfirmation: {
                    output: "DP-1",
                    expiresAt: Date.now() + 15_000,
                  },
                },
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                atMs: niriClearPendingAt,
                revision: 5,
                data: niriBase,
              },
            ],
            commands: [
              {
                id: 31,
                name: "plugin.z-shell.niri.action",
                payload: { kind: "focus-workspace", id: 1 },
                atMs: wsActAt,
              },
              {
                id: 32,
                name: "plugin.z-shell.niri.action",
                payload: { kind: "focus-window", id: 11 },
                atMs: winActAt,
              },
              {
                id: 33,
                name: "plugin.z-shell.niri.action",
                payload: { kind: "move-window-to-workspace", windowId: 11, workspaceIndex: 2 },
                atMs: winMoveAt,
              },
              {
                id: 34,
                name: "plugin.z-shell.niri.toggle-overview",
                payload: { open: false, mode: "custom" },
                atMs: escAt,
              },
              {
                id: 36,
                name: "plugin.z-shell.niri.cancel-output",
                atMs: niriRevertAt,
              },
              {
                socket: "host",
                name: "settings.get-plugin",
                payload: { plugin_id: "z-shell/niri" },
                atMs: niriReadAt,
                result: { data: { settings: {} } },
              },
              {
                socket: "host",
                name: "settings.get-plugin",
                payload: { plugin_id: "z-shell/ai-usage" },
                atMs: aiReadAt,
                result: {
                  data: {
                    settings: {
                      refresh_seconds: 45,
                      timeout_ms: 5000,
                      codex_resets_url: feedUrl,
                    },
                  },
                },
              },
              {
                socket: "host",
                name: "settings.patch-plugin",
                payload: {
                  plugin_id: "z-shell/ai-usage",
                  settings: { codex_resets_url: feedUrl },
                },
                atMs: aiPatchAt,
                result: {
                  message: "plugin settings updated for z-shell/ai-usage",
                  data: {
                    plugin_id: "z-shell/ai-usage",
                    settings: { codex_resets_url: feedUrl },
                  },
                },
              },
              {
                socket: "host",
                name: "settings.get-plugin",
                payload: { plugin_id: "z-shell/theme-bridges" },
                atMs: bridgesReadAt,
                result: { data: { settings: { enable_shojiwm: true } } },
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(staged.dist, fixture, scenario, out), 17, 0);

        const waiting = readCapture(out, "bar-dp-1", "bar-ai-waiting").tree;
        const depleted = readCapture(out, "bar-dp-1", "bar-ai-depleted").tree;
        const wideBar = readCapture(out, "bar-dp-1", "bar-ai-widget").tree;
        expect(treeNode(waiting, "plugin-ai-usage-widget").text).toBe("");
        expect(treeNode(depleted, "plugin-ai-usage-widget").text).toBe("0%");
        expect(treeNode(waiting, "plugin-ai-usage-widget").token).toBe(
          treeNode(wideBar, "plugin-ai-usage-widget").token,
        );
        const narrowBar = readCapture(out, "bar-dp-1", "bar-ai-widget-narrow").tree;
        const restoredBar = readCapture(out, "bar-dp-1", "bar-ai-widget-wide-again").tree;
        const portrait = readCapture(out, "bar-dp-1", "bar-ai-widget-portrait").tree;
        for (const tree of [wideBar, portrait, narrowBar, restoredBar]) {
          const aiRing = treeNode(tree, "plugin-ai-usage-ring").boundsLogical!;
          const systemRing = treeNode(tree, "bar-sysmon-ring").boundsLogical!;
          expect(aiRing.width).toBeGreaterThan(0);
          expect(aiRing.width).toBe(systemRing.width);
          expect(aiRing.height).toBe(systemRing.height);
          expect(aiRing.y).toBeCloseTo(systemRing.y, 1);
          const clock = treeNode(tree, "bar-clock").boundsLogical!;
          const quota = treeNode(tree, "plugin-ai-usage-widget").boundsLogical!;
          const gauge = treeNode(tree, "bar-sysmon").boundsLogical!;
          const tray = treeNode(tree, "bar-tray").boundsLogical!;
          expect(clock.x + clock.width).toBeLessThan(quota.x);
          expect(quota.x + quota.width).toBeLessThan(gauge.x);
          expect(gauge.x + gauge.width).toBeLessThan(tray.x);
        }
        const wideQuota = treeNode(wideBar, "plugin-ai-usage-widget");
        const narrowQuota = treeNode(narrowBar, "plugin-ai-usage-widget");
        const restoredQuota = treeNode(restoredBar, "plugin-ai-usage-widget");
        expect(hasText(wideBar, "72%") && hasText(wideBar, "· due")).toBe(true);
        expect(hasText(narrowBar, "· due")).toBe(false);
        expect(narrowQuota.name).toBe("AI Usage: 72% · due");
        expect(narrowQuota.boundsLogical!.width).toBeLessThan(wideQuota.boundsLogical!.width);
        expect(narrowQuota.token).toBe(wideQuota.token);
        expect(restoredQuota.token).toBe(wideQuota.token);
        expect(hasText(restoredBar, "100%") && hasText(restoredBar, "· due")).toBe(true);
        expect(restoredQuota.boundsLogical!.width).toBeCloseTo(wideQuota.boundsLogical!.width, 1);
        const aiCol = readCapture(out, "plugin-panel-ai-quota-panel", "ai-panel-collapsed").tree;
        expectNodes(aiCol, [
          "plugin-ai-usage-panel",
          "quota-windows-toggle-Codex",
          "reset-credits-toggle-Codex",
          "ai-usage-codex-resets",
        ]);
        expect(hasNode(aiCol, "reset-credit-list-Codex")).toBe(false);
        expectNodes(readCapture(out, "plugin-panel-ai-quota-panel", "ai-panel-expanded").tree, [
          "reset-credit-list-Codex",
        ]);
        expect(
          hasNode(
            readCapture(out, "plugin-panel-ai-quota-panel", "ai-panel-recollapsed").tree,
            "reset-credit-list-Codex",
          ),
        ).toBe(false);

        const niriOverview = readCapture(out, "niri-workspaces-dp-1", "niri-overview").tree;
        expectNodes(niriOverview, [
          "niri-ws-1",
          "niri-ws-2",
          "niri-win-11",
          "niri-win-move-next-11",
          "niri-win-close-11",
          "niri-column-to-2",
          "niri-workspace-refresh",
          "niri-workspace-close",
        ]);
        const workspaceLabels = niriOverview.nodes
          .filter((node) => node.kind === "text")
          .map((node) => node.text);
        expect(treeNode(niriOverview, "niri-ws-2").name).toBe("Focus workspace 2");
        expect(workspaceLabels).toContain("main");
        expect(workspaceLabels).not.toContain("Workspace 2");
        expect(workspaceLabels).not.toContain("0 windows");
        expect(workspaceLabels).toContain("Empty workspace");
        const moveBtn = treeNode(niriOverview, "niri-win-move-next-11");
        expect(moveBtn.name).toBe("Move Editor to workspace 2");
        expect(moveBtn.text ?? "").toBe("");
        const closeBtn = treeNode(niriOverview, "niri-win-close-11");
        expect(closeBtn.name).toBe("Close Editor");
        expect(closeBtn.text ?? "").toBe("");
        expect(previewSurfaces(out, "after-niri-close")).not.toContain("niri-workspaces-dp-1");

        const niriSet = readCapture(out, "settings-window", "niri-settings").tree;
        expectNodes(niriSet, [
          "plugin-niri-settings",
          "niri-tab-rules",
          "niri-tab-input",
          "niri-tab-displays",
          "niri-tab-keybinds",
          "niri-panel-rules",
        ]);
        expect(treeNode(niriSet, "niri-connection-status").text).toBe("Connected");
        expect(hasNode(niriSet, "niri-panel-displays")).toBe(false);

        const niriDisplays = readCapture(out, "settings-window", "niri-settings-displays").tree;
        expectNodes(niriDisplays, [
          "niri-panel-displays",
          "niri-mode-picker",
          "niri-transform-picker",
        ]);
        const niriModeMenu = readCapture(out, "settings-window", "niri-mode-menu-open").tree;
        expectNodes(niriModeMenu, ["niri-mode-menu", "niri-mode-option-0", "niri-mode-option-1"]);

        const niriPending = readCapture(out, "settings-window", "niri-pending-other-tab").tree;
        expectNodes(niriPending, [
          "niri-panel-rules",
          "niri-output-confirmation",
          "niri-output-confirm",
          "niri-output-revert",
        ]);

        const aiSettings = readCapture(out, "settings-window", "ai-settings").tree;
        expectNodes(aiSettings, [
          "plugin-ai-usage-settings",
          "ai-refresh-custom",
          "ai-refresh-300",
          "ai-timeout-5000",
          "ai-settings-save-url",
        ]);
        const labels = aiSettings.nodes.filter((node) => node.kind === "text");
        for (const quota of aiUsageData.quotas) {
          const label = labels.find((node) => node.text === quota.label);
          const values = labels.filter((node) => node.text?.includes(`${quota.remainingPercent}%`));
          expect(values).toHaveLength(1);
          expect(label?.boundsLogical).toBeDefined();
          expect(values[0]!.boundsLogical!.y).toBeCloseTo(label!.boundsLogical!.y, 0);
        }
        expect(hasNode(aiSettings, "ai-settings-url-saved")).toBe(false);
        const aiSettingsSaved = readCapture(out, "settings-window", "ai-settings-saved").tree;
        expectNodes(aiSettingsSaved, ["ai-settings-url-saved"]);

        const bridgeSet = readCapture(out, "settings-window", "bridges-settings").tree;
        expectNodes(bridgeSet, [
          "plugin-theme-bridges-settings",
          "bridge-card-shojiwm",
          "bridge-card-zen",
        ]);
        expect(treeNode(bridgeSet, "bridge-shojiwm-state").text).toBe("applied");
        expect(treeNode(bridgeSet, "bridge-zen-state").text).toBe("disabled");
        const shojiBounds = treeNode(bridgeSet, "bridge-card-shojiwm").boundsLogical!;
        const zenBounds = treeNode(bridgeSet, "bridge-card-zen").boundsLogical!;
        expect(zenBounds.y).toBeGreaterThan(shojiBounds.y + shojiBounds.height - 1);
        expect(Math.abs(zenBounds.width - shojiBounds.width)).toBeLessThanOrEqual(2);
      } finally {
        cleanup();
      }
    },
    30_000,
  );
});
