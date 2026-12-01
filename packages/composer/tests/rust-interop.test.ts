import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { composePlugins } from "../src/index.ts";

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

describe("Rust z-shell plugin CLI -> @z-shell/composer interop", () => {
  test("composes a plugin registered, audited, approved, and enabled by Rust z-shell plugin CLI", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-plugin-interop-"));

    try {
      const build = Bun.spawnSync(["cargo", "build", "--bin", "z-shell"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode).toBe(0);

      const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
        cwd: repoRoot,
        stdout: "pipe",
      });
      const targetDir = (JSON.parse(meta.stdout.toString()) as { target_directory: string })
        .target_directory;
      const cliBin = join(targetDir, "debug", "z-shell");

      const configDir = join(tempDir, "config");
      const stateDir = join(tempDir, "state");
      const pluginDir = join(tempDir, "ai-usage-plugin");
      mkdirSync(join(pluginDir, "src"), { recursive: true });

      writeFileSync(
        join(pluginDir, "plugin.toml"),
        [
          'id = "z-shell/ai-usage"',
          'name = "AI Usage"',
          'version = "1.0.0"',
          "plugin_api = 1",
          'author = "z-shell"',
          'license = "MIT"',
          "",
          "[host_capabilities]",
          'commands = ["ai-usagebar"]',
          'image_prefixes = ["$XDG_RUNTIME_DIR/z-shell/media"]',
          'unix_sockets = ["$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock"]',
          'named_sockets = ["niri"]',
          "shell_surfaces = false",
          "control_channel = false",
          "",
          "[bus_permissions]",
          'topics_read = ["settings"]',
          'topics_publish = ["plugin.z-shell.ai-usage.quotas"]',
          'commands_register = ["plugin.z-shell.ai-usage.refresh"]',
          "inhibitors = false",
          "display_power = true",
          'kdl_read = ["niri"]',
          'kdl_manage = ["niri"]',
          'launcher_providers = ["z-shell/ai-usage:search"]',
          "",
          "[[launcher_provider]]",
          'id = "search"',
          'entry = "src/search.ts"',
          "",
          "[[setting]]",
          'key = "refresh_seconds"',
          'type = "integer"',
          "default = 300",
          "min = 30",
          "max = 3600",
          "",
          "[[service]]",
          'id = "collector"',
          'entry = "src/collector.ts"',
          'title = "Quota Collector"',
          "",
          "[[widget]]",
          'id = "bar-ring"',
          'entry = "src/bar-ring.tsx"',
          'title = "Quota Ring"',
          "",
          "  [[widget.setting]]",
          '  key = "compact"',
          '  type = "boolean"',
          "  default = true",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(pluginDir, "src", "collector.ts"),
        "export default function collector() {}\n",
      );
      writeFileSync(
        join(pluginDir, "src", "bar-ring.tsx"),
        "export default function barRing() { return null; }\n",
      );
      writeFileSync(
        join(pluginDir, "src", "search.ts"),
        'throw new Error("Bus entry must not be imported");\n',
      );

      const runCli = (args: string[]) =>
        Bun.spawnSync(
          [cliBin, "--config-dir", configDir, "--state-dir", stateDir, "--json", ...args],
          { stdout: "pipe", stderr: "pipe" },
        );

      // 1. Add local path plugin via Rust CLI
      const addRes = runCli(["plugin", "add", "--path", pluginDir]);
      expect(addRes.exitCode, addRes.stderr.toString()).toBe(0);

      // 2. Enable before approve must fail loudly
      const prematureEnable = runCli(["plugin", "enable", "z-shell/ai-usage"]);
      expect(prematureEnable.exitCode).not.toBe(0);

      // 3. Audit, approve, then enable via Rust CLI
      const auditRes = runCli(["plugin", "audit", "z-shell/ai-usage"]);
      expect(auditRes.exitCode, auditRes.stderr.toString()).toBe(0);

      const approveRes = runCli(["plugin", "approve", "z-shell/ai-usage"]);
      expect(approveRes.exitCode, approveRes.stderr.toString()).toBe(0);

      const enableRes = runCli(["plugin", "enable", "z-shell/ai-usage"]);
      expect(enableRes.exitCode, enableRes.stderr.toString()).toBe(0);

      // Sync preserves the historical approval but must not expose a removed grant.
      const manifest = join(pluginDir, "plugin.toml");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace("display_power = true\n", ""));
      const syncRes = runCli(["plugin", "sync", "z-shell/ai-usage"]);
      expect(syncRes.exitCode, syncRes.stderr.toString()).toBe(0);

      // 4. Bun @z-shell/composer reads the exact Rust-generated registry.json and verifies SHA-256 parity!
      const registryPath = join(stateDir, "plugins", "registry.json");
      const outDir = join(tempDir, "out");
      const report = composePlugins({
        registryPath,
        outDir,
        candidateId: "interop-cand-1",
        entryInstances: [
          {
            pluginId: "z-shell/ai-usage",
            entryId: "z-shell/ai-usage:search",
            instanceId: "not-a-surface",
          },
          {
            pluginId: "z-shell/ai-usage",
            entryId: "z-shell/ai-usage:bar-ring",
            instanceId: "dp1-ring",
            outputId: "DP-1",
            settings: { compact: true },
          },
          {
            pluginId: "z-shell/ai-usage",
            entryId: "z-shell/ai-usage:bar-ring",
            instanceId: "hdmi-ring",
            outputId: "HDMI-A-1",
            settings: { compact: false },
          },
        ],
      });

      expect(report.status).toBe("candidate_published");
      expect(report.nativeAcceptance).toBeNull();
      expect(report.capabilityUnion).toEqual({
        commands: ["ai-usagebar"],
        imagePrefixes: ["$XDG_RUNTIME_DIR/z-shell/media"],
        unixSockets: ["$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock"],
        namedSockets: ["niri"],
      });

      const manifestCaps = JSON.parse(
        readFileSync(join(outDir, "manifest-capabilities.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(manifestCaps).toEqual({
        commands: ["ai-usagebar"],
        imagePrefixes: ["$XDG_RUNTIME_DIR/z-shell/media"],
        unixSockets: ["$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock"],
        namedSockets: ["niri"],
      });
      expect("sessionLock" in manifestCaps).toBe(false);

      const composedSource = readFileSync(join(outDir, "composed-plugins.ts"), "utf8");
      expect(composedSource).toContain("dp1-ring");
      expect(composedSource).toContain("hdmi-ring");
      expect(composedSource).toContain("collector");
      const { services, entryImports } = require(join(outDir, "composed-plugins.ts"));
      expect(services[0]).toMatchObject({
        contentDigest: report.pluginDigests["z-shell/ai-usage"],
        approvedBusPermissions: {
          kdlRead: ["niri"],
          kdlManage: ["niri"],
          launcherProviders: ["z-shell/ai-usage:search"],
        },
      });
      expect(services[0].approvedBusPermissions).not.toHaveProperty("displayPower");
      expect(Object.keys(entryImports)).not.toContain("z-shell/ai-usage:search");
      expect(report.entryInstances.map((instance) => instance.instanceId)).not.toContain(
        "not-a-surface",
      );
    } finally {
      removeTempTree(tempDir);
    }
  });
});
