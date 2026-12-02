import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function removeTempTree(target: string): void {
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    chmodSync(current, 0o700);
    for (const name of readdirSync(current)) {
      stack.push(join(current, name));
    }
  }
  rmSync(target, { recursive: true, force: true });
}

import { createPluginContext } from "@z-shell/plugin-api";
import { ZShellClient, type InhibitorEntry } from "@z-shell/sdk";
import { connectUnixSocket } from "@z-shell/sdk/bun";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import {
  DEFAULT_FIXTURE_BAR_SETTINGS,
  INITIAL_SNAPSHOT_AT_MS,
  buildShellPreviewFixture,
} from "../../../apps/shell/tests/fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  readCapture,
  readCaptureFrame,
  runPreview,
  zguiHost,
} from "../../../apps/shell/tests/preview-harness.ts";
import {
  THEME_BRIDGES_DEFAULTS,
  createThemeBridgesPlugin,
  makeThemeBridgesHostLayer,
  type ShojiWmThemeRequest,
  type ThemeBridgesStatus,
} from "../../../plugins/theme-bridges/src/service.ts";
import { NIRI_DEFAULTS } from "../../../plugins/niri/src/config.ts";
import { buildShellApplication, composePlugins, parsePluginManifest } from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SHELL_DIR = join(REPO_ROOT, "apps", "shell");

function resolveBinaries(): { cliBin: string; daemonBin: string } {
  const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
  });
  expect(meta.exitCode).toBe(0);
  const targetDir = (JSON.parse(meta.stdout.toString()) as { target_directory: string })
    .target_directory;
  return {
    cliBin: join(targetDir, "debug", "z-shell"),
    daemonBin: join(targetDir, "debug", "z-shelld"),
  };
}

describe("First-party reference plugins end-to-end", () => {
  test("Rust CLI + @z-shell/composer register, approve, enable, and compose all 3 first-party plugins", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-first-party-compose-"));
    try {
      const { cliBin } = resolveBinaries();
      const configDir = join(tempDir, "config");
      const stateDir = join(tempDir, "state");
      const runCli = (args: string[]) =>
        Bun.spawnSync(
          [cliBin, "--config-dir", configDir, "--state-dir", stateDir, "--json", ...args],
          { stdout: "pipe", stderr: "pipe" },
        );

      const plugins = [
        { id: "z-shell/ai-usage", dir: join(REPO_ROOT, "plugins", "ai-usage") },
        { id: "z-shell/theme-bridges", dir: join(REPO_ROOT, "plugins", "theme-bridges") },
        { id: "z-shell/niri", dir: join(REPO_ROOT, "plugins", "niri") },
      ] as const;

      for (const plugin of plugins) {
        const add = runCli(["plugin", "add", "--path", plugin.dir]);
        expect(add.exitCode, `add ${plugin.id}: ${add.stderr.toString()}`).toBe(0);

        const audit = runCli(["plugin", "audit", plugin.id]);
        expect(audit.exitCode, `audit ${plugin.id}: ${audit.stderr.toString()}`).toBe(0);

        const approve = runCli(["plugin", "approve", plugin.id]);
        expect(approve.exitCode, `approve ${plugin.id}: ${approve.stderr.toString()}`).toBe(0);

        const enable = runCli(["plugin", "enable", plugin.id]);
        expect(enable.exitCode, `enable ${plugin.id}: ${enable.stderr.toString()}`).toBe(0);
      }

      const registryPath = join(stateDir, "plugins", "registry.json");
      const outDir = join(tempDir, "composed");
      const report = composePlugins({
        registryPath,
        outDir,
        candidateId: "first-party-cand-1",
      });

      expect(report.status).toBe("candidate_published");
      expect(Object.keys(report.pluginDigests).sort()).toEqual([
        "z-shell/ai-usage",
        "z-shell/niri",
        "z-shell/theme-bridges",
      ]);
      const niriManifest = parsePluginManifest(plugins[2].dir);
      expect(niriManifest.entries.map((entry) => entry.kind).sort()).toEqual([
        "launcher_provider",
        "layer",
        "service",
        "settings_page",
      ]);
      expect(niriManifest.busPermissions.displayPower).toBe(true);
      const registry = JSON.parse(readFileSync(registryPath, "utf8"));
      expect(registry.plugins["z-shell/niri"].approval.capabilities.bus.displayPower).toBe(true);
      expect(
        registry.plugins["z-shell/theme-bridges"].approval.capabilities.bus,
      ).not.toHaveProperty("displayPower");

      const manifestCaps = JSON.parse(
        readFileSync(join(outDir, "manifest-capabilities.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(manifestCaps).toEqual({
        commands: ["ai-usagebar"],
        namedSockets: ["niri"],
        shellSurfaces: true,
        controlChannel: true,
        unixSockets: ["$XDG_RUNTIME_DIR/shojiwm-${WAYLAND_DISPLAY}.sock"],
      });
      expect("sessionLock" in manifestCaps).toBe(false);

      const composedSource = readFileSync(join(outDir, "composed-plugins.ts"), "utf8");
      for (const plugin of plugins) {
        expect(composedSource).toContain(`${plugin.id}:service`);
      }
    } finally {
      removeTempTree(tempDir);
    }
  });

  test("end-to-end: z-shell plugin -> @z-shell/composer -> @hewel/zgui-build -> zgui-host preview mounts all composed plugin UIs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-first-party-preview-"));
    const { out: previewOut, cleanup: cleanPreview } = createPreviewWorkspace(
      "z-shell-first-party-niri-",
    );
    try {
      const { cliBin } = resolveBinaries();
      const configDir = join(tempDir, "config");
      const stateDir = join(tempDir, "state");
      const runCli = (args: string[]) =>
        Bun.spawnSync(
          [cliBin, "--config-dir", configDir, "--state-dir", stateDir, "--json", ...args],
          { stdout: "pipe", stderr: "pipe" },
        );
      const plugins = [
        { id: "z-shell/ai-usage", dir: join(REPO_ROOT, "plugins", "ai-usage") },
        { id: "z-shell/theme-bridges", dir: join(REPO_ROOT, "plugins", "theme-bridges") },
        { id: "z-shell/niri", dir: join(REPO_ROOT, "plugins", "niri") },
      ] as const;
      for (const plugin of plugins) {
        const add = runCli(["plugin", "add", "--path", plugin.dir]);
        expect(add.exitCode, `add ${plugin.id}: ${add.stderr.toString()}`).toBe(0);
        const audit = runCli(["plugin", "audit", plugin.id]);
        expect(audit.exitCode, `audit ${plugin.id}: ${audit.stderr.toString()}`).toBe(0);
        const approve = runCli(["plugin", "approve", plugin.id]);
        expect(approve.exitCode, `approve ${plugin.id}: ${approve.stderr.toString()}`).toBe(0);
        const enable = runCli(["plugin", "enable", plugin.id]);
        expect(enable.exitCode, `enable ${plugin.id}: ${enable.stderr.toString()}`).toBe(0);
      }

      const outDir = join(tempDir, "composed");
      const report = composePlugins({
        registryPath: join(stateDir, "plugins", "registry.json"),
        outDir,
        candidateId: "first-party-preview-candidate",
        entryInstances: [
          {
            pluginId: "z-shell/ai-usage",
            entryId: "z-shell/ai-usage:bar-quota",
            instanceId: "ai-quota-bar",
          },
          {
            pluginId: "z-shell/ai-usage",
            entryId: "z-shell/ai-usage:panel",
            instanceId: "ai-quota-panel",
          },
          {
            pluginId: "z-shell/niri",
            entryId: "z-shell/niri:overview",
            instanceId: "niri-workspace-layer",
          },
          {
            pluginId: "z-shell/niri",
            entryId: "z-shell/niri:settings",
            instanceId: "z-shell-niri-settings",
          },
          {
            pluginId: "z-shell/theme-bridges",
            entryId: "z-shell/theme-bridges:bridges",
            instanceId: "theme-bridges-settings",
          },
        ],
      });
      expect(report.status).toBe("candidate_published");

      const stagedShellDir = join(tempDir, "shell");
      mkdirSync(stagedShellDir);
      for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
        cpSync(join(SHELL_DIR, entry), join(stagedShellDir, entry), { recursive: true });
      }
      symlinkSync(join(REPO_ROOT, "node_modules"), join(stagedShellDir, "node_modules"), "dir");
      const composedSource = readFileSync(join(outDir, "composed-plugins.ts"), "utf8");
      for (const plugin of plugins) {
        expect(composedSource).toContain(`${plugin.id}:service`);
      }
      // This preview fixture mocks daemon-published plugin topics rather than live plugin services
      // (which spawn external commands/sockets; service startup/teardown is tested in
      // apps/shell/tests/plugin-services.test.ts and the live z-shelld test below).
      const uiOnlyComposed = composedSource.replace(
        /export const services: readonly ComposedServiceDescriptor\[\] = \[[\s\S]*?\] as const;/,
        "export const services: readonly ComposedServiceDescriptor[] = [] as const;",
      );
      expect(uiOnlyComposed).not.toBe(composedSource);
      writeFileSync(join(stagedShellDir, "src", "plugins", "composed.ts"), uiOnlyComposed);

      const published = await buildShellApplication({
        app: "shell",
        appDirectory: stagedShellDir,
        capabilitiesFile: join(outDir, "manifest-capabilities.json"),
      });
      expect(published.manifest.id).toBe("dev.zshell.shell");
      expect(published.manifest.capabilities).toMatchObject({
        commands: ["ai-usagebar"],
        namedSockets: ["niri"],
        shellSurfaces: true,
        sessionLock: true,
        controlChannel: true,
      });

      const {
        clock: { epochMs },
      } = JSON.parse(readFileSync(join(SHELL_DIR, "preview/profile.json"), "utf8"));
      const aiUsageSnapshot = {
        quotas: [
          {
            provider: "Codex",
            label: "Five-hour window",
            usedPercent: 16,
            remainingPercent: 84,
            resetsAt: null,
            detail: "Resets in 2h",
            status: "ok",
          },
          {
            provider: "Work",
            label: "Weekly",
            usedPercent: 40,
            remainingPercent: 60,
            resetsAt: null,
            detail: "Resets in 2d",
            status: "ok",
          },
          {
            provider: "Work",
            label: "Session",
            usedPercent: 12,
            remainingPercent: 88,
            resetsAt: null,
            detail: "Resets in 45m",
            status: "ok",
          },
        ],
        resetCredits: [
          {
            provider: "Codex",
            available: 1,
            credits: [
              {
                title: "Full reset",
                expiresAt: new Date(epochMs + 76 * 3_600_000).toISOString(),
              },
              { title: "Trial reset", expiresAt: "1970-01-01T00:00:00Z" },
            ],
          },
          {
            provider: "Work",
            available: 1,
            credits: [
              { title: "Session reset", expiresAt: new Date(epochMs + 90 * 60_000).toISOString() },
            ],
          },
        ],
        codexResets: null,
        updatedAt: 1_700_000_000_000,
        lastError: null,
        stale: false,
        offlineBlocked: false,
        backoffMs: 0,
      };
      const niriClosedSnapshot = {
        capability: "available",
        resetting: false,
        open: false,
        focusedColumn: 2,
        configFailed: true,
        configStatus: "failed",
        configRoot: "/home/tester/.config/niri",
        chromeXrayRuleSupported: null,
        shadowWarnings: [
          {
            domain: "outputs",
            message:
              'User output blocks appear before z-shell.kdl. Niri applies the first matching output block, so move include optional=true "z-shell.kdl" above output blocks to manage displays.',
          },
        ],
        bindConflicts: [
          {
            chord: "Super+D",
            reason: "chord",
            existingChord: "Mod+D",
            title: "Open z-shell Launcher",
          },
          {
            chord: "Super+V",
            reason: "chord",
            existingChord: "Mod+V",
            title: "Open z-shell Clipboard",
          },
          {
            chord: "Super+W",
            reason: "chord",
            existingChord: "Mod+W",
            title: "Toggle z-shell Overview",
          },
        ],
        includeWired: false,
        kdlLoaded: true,
        includeSnippet: 'include optional=true "z-shell.kdl"',
        pendingOutputConfirmation: null,
        outputRestorePending: null,
        config: { ...NIRI_DEFAULTS, enable_binds: true, override_gaps: true, layout_gaps: 20 },
        inputBaseline: {
          layout_gaps: 12,
          corner_radius: 0,
          cornerRadii: [],
          touchpad_tap: false,
          touchpad_natural_scroll: false,
          touchpad_dwt: true,
          keyboard_numlock: true,
          repeat_delay: 450,
          repeat_rate: 40,
          focus_follows_mouse: false,
          workspace_auto_back_and_forth: false,
        },
        outputs: [
          {
            name: "DP-1",
            logical: { x: 0, y: 0, width: 1440, height: 900, scale: 1, transform: "Normal" },
            modes: [{ width: 1440, height: 900, refreshRate: 60000 }],
            currentMode: 0,
            vrrEnabled: false,
            vrrSupported: true,
          },
        ],
        layouts: [],
      };
      const niriOpenSnapshot = {
        ...niriClosedSnapshot,
        open: true,
        layouts: [
          {
            output: "DP-1",
            workspaceId: 1,
            index: 1,
            active: true,
            focused: true,
            x: 0.125,
            y: 0.125,
            width: 0.75,
            height: 0.75,
            windows: [
              {
                id: 11,
                title: "Terminal",
                appId: "org.example.Terminal",
                floating: false,
                focused: true,
                x: 0.16,
                y: 0.25,
                width: 0.3,
                height: 0.375,
              },
            ],
          },
          {
            output: "DP-1",
            workspaceId: 2,
            index: 2,
            active: false,
            focused: false,
            x: 0.125,
            y: 0.125,
            width: 0.75,
            height: 0.75,
            windows: [],
          },
        ],
      };
      const fixtureValue = buildShellPreviewFixture({ id: "z-shell-first-party-plugins" });
      const publicSocket = fixtureValue.services.sockets[0]!;
      const initialPluginTopics = [
        { id: 26, instanceId: 25, topic: "plugin.z-shell.niri.state", data: niriClosedSnapshot },
        { id: 27, instanceId: 26, topic: "plugin.z-shell.ai-usage.quotas", data: aiUsageSnapshot },
      ] as const;
      for (const subscription of initialPluginTopics) {
        publicSocket.send.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: subscription.id,
            method: "topic.subscribe",
            params: { topic: subscription.topic },
          }),
        );
        publicSocket.events.push({
          kind: "message",
          atMs: INITIAL_SNAPSHOT_AT_MS,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id: subscription.id,
            result: {
              daemon_instance_id: "preview-daemon",
              topic_instance_id: subscription.instanceId,
              topic: subscription.topic,
              revision: 1,
              data: subscription.data,
            },
          }),
        });
      }
      function subscribe(
        id: number,
        atMs: number,
        subscription: (typeof initialPluginTopics)[number],
        data: unknown,
        revision = 1,
      ) {
        publicSocket.send.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "topic.subscribe",
            params: { topic: subscription.topic },
          }),
        );
        publicSocket.events.push({
          kind: "message",
          atMs,
          text: JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              daemon_instance_id: "preview-daemon",
              topic_instance_id: subscription.instanceId,
              topic: subscription.topic,
              revision,
              data,
            },
          }),
        });
      }
      function niriCommand(id: number, atMs: number, command: string, payload?: unknown) {
        publicSocket.send.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "command.invoke",
            params: {
              name: `plugin.z-shell.niri.${command}`,
              args: [],
              ...(payload === undefined ? {} : { payload }),
            },
          }),
        );
        publicSocket.events.push({
          kind: "message",
          atMs,
          text: JSON.stringify({ jsonrpc: "2.0", id, result: {} }),
        });
      }
      function niriUpdate(atMs: number, revision: number, data: unknown) {
        publicSocket.events.push({
          kind: "message",
          atMs,
          text: JSON.stringify({
            jsonrpc: "2.0",
            method: "topic.update",
            params: {
              daemon_instance_id: "preview-daemon",
              topic_instance_id: 25,
              topic: "plugin.z-shell.niri.state",
              revision,
              source_baseline: false,
              data,
            },
          }),
        });
      }
      const dockedBarUpdate = {
        kind: "message" as const,
        text: JSON.stringify({
          jsonrpc: "2.0",
          method: "topic.update",
          params: {
            daemon_instance_id: "preview-daemon",
            topic_instance_id: 2,
            topic: "settings",
            revision: 2,
            source_baseline: false,
            data: {
              general: { offline_mode: false, log_level: "info" },
              bar: {
                ...DEFAULT_FIXTURE_BAR_SETTINGS,
                position: "left",
                style: "docked",
                gaps: 6,
                launcher_enabled: false,
                workspace_numbers: false,
                dock_enabled: false,
              },
              theme: {
                mode: "dark",
                variant: "tonal",
                seed_color: null,
                backend: "builtin",
                gtk_linking: false,
              },
              ime: { mode: "indicator_only", candidate_layout: "auto", switch_osd: true },
              polkit: { enabled: true },
              wallpaper: {
                directories: [],
                fit: "cover",
                sync_theme: true,
                slideshow_seconds: 300,
              },
              pre_action_fade_seconds: 0,
              configured_plugins: [],
            },
          },
        }),
      };
      const steps = [
        {
          id: "outputs",
          op: "monitors.set",
          monitors: [
            {
              id: "dp-1",
              name: "DP-1",
              x: 0,
              y: 0,
              width: 1440,
              height: 900,
              scale: 1,
              refreshRateMilliHz: 60000,
            },
          ],
        },
        { id: "daemon-events", op: "clock.advance", byMs: 30 },
        { id: "ready", op: "settle" },
        {
          id: "ai-slot-mounted",
          op: "assert",
          target: { surface: "bar-dp-1", testId: "bar-plugin-slot-ai-quota-bar" },
          check: { property: "exists", equals: true },
        },
        {
          id: "ai-widget-mounted",
          op: "assert",
          target: { surface: "bar-dp-1", testId: "plugin-ai-usage-widget" },
          check: { property: "exists", equals: true },
        },
        {
          id: "ai-widget-quota",
          op: "assert",
          target: { surface: "bar-dp-1", testId: "plugin-ai-usage-widget" },
          check: { property: "text", equals: "84%" },
        },
        {
          id: "horizontal-niri-widget",
          op: "assert",
          target: { surface: "bar-dp-1", testId: "plugin-niri-widget" },
          check: { property: "exists", equals: false },
        },
        {
          id: "capture-floating-idle",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "floating-idle",
        },
        {
          id: "hover-floating-ai",
          op: "pointer.move",
          target: { surface: "bar-dp-1", testId: "plugin-ai-usage-widget" },
        },
        { id: "hover-floating-anim", op: "clock.advance", byMs: 150 },
        { id: "hover-floating-settled", op: "settle" },
        {
          id: "capture-floating-hover",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "floating-hover",
        },
        {
          id: "open-ai-panel",
          op: "pointer.click",
          target: { surface: "bar-dp-1", testId: "plugin-ai-usage-widget" },
          button: "primary",
        },
        { id: "present-ai-panel", op: "clock.advance", byMs: 450 },
        {
          id: "ai-panel-mounted",
          op: "assert",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "plugin-ai-usage-panel" },
          check: { property: "exists", equals: true },
        },
        {
          id: "multiple-credits-start-collapsed",
          op: "assert",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "reset-credit-list-Codex" },
          check: { property: "exists", equals: false },
        },
        {
          id: "single-credit-stays-visible",
          op: "assert",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "reset-credit-list-Work" },
          check: { property: "exists", equals: true },
        },
        {
          id: "expand-reset-credits",
          op: "pointer.click",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "reset-credits-toggle-Codex" },
          button: "primary",
        },
        { id: "expanded-credits-settled", op: "settle" },
        {
          id: "capture-ai-panel",
          op: "capture",
          surface: "plugin-panel-ai-quota-panel",
          captureId: "ai-reset-details",
        },
        {
          id: "collapse-reset-credits",
          op: "pointer.click",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "reset-credits-toggle-Codex" },
          button: "primary",
        },
        { id: "collapsed-credits-settled", op: "settle" },
        {
          id: "multiple-credits-collapsed-again",
          op: "assert",
          target: { surface: "plugin-panel-ai-quota-panel", testId: "reset-credit-list-Codex" },
          check: { property: "exists", equals: false },
        },
        { id: "dismiss-ai-panel", op: "popupDone", surface: "plugin-panel-ai-quota-panel" },
        {
          id: "open-built-in-overview",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "overview"], reply: { text: '{"activePanel":"overview"}' } },
        },
        {
          id: "built-in-overview",
          op: "assert",
          target: { surface: "overview-overlay", testId: "overview-card" },
          check: { property: "exists", equals: true },
        },
        {
          id: "close-built-in-overview",
          op: "service.emit",
          channel: "control.message",
          value: { args: ["panel", "close"], reply: { text: '{"activePanel":null}' } },
        },
        { id: "built-in-overview-exited", op: "clock.advance", byMs: 500 },
        { id: "niri-update", op: "clock.advance", byMs: 20 },
        {
          id: "niri-workspace-mounted",
          op: "assert",
          target: { surface: "niri-workspaces-dp-1", testId: "niri-ws-1" },
          check: { property: "exists", equals: true },
        },
        {
          id: "niri-window-mounted",
          op: "assert",
          target: { surface: "niri-workspaces-dp-1", testId: "niri-win-11" },
          check: { property: "exists", equals: true },
        },
        {
          id: "layer-namespaces",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["layer-namespaces"],
            reply: {
              text: JSON.stringify([
                { name: "bar-backdrop-dp-1", output: "dp-1", namespace: "z-shell-backdrop" },
                { name: "bar-dp-1", output: "dp-1", namespace: "z-shell-bar" },
                { name: "niri-workspaces-dp-1", output: "dp-1", namespace: "z-shell-overlay" },
              ]),
            },
          },
        },
        {
          id: "capture-niri-overview",
          op: "capture",
          surface: "niri-workspaces-dp-1",
          captureId: "niri-overview",
        },
        {
          id: "capture-niri-backdrop",
          op: "capture",
          surface: "bar-backdrop-dp-1",
          captureId: "niri-backdrop",
        },
        {
          id: "focus-workspace",
          op: "pointer.click",
          button: "primary",
          target: { surface: "niri-workspaces-dp-1", testId: "niri-ws-1" },
        },
        {
          id: "focus-window",
          op: "pointer.click",
          button: "primary",
          target: { surface: "niri-workspaces-dp-1", testId: "niri-win-11" },
        },
        {
          id: "move-column",
          op: "pointer.click",
          button: "primary",
          target: { surface: "niri-workspaces-dp-1", testId: "niri-column-to-2" },
        },
        { id: "escape-overview", op: "key.press", surface: "niri-workspaces-dp-1", key: "Escape" },
        { id: "toggle-reply", op: "clock.advance", byMs: 10 },
        { id: "apply-docked-left-bar", op: "clock.advance", byMs: 30 },
        { id: "docked-left-settled", op: "settle" },
        {
          id: "clear-docked-hover",
          op: "pointer.move",
          target: { surface: "bar-dp-1", testId: "bar-clock" },
        },
        { id: "clear-docked-anim", op: "clock.advance", byMs: 150 },
        { id: "clear-docked-settled", op: "settle" },
        { id: "capture-docked-idle", op: "capture", surface: "bar-dp-1", captureId: "docked-idle" },
        {
          id: "hover-docked-ai",
          op: "pointer.move",
          target: { surface: "bar-dp-1", testId: "plugin-ai-usage-widget" },
        },
        { id: "hover-docked-anim", op: "clock.advance", byMs: 150 },
        { id: "hover-docked-settled", op: "settle" },
        {
          id: "capture-docked-hover",
          op: "capture",
          surface: "bar-dp-1",
          captureId: "docked-hover",
        },
        {
          id: "vertical-niri-widget",
          op: "assert",
          target: { surface: "bar-dp-1", testId: "plugin-niri-widget" },
          check: { property: "exists", equals: false },
        },
        {
          id: "open-niri-settings",
          op: "service.emit",
          channel: "control.message",
          value: {
            args: ["settings", "z-shell-niri-settings"],
            reply: {
              text: '{"settingsWindowOpen":true,"settingsWindowTab":"z-shell-niri-settings"}',
            },
          },
        },
        { id: "waiting-for-settings", op: "clock.advance", byMs: 5 },
        {
          id: "niri-connecting",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-connection-status" },
          check: { property: "text", equals: "Connecting…" },
        },
        {
          id: "no-warning-while-connecting",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-include-onboarding" },
          check: { property: "exists", equals: false },
        },
        { id: "first-settings-snapshot", op: "clock.advance", byMs: 5 },
        {
          id: "no-warning-before-kdl-read",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-include-onboarding" },
          check: { property: "exists", equals: false },
        },
        { id: "kdl-read-complete", op: "clock.advance", byMs: 10 },
        {
          id: "include-onboarding",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-include-onboarding" },
          check: { property: "exists", equals: true },
        },
        {
          id: "preview-countdown",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-output-countdown" },
          check: { property: "text", equals: "DP-1 reverts in 15 s unless you confirm." },
        },
        {
          id: "capture-niri-settings",
          op: "capture",
          surface: "settings-window",
          captureId: "niri-settings",
        },
        {
          id: "keep-display",
          op: "pointer.click",
          button: "primary",
          target: { surface: "settings-window", testId: "niri-output-confirm" },
        },
        { id: "second-preview", op: "clock.advance", byMs: 40 },
        { id: "revert-display", op: "key.press", surface: "settings-window", key: "Escape" },
        { id: "display-reverted", op: "clock.advance", byMs: 25 },
        {
          id: "scroll-to-overrides",
          op: "wheel",
          target: { surface: "settings-window", testId: "plugin-niri-settings" },
          delta: { x: 0, y: 500, unit: "pixels" },
        },
        { id: "scrolled", op: "clock.advance", byMs: 165 },
        {
          id: "reset-layout-gaps",
          op: "pointer.click",
          button: "primary",
          target: { surface: "settings-window", testId: "niri-reset-gaps" },
        },
        { id: "reset-replied", op: "clock.advance", byMs: 20 },
        {
          id: "override-reset",
          op: "assert",
          target: { surface: "settings-window", testId: "niri-reset-gaps" },
          check: { property: "exists", equals: false },
        },
        { id: "daemon-disconnect", op: "clock.advance", byMs: 70 },
        { id: "finished", op: "settle" },
      ];
      const timeline = createVirtualTimeline();
      const timestamps = new Map<string, number>();
      for (const step of steps) {
        timeline.step(step);
        timestamps.set(step.id, timeline.nowMs);
      }
      const at = (id: string, offset = 0) => timestamps.get(id)! + offset;
      const pendingAt = (atMs: number) => ({
        output: "DP-1",
        config: { scale: 1.5 },
        previous: { scale: 1 },
        expiresAt: epochMs + atMs + 15_000,
      });

      // Add scenario-driven messages in wire order, relative to the operation that triggers them.
      subscribe(28, at("open-ai-panel", 5), initialPluginTopics[1], aiUsageSnapshot);
      niriUpdate(at("built-in-overview-exited", 10), 2, niriOpenSnapshot);
      niriCommand(29, at("focus-workspace", 1), "action", { kind: "focus-workspace", id: 1 });
      niriCommand(30, at("focus-window", 2), "action", { kind: "focus-window", id: 11 });
      niriCommand(31, at("move-column", 3), "action", {
        kind: "move-column-to-workspace",
        workspaceIndex: 2,
      });
      niriCommand(32, at("escape-overview", 5), "toggle-overview", { open: false, mode: "custom" });
      niriUpdate(at("escape-overview", 6), 3, niriClosedSnapshot);
      publicSocket.send.push(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 33,
          method: "topic.unsubscribe",
          params: { topic: "plugin.z-shell.ai-usage.quotas" },
        }),
      );
      publicSocket.events.push(
        { ...dockedBarUpdate, atMs: at("toggle-reply", 5) },
        {
          kind: "message",
          atMs: at("toggle-reply", 6),
          text: JSON.stringify({ jsonrpc: "2.0", id: 33, result: {} }),
        },
      );
      subscribe(34, at("toggle-reply", 7), initialPluginTopics[1], aiUsageSnapshot);
      const hostSocket = fixtureValue.services.sockets[1]!;
      hostSocket.send.push(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "command.invoke",
          params: { name: "settings.get-plugin", args: [], payload: { plugin_id: "z-shell/niri" } },
        }),
      );
      hostSocket.events.push({
        kind: "message",
        atMs: at("open-niri-settings", 2),
        text: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          result: { data: { settings: niriClosedSnapshot.config } },
        }),
      });
      subscribe(
        35,
        at("open-niri-settings", 8),
        initialPluginTopics[0],
        { ...niriClosedSnapshot, kdlLoaded: false },
        4,
      );
      const firstPreview = at("first-settings-snapshot", 5);
      niriUpdate(firstPreview, 5, {
        ...niriClosedSnapshot,
        pendingOutputConfirmation: pendingAt(firstPreview),
      });
      niriCommand(36, at("keep-display", 10), "confirm-output");
      niriUpdate(at("keep-display", 11), 6, niriClosedSnapshot);
      const secondPreview = at("keep-display", 30);
      niriUpdate(secondPreview, 7, {
        ...niriClosedSnapshot,
        pendingOutputConfirmation: pendingAt(secondPreview),
      });
      niriCommand(37, at("revert-display", 10), "cancel-output");
      niriUpdate(at("revert-display", 11), 8, niriClosedSnapshot);
      niriCommand(38, at("reset-layout-gaps", 10), "reset-override", { field: "gaps" });
      niriUpdate(at("reset-layout-gaps", 15), 9, {
        ...niriClosedSnapshot,
        config: { ...NIRI_DEFAULTS },
      });
      publicSocket.events.push({ kind: "close", atMs: at("override-reset", 55), error: null });

      const fixture = join(tempDir, "fixture.json");
      const scenario = join(tempDir, "scenario.json");
      writeFileSync(fixture, JSON.stringify(fixtureValue, null, 2));
      writeFileSync(
        scenario,
        JSON.stringify(
          {
            schemaVersion: 1,
            id: "z-shell-first-party-plugins",
            requiredCapabilities: ["surface.multiple", "virtual-time"],
            steps: timeline.steps,
          },
          null,
          2,
        ),
      );

      expect(zguiHost && Bun.which(zguiHost)).not.toBeNull();
      const result = runPreview(published.dist, fixture, scenario, previewOut);
      expectCleanPreview(result, 8, 18);
      const panelText = readCapture(
        previewOut,
        "plugin-panel-ai-quota-panel",
        "ai-reset-details",
      ).tree.nodes.map((node) => node.text);
      expect(panelText).toContain("45m");
      expect(panelText).toContain("2d");
      expect(panelText).toContain("Session reset");
      expect(panelText).toContain("1h 30m");
      expect(panelText).toContain("2h");
      expect(panelText).toContain("Full reset");
      expect(panelText).toContain("3d 4h");
      expect(panelText).toContain("Expired");
      expect(
        readCaptureFrame(previewOut, "niri-workspaces-dp-1", "niri-overview").layer?.namespace,
      ).toBe("z-shell-overlay");
      expect(
        readCaptureFrame(previewOut, "bar-backdrop-dp-1", "niri-backdrop").layer?.namespace,
      ).toBe("z-shell-backdrop");
      const niriSettingsCapture = readCapture(previewOut, "settings-window", "niri-settings");
      expect(
        niriSettingsCapture.tree.nodes.some((node) => node.text === "Config reload failed"),
      ).toBe(true);
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-config-status")?.text,
      ).toBe("Last config reload: failed · Managed include: missing");
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-config-root")?.text,
      ).toContain("/home/tester/.config/niri");
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-shadow-outputs")?.text,
      ).toContain("User output blocks appear before z-shell.kdl");
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-blur-protocol")?.text,
      ).toBe("None (solid fallback)");
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-xray-rule-status")
          ?.text,
      ).toBe("X-ray rule: not requested");
      expect(
        niriSettingsCapture.tree.nodes.find((node) => node.testId === "niri-stock-bind-note")?.text,
      ).toContain("Stock Niri binds Mod+D, Mod+V, and Mod+W");

      const pixelRgba = (image: ReturnType<typeof readCapture>["image"], x: number, y: number) => {
        const index = (y * image.width + x) * 4;
        return [
          image.data[index]!,
          image.data[index + 1]!,
          image.data[index + 2]!,
          image.data[index + 3]!,
        ];
      };
      for (const [mode, idleId, hoverId] of [
        ["floating", "floating-idle", "floating-hover"],
        ["docked", "docked-idle", "docked-hover"],
      ] as const) {
        const idle = readCapture(previewOut, "bar-dp-1", idleId);
        expect(idle.frame.layer?.namespace, `${mode} bar namespace`).toBe("z-shell-bar");
        const hovered = readCapture(previewOut, "bar-dp-1", hoverId);
        const slot = hovered.tree.nodes.find(
          (n) => n.testId === "bar-plugin-slot-ai-quota-bar",
        )!.boundsDevice!;
        const btn = hovered.tree.nodes.find(
          (n) => n.testId === "plugin-ai-usage-widget",
        )!.boundsDevice!;
        expect(btn.x, `${mode} btn.x`).toBe(slot.x + 1);
        expect(btn.y, `${mode} btn.y`).toBe(slot.y + 1);
        expect(btn.width, `${mode} btn.width`).toBe(slot.width - 2);
        expect(btn.height, `${mode} btn.height`).toBe(slot.height - 2);
        if (mode === "docked") {
          expect(slot.width).toBe(32);
          expect(slot.height).toBe(32);
          expect(btn.width).toBe(30);
          expect(btn.height).toBe(30);
        }

        const innerX = Math.round(btn.x + btn.width / 2);
        const innerY = Math.round(btn.y + 2);
        expect(
          pixelRgba(hovered.image, innerX, innerY),
          `${mode} hover highlight visible near top interior edge`,
        ).not.toEqual(pixelRgba(idle.image, innerX, innerY));

        for (const [corner, cx, cy] of [
          ["top-left", Math.round(btn.x), Math.round(btn.y)],
          ["top-right", Math.round(btn.x + btn.width - 1), Math.round(btn.y)],
          ["bottom-left", Math.round(btn.x), Math.round(btn.y + btn.height - 1)],
          ["bottom-right", Math.round(btn.x + btn.width - 1), Math.round(btn.y + btn.height - 1)],
        ] as const) {
          expect(
            pixelRgba(hovered.image, cx, cy),
            `${mode} ${corner} corner must remain clipped (not sharp 90deg rect)`,
          ).toEqual(pixelRgba(idle.image, cx, cy));
        }
      }
    } finally {
      cleanPreview();
      removeTempTree(tempDir);
    }
  });

  test("test inhibitor stub drives real z-shelld bus inhibitors and auto-cleans on abrupt disconnect", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-inhibitor-stub-live-"));
    const { daemonBin } = resolveBinaries();
    const configDir = join(tempDir, "config");
    const stateDir = join(tempDir, "state");
    const runtimeDir = join(tempDir, "runtime");
    const publicSock = join(runtimeDir, "bus.sock");
    const hostSock = join(runtimeDir, "host.sock");

    const daemon = Bun.spawn(
      [
        daemonBin,
        "--config-dir",
        configDir,
        "--state-dir",
        stateDir,
        "--runtime-dir",
        runtimeDir,
        "--socket",
        publicSock,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    let hostClient: ZShellClient | undefined;
    let observerClient: ZShellClient | undefined;
    let pluginTransport: Awaited<ReturnType<typeof connectUnixSocket>> | undefined;

    try {
      const deadline = Date.now() + 5000;
      while ((!existsSync(publicSock) || !existsSync(hostSock)) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(existsSync(publicSock)).toBe(true);
      expect(existsSync(hostSock)).toBe(true);

      pluginTransport = await connectUnixSocket(publicSock);
      const pluginClient = await ZShellClient.connect(pluginTransport, "inhibitor-stub-plugin");
      observerClient = await ZShellClient.connect(await connectUnixSocket(publicSock), "observer");
      hostClient = await ZShellClient.connect(await connectUnixSocket(hostSock), "host");

      const ctx = createPluginContext("acme/sleep-stub", pluginClient, {});
      let heldCookie: number | null = null;
      const stubScope = Scope.makeUnsafe("sequential");
      await Effect.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            yield* ctx.registerTopic("state", { active: false });
            yield* ctx.registerCommand("toggle", "Toggle stub inhibitor", ({ args }) =>
              Effect.gen(function* () {
                const wantOn = args[0] !== "off";
                if (wantOn && heldCookie === null) {
                  const acquired = yield* ctx.acquireInhibitor("sleep", "Stub sleep inhibit");
                  heldCookie = acquired.cookie;
                } else if (!wantOn && heldCookie !== null) {
                  yield* ctx.releaseInhibitor(heldCookie);
                  heldCookie = null;
                }
                yield* ctx.publishTopic("state", { active: heldCookie !== null });
                return { data: { cookieHeld: heldCookie !== null } };
              }),
            );
          }),
          stubScope,
        ),
      );

      const latestInhibitors: InhibitorEntry[][] = [];
      const sub = await observerClient.subscribe<InhibitorEntry[]>("inhibitors", (update) => {
        latestInhibitors.push(update.data);
      });
      expect(sub.snapshot.data).toEqual([]);

      // Invoke plugin.acme.sleep-stub.toggle from a second live bus client!
      const toggleResult = await observerClient.invokeCommand("plugin.acme.sleep-stub.toggle", [
        "on",
      ]);
      expect((toggleResult.data as { cookieHeld: boolean }).cookieHeld).toBe(true);

      // Wait for live inhibitors topic update containing acme/sleep-stub lease.
      const waitForInhibitor = async (expectedCount: number) => {
        const until = Date.now() + 3000;
        while (Date.now() < until) {
          const last = latestInhibitors.at(-1);
          if (last && last.length === expectedCount) {
            return last;
          }
          await Bun.sleep(20);
        }
        return latestInhibitors.at(-1) ?? [];
      };

      const activeList = await waitForInhibitor(1);
      expect(activeList.length).toBe(1);
      const owner = activeList[0]?.owner;
      expect(owner?.kind).toBe("plugin");
      if (owner?.kind === "plugin") {
        expect(owner.plugin_id).toBe("acme/sleep-stub");
      }
      expect(activeList[0]?.scope).toBe("sleep");

      // Abruptly sever the plugin's UDS connection without calling cleanup -> z-shelld MUST
      // automatically revoke the inhibitor lease AND clean up plugin topic/commands!
      pluginTransport.close();
      const clearedList = await waitForInhibitor(0);
      expect(clearedList).toEqual([]);

      const topicsAfter = await observerClient.listTopics();
      expect(topicsAfter.some((entry) => entry.topic === "plugin.acme.sleep-stub.state")).toBe(
        false,
      );

      // Verify z-shell/theme-bridges parses live z-shelld `theme` TopicSnapshot ({ scheme, dark })!
      const shojiSent: ShojiWmThemeRequest[] = [];
      const zenFiles = new Map<string, string>();
      const themeBridges = createThemeBridgesPlugin(
        makeThemeBridgesHostLayer({
          sendShojiWmTheme: (_sock, payload) =>
            Effect.sync(() => {
              shojiSent.push(payload);
            }),
          readFile: (path) => Effect.sync(() => zenFiles.get(path) ?? null),
          writeFileAtomic: (path, content) =>
            Effect.sync(() => {
              zenFiles.set(path, content);
            }),
          removeFile: (path) =>
            Effect.sync(() => {
              zenFiles.delete(path);
            }),
        }),
      );
      const themeCtx = createPluginContext(
        "z-shell/theme-bridges",
        observerClient,
        THEME_BRIDGES_DEFAULTS,
        {
          enable_shojiwm: true,
          shojiwm_socket: "/run/user/1000/shojiwm.sock",
          enable_zen_browser: true,
          zen_chrome_dir: "/tmp/zen-live/chrome",
        },
      );
      const themeScope = Scope.makeUnsafe("sequential");
      await Effect.runPromise(Scope.provide(themeBridges.setup(themeCtx), themeScope));
      expect(shojiSent.length).toBeGreaterThanOrEqual(1);
      expect(shojiSent[0]?.method).toBe("theme.set");
      expect(Object.keys(shojiSent[0]?.params.roles ?? {}).length).toBeGreaterThan(10);
      expect(zenFiles.get("/tmp/zen-live/chrome/userChrome.css")).toContain("--zen-primary-color:");

      const reapply = await hostClient.invokeCommand("plugin.z-shell.theme-bridges.reapply");
      const bridgeStatus = reapply.data as ThemeBridgesStatus;
      expect(bridgeStatus.shojiwm.state).toBe("applied");
      expect(bridgeStatus.zenBrowser.state).toBe("applied");
      await Effect.runPromise(Scope.close(themeScope, Exit.void));

      await sub.unsubscribe();
      await hostClient.invokeCommand("quit");
      await daemon.exited;
    } finally {
      pluginTransport?.close();
      observerClient?.close();
      hostClient?.close();
      daemon.kill();
      removeTempTree(tempDir);
    }
  }, 15_000);
});
