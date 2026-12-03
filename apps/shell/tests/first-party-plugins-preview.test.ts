import { describe, expect } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { buildShellApplication, composePlugins } from "@z-shell/composer";
import {
  makeMonitor,
  makeOutput,
  makeOutputsTopic,
  makeSettings,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  expectNodes,
  hasNode,
  previewSurfaces,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

function removeTempTree(target: string): void {
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    chmodSync(current, 0o700);
    for (const name of readdirSync(current)) stack.push(join(current, name));
  }
  rmSync(target, { recursive: true, force: true });
}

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
    "composes ai-usage, niri, and theme-bridges via CLI -> composer and verifies widget, panel, overview layer, and settings pages",
    async () => {
      const cliBin = resolveCliBin();
      const { workspace, out } = createPreviewWorkspace("z-shell-first-party-plugins-");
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
              modes: [{ width: 1440, height: 900, refreshRate: 60000, isPreferred: true }],
              currentMode: 0,
              vrrSupported: false,
              vrrEnabled: false,
            },
          ],
          keyboardLayouts: { names: ["English (US)"], currentIdx: 0 },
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
              resetsAt: null,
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
          codexResets: null,
          updatedAt: Date.UTC(2023, 10, 14, 22, 10, 0),
          lastError: null,
          stale: false,
          offlineBlocked: false,
          backoffMs: 0,
        };

        const t = createVirtualTimeline();
        t.boot([monitor], 40);
        t.capture("bar-dp-1", "bar-ai-widget");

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

        // 2. niri overview layer -> focus workspace & window -> Escape closes
        const niriOpenAt = t.after(10);
        t.capture("niri-workspaces-dp-1", "niri-overview", 350);
        const wsActAt = t.after(5);
        t.click("niri-workspaces-dp-1", "niri-ws-1");
        const winActAt = t.after(10);
        t.click("niri-workspaces-dp-1", "niri-win-11");
        const [escAt, niriCloseAt] = [t.after(15), t.after(25)];
        t.key("niri-workspaces-dp-1", "Escape");
        t.advance("niri-close", 700);
        t.monitors([monitor], "after-niri-close");

        // 3. Settings pages: niri & theme-bridges -> clean shutdown
        const [niriSetSubAt, niriReadAt] = [t.after(8), t.after(10)];
        t.control(
          ["settings", "z-shell-niri-settings"],
          '{"settingsWindowOpen":true,"settingsWindowTab":"z-shell-niri-settings"}',
        );
        t.capture("settings-window", "niri-settings", 300);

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
              settings: makeSettings(),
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
                topic: "plugin.z-shell.ai-usage.quotas",
                topicInstanceId: 26,
                id: 27,
                atMs: 25,
                data: aiUsageData,
              },
              {
                topic: "plugin.z-shell.ai-usage.quotas",
                topicInstanceId: 26,
                id: 28,
                atMs: aiPanelSubAt,
                data: aiUsageData,
              },
              {
                topic: "plugin.z-shell.niri.state",
                topicInstanceId: 25,
                id: 32,
                atMs: niriSetSubAt,
                data: niriBase,
              },
              {
                topic: "plugin.z-shell.theme-bridges.status",
                topicInstanceId: 27,
                id: 33,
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
              { topic: "plugin.z-shell.theme-bridges.status", id: 34, atMs: unsubBridgesAt },
            ],
            extraPublicEvents: [{ kind: "close", atMs: socketCloseAt }],
            topicUpdates: [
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
            ],
            commands: [
              {
                id: 29,
                name: "plugin.z-shell.niri.action",
                payload: { kind: "focus-workspace", id: 1 },
                atMs: wsActAt,
              },
              {
                id: 30,
                name: "plugin.z-shell.niri.action",
                payload: { kind: "focus-window", id: 11 },
                atMs: winActAt,
              },
              {
                id: 31,
                name: "plugin.z-shell.niri.toggle-overview",
                payload: { open: false, mode: "custom" },
                atMs: escAt,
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
                payload: { plugin_id: "z-shell/theme-bridges" },
                atMs: bridgesReadAt,
                result: { data: { settings: { enable_shojiwm: true } } },
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(staged.dist, fixture, scenario, out), 7, 0);

        expectNodes(readCapture(out, "bar-dp-1", "bar-ai-widget").tree, ["plugin-ai-usage-widget"]);
        const aiCol = readCapture(out, "plugin-panel-ai-quota-panel", "ai-panel-collapsed").tree;
        expectNodes(aiCol, ["plugin-ai-usage-panel"]);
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

        expectNodes(readCapture(out, "niri-workspaces-dp-1", "niri-overview").tree, [
          "niri-ws-1",
          "niri-win-11",
        ]);
        expect(previewSurfaces(out, "after-niri-close")).not.toContain("niri-workspaces-dp-1");

        const niriSet = readCapture(out, "settings-window", "niri-settings").tree;
        expectNodes(niriSet, ["plugin-niri-settings"]);
        expect(treeNode(niriSet, "niri-connection-status").text).toBe("Connected");

        const bridgeSet = readCapture(out, "settings-window", "bridges-settings").tree;
        expectNodes(bridgeSet, ["plugin-theme-bridges-settings"]);
        expect(treeNode(bridgeSet, "bridge-shojiwm-state").text).toBe("applied");
      } finally {
        if (!process.env.PREVIEW_OUT_DIR?.trim()) removeTempTree(workspace);
      }
    },
    30_000,
  );
});
