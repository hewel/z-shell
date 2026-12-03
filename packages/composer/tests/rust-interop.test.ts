import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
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

import { composePlugins, parsePluginManifest } from "../src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

function removeTempTree(target: string): void {
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    chmodSync(current, 0o700);
    for (const name of readdirSync(current)) stack.push(join(current, name));
  }
  rmSync(target, { recursive: true, force: true });
}

function resolveCliBin(): string {
  const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(meta.exitCode, meta.stderr.toString()).toBe(0);
  const { target_directory } = JSON.parse(meta.stdout.toString()) as { target_directory: string };
  const cliBin = join(target_directory, "debug", "z-shell");
  if (!existsSync(cliBin)) throw new Error(`Missing ${cliBin}; run 'cargo build --bins' first`);
  return cliBin;
}

const SYNTHETIC_MANIFEST = `id = "acme/interop"
name = "Interop"
version = "1.0.0"
plugin_api = 1
[host_capabilities]
commands = ["ai-usagebar"]
image_prefixes = ["$XDG_RUNTIME_DIR/z-shell/media"]
unix_sockets = ["$XDG_RUNTIME_DIR/z-shell/bus-\${WAYLAND_DISPLAY}.sock"]
named_sockets = ["niri"]
[bus_permissions]
topics_read = ["settings"]
topics_publish = ["plugin.acme.interop.quotas"]
commands_register = ["plugin.acme.interop.refresh"]
display_power = true
kdl_read = ["niri"]
kdl_manage = ["niri"]
launcher_providers = ["acme/interop:search"]
[[launcher_provider]]
id = "search"
entry = "src/search.ts"
[[service]]
id = "collector"
entry = "src/collector.ts"
[[widget]]
id = "bar-ring"
entry = "src/bar-ring.tsx"
  [[widget.setting]]
  key = "compact"
  type = "boolean"
  default = true
`;

describe("Rust z-shell plugin CLI -> @z-shell/composer interop", () => {
  test("verifies Rust CLI add/audit/approve/enable/sync -> TS composePlugins parity on synthetic and all 3 first-party plugins", () => {
    const cliBin = resolveCliBin();
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-plugin-interop-"));
    const makeCli = (sub: string) => {
      const configDir = join(tempDir, sub, "config");
      const stateDir = join(tempDir, sub, "state");
      const run = (args: string[]) =>
        Bun.spawnSync(
          [cliBin, "--config-dir", configDir, "--state-dir", stateDir, "--json", ...args],
          { stdout: "pipe", stderr: "pipe" },
        );
      return { run, registryPath: join(stateDir, "plugins", "registry.json") };
    };

    try {
      // 1. Synthetic plugin: premature enable rejected, sync drops removed display_power grant, bus entry excluded from UI imports.
      const synthCli = makeCli("synthetic");
      const pluginDir = join(tempDir, "synthetic-plugin");
      mkdirSync(join(pluginDir, "src"), { recursive: true });
      const manifestPath = join(pluginDir, "plugin.toml");
      writeFileSync(manifestPath, SYNTHETIC_MANIFEST);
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

      expect(synthCli.run(["plugin", "add", "--path", pluginDir]).exitCode).toBe(0);
      expect(synthCli.run(["plugin", "enable", "acme/interop"]).exitCode).not.toBe(0);
      for (const action of ["audit", "approve", "enable"] as const) {
        const res = synthCli.run(["plugin", action, "acme/interop"]);
        expect(res.exitCode, `${action}: ${res.stderr.toString()}`).toBe(0);
      }
      writeFileSync(manifestPath, SYNTHETIC_MANIFEST.replace("display_power = true\n", ""));
      expect(synthCli.run(["plugin", "sync", "acme/interop"]).exitCode).toBe(0);

      const synthOut = join(tempDir, "out-synthetic");
      const synthReport = composePlugins({
        registryPath: synthCli.registryPath,
        outDir: synthOut,
        candidateId: "interop-cand-1",
        entryInstances: [
          { pluginId: "acme/interop", entryId: "acme/interop:search", instanceId: "not-a-surface" },
          {
            pluginId: "acme/interop",
            entryId: "acme/interop:bar-ring",
            instanceId: "dp1-ring",
            outputId: "DP-1",
            settings: { compact: true },
          },
        ],
      });
      expect(synthReport).toMatchObject({
        status: "candidate_published",
        nativeAcceptance: null,
        capabilityUnion: {
          commands: ["ai-usagebar"],
          imagePrefixes: ["$XDG_RUNTIME_DIR/z-shell/media"],
          unixSockets: ["$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock"],
          namedSockets: ["niri"],
        },
      });
      expect(
        "sessionLock" in
          JSON.parse(readFileSync(join(synthOut, "manifest-capabilities.json"), "utf8")),
      ).toBe(false);

      const { services, entryImports } = require(join(synthOut, "composed-plugins.ts"));
      expect(services[0]).toMatchObject({
        contentDigest: synthReport.pluginDigests["acme/interop"],
        approvedBusPermissions: {
          kdlRead: ["niri"],
          kdlManage: ["niri"],
          launcherProviders: ["acme/interop:search"],
        },
      });
      expect(services[0].approvedBusPermissions).not.toHaveProperty("displayPower");
      expect(Object.keys(entryImports)).not.toContain("acme/interop:search");
      expect(synthReport.entryInstances.map((i) => i.instanceId)).toEqual(["dp1-ring"]);

      // 2. All 3 real first-party plugins end-to-end through Rust CLI -> TS composer.
      const fpCli = makeCli("first-party");
      const firstParty = ["ai-usage", "theme-bridges", "niri"] as const;
      for (const name of firstParty) {
        const id = `z-shell/${name}`;
        expect(
          fpCli.run(["plugin", "add", "--path", join(REPO_ROOT, "plugins", name)]).exitCode,
        ).toBe(0);
        for (const action of ["audit", "approve", "enable"] as const) {
          const res = fpCli.run(["plugin", action, id]);
          expect(res.exitCode, `${action} ${id}: ${res.stderr.toString()}`).toBe(0);
        }
      }

      const fpOut = join(tempDir, "out-first-party");
      const fpReport = composePlugins({
        registryPath: fpCli.registryPath,
        outDir: fpOut,
        candidateId: "fp-1",
      });
      expect(fpReport.status).toBe("candidate_published");
      expect(Object.keys(fpReport.pluginDigests).sort()).toEqual([
        "z-shell/ai-usage",
        "z-shell/niri",
        "z-shell/theme-bridges",
      ]);
      expect(
        parsePluginManifest(join(REPO_ROOT, "plugins", "niri")).busPermissions.displayPower,
      ).toBe(true);
      const registry = JSON.parse(readFileSync(fpCli.registryPath, "utf8"));
      expect(registry.plugins["z-shell/niri"].approval.capabilities.bus.displayPower).toBe(true);
      expect(
        registry.plugins["z-shell/theme-bridges"].approval.capabilities.bus,
      ).not.toHaveProperty("displayPower");

      const fpCaps = JSON.parse(
        readFileSync(join(fpOut, "manifest-capabilities.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(fpCaps).toEqual({
        commands: ["ai-usagebar"],
        namedSockets: ["niri"],
        shellSurfaces: true,
        controlChannel: true,
        unixSockets: ["$XDG_RUNTIME_DIR/shojiwm-${WAYLAND_DISPLAY}.sock"],
      });
      expect("sessionLock" in fpCaps).toBe(false);
    } finally {
      removeTempTree(tempDir);
    }
  });
});
