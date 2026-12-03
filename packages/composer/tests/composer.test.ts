import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildShellApplication } from "../src/build.ts";
import {
  assertCapabilityApproval,
  diffCapabilities,
  normalizeCapabilities,
  normalizeHostCapabilities,
  unionHostCapabilities,
} from "../src/capabilities.ts";
import { composePlugins } from "../src/compose.ts";
import { computeContentDigest } from "../src/digest.ts";
import { parsePluginManifest } from "../src/manifest.ts";

const temporaryDirectories: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "z-shell-composer-"));
  temporaryDirectories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const validManifest = `id = "z-shell/example"
name = "Example Plugin"
version = "1.2.3"
plugin_api = 1
[host_capabilities]
commands = ["notify-send"]
image_prefixes = ["/tmp/plugin-images"]
[bus_permissions]
topics_read = ["settings"]
topics_publish = ["plugin.z-shell.example.state"]
commands_register = ["plugin.z-shell.example.ping"]
[[setting]]
key = "refresh_seconds"
type = "integer"
default = 300
min = 30
max = 3600
[[setting]]
key = "token"
type = "string"
default = "do-not-export"
secret = true
[[service]]
id = "worker"
entry = "src/worker.ts"
title = "Background Worker"
[[widget]]
id = "indicator"
entry = "src/indicator.tsx"
  [[widget.setting]]
  key = "compact"
  type = "boolean"
  default = true
`;

function writePlugin(root: string, manifest = validManifest): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "plugin.toml"), manifest);
  writeFileSync(join(root, "src", "worker.ts"), "export default function worker() {}\n");
  writeFileSync(join(root, "src", "indicator.tsx"), "export default function Indicator() {}\n");
}

function setupComposeCase(
  options: {
    manifest?: string;
    settings?: string;
    enabled?: boolean;
    revoked?: boolean;
    expandRequested?: boolean;
    migrationReapprovalRequired?: boolean;
    separateBundle?: boolean;
  } = {},
) {
  const base = tempDir();
  const root = join(base, "plugin");
  const outDir = join(base, "out");
  const registryPath = join(base, "registry.json");
  const settingsPath = join(base, "settings.toml");
  const manifestSource = options.manifest ?? validManifest;
  writePlugin(root, manifestSource);
  if (options.settings !== undefined) writeFileSync(settingsPath, options.settings);

  const bundleRoot = options.separateBundle ? join(base, "bundle") : root;
  if (options.separateBundle) writePlugin(bundleRoot, manifestSource);

  const manifest = parsePluginManifest(root);
  const approved = normalizeCapabilities({
    host: manifest.hostCapabilities,
    bus: manifest.busPermissions,
  });
  const requested = options.expandRequested
    ? normalizeCapabilities({
        host: { ...approved.host, commands: [...(approved.host.commands ?? []), "unapproved-cmd"] },
        bus: approved.bus,
      })
    : approved;
  const digest = computeContentDigest(bundleRoot);
  const sourceIdentity = `path:${root}`;
  writeFileSync(
    registryPath,
    JSON.stringify({
      schema_version: 2,
      desired_revision: 3,
      plugins: {
        [manifest.id]: {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          plugin_api: manifest.pluginApi,
          shared_runtime_abi: "1.0",
          source: { kind: "path", root, bundle_path: bundleRoot },
          source_identity: sourceIdentity,
          content_digest: digest,
          enabled: options.enabled ?? true,
          revoked: options.revoked ?? false,
          migration_reapproval_required: options.migrationReapprovalRequired ?? false,
          requested_capabilities: requested,
          approval: options.migrationReapprovalRequired
            ? null
            : { content_digest: digest, source_identity: sourceIdentity, capabilities: approved },
        },
      },
    }),
  );
  return { root, bundleRoot, outDir, registryPath, settingsPath };
}

describe("capabilities & manifest security", () => {
  test("normalizes, unions, diffs, and enforces monotonic capability approvals", () => {
    expect(
      normalizeHostCapabilities({
        commands: ["zsh", "notify-send", "zsh"],
        imagePrefixes: ["/tmp/images", "/tmp/images"],
        namedSockets: ["niri", "hyprland_ipc-1", "niri"],
        unixSockets: [],
        shellSurfaces: false,
        controlChannel: true,
      }),
    ).toEqual({
      commands: ["notify-send", "zsh"],
      imagePrefixes: ["/tmp/images"],
      namedSockets: ["hyprland_ipc-1", "niri"],
      controlChannel: true,
    });
    expect(
      unionHostCapabilities([
        { commands: ["zsh"], namedSockets: ["niri", "shared"], shellSurfaces: true },
        {
          commands: ["notify-send"],
          namedSockets: ["hyprland_ipc-1", "shared"],
          imagePrefixes: ["/"],
        },
      ]),
    ).toEqual({
      commands: ["notify-send", "zsh"],
      imagePrefixes: ["/"],
      namedSockets: ["hyprland_ipc-1", "niri", "shared"],
      shellSurfaces: true,
    });
    expect(JSON.stringify(unionHostCapabilities([{}]))).not.toContain("sessionLock");

    const approved = {
      host: { commands: ["notify-send"], namedSockets: ["niri", "old_socket"] },
      bus: { topicsRead: ["settings"], kdlRead: ["niri"] },
    };
    const expanded = {
      host: { commands: ["notify-send", "zsh"], namedSockets: ["niri", "hyprland_ipc-1"] },
      bus: {
        topicsRead: [],
        commandsRegister: ["plugin.z-shell.example.ping"],
        kdlManage: ["niri"],
        launcherProviders: ["acme/tools:search"],
      },
    };
    expect(diffCapabilities(approved, expanded)).toEqual({
      added: {
        host: { commands: ["zsh"], namedSockets: ["hyprland_ipc-1"] },
        bus: {
          commandsRegister: ["plugin.z-shell.example.ping"],
          kdlManage: ["niri"],
          launcherProviders: ["acme/tools:search"],
        },
      },
      removed: {
        host: { namedSockets: ["old_socket"] },
        bus: { topicsRead: ["settings"], kdlRead: ["niri"] },
      },
      requiresApproval: true,
    });
    expect(() => assertCapabilityApproval(expanded, approved)).toThrow();
    expect(() => assertCapabilityApproval(expanded, expanded)).not.toThrow();
    expect(() =>
      assertCapabilityApproval({ host: { namedSockets: ["niri"] }, bus: {} }, approved),
    ).not.toThrow();
    expect(diffCapabilities(approved, { host: {}, bus: {} }).requiresApproval).toBe(false);
  });

  test("rejects invalid host templates, sessionLock, KDL/launcher scopes, and width_tier", async () => {
    const validPaths = [
      "$XDG_RUNTIME_DIR/z-shell/media",
      "$XDG_RUNTIME_DIR/z-shell/bus-${WAYLAND_DISPLAY}.sock",
      "$HOME/.cache/$WAYLAND_DISPLAY",
      "$XDG_DATA_HOME/icons",
      "$XDG_RUNTIME_DIR",
    ];
    for (const field of ["imagePrefixes", "unixSockets"] as const) {
      expect(normalizeHostCapabilities({ [field]: validPaths })).toEqual({
        [field]: [...validPaths].sort(),
      });
      for (const bad of [
        "$OTHER/foo",
        "$XDG_RUNTIME_DIR/../escape",
        "$XDG_RUNTIME_DIR/foo$BAR",
        "$XDG_RUNTIME_DIR/",
      ]) {
        expect(() => normalizeHostCapabilities({ [field]: [bad] })).toThrow();
      }
    }
    for (const bad of ["1bad", "bad name", `a${"1".repeat(64)}`]) {
      expect(() => normalizeHostCapabilities({ namedSockets: [bad] })).toThrow();
    }
    for (const key of ["sessionLock", "session_lock"] as const) {
      await expect(
        buildShellApplication({ appDirectory: "/unused", extraCapabilities: { [key]: true } }),
      ).rejects.toThrow();
    }

    const withLauncher = `${validManifest}[[launcher_provider]]\nid = "search"\nentry = "src/worker.ts"\n[[panel]]\nid = "pop"\nentry = "src/indicator.tsx"\nwidth_tier = "compact"\n`;
    const root = tempDir();
    writePlugin(
      root,
      withLauncher.replace(
        "[bus_permissions]",
        '[bus_permissions]\nkdl_read = ["_a1-b_"]\nkdl_manage = ["niri"]\nlauncher_providers = ["z-shell/example:search"]',
      ),
    );
    const parsed = parsePluginManifest(root);
    expect(parsed.busPermissions).toMatchObject({
      kdlRead: ["_a1-b_"],
      kdlManage: ["niri"],
      launcherProviders: ["z-shell/example:search"],
    });
    expect(parsed.entries.find((e) => e.id === "pop")?.widthTier).toBe("compact");

    for (const badManifest of [
      validManifest.replace("[host_capabilities]", "[host_capabilities]\nsession_lock = true"),
      validManifest.replace("[host_capabilities]", "[host_capabilities]\nsessionLock = true"),
      withLauncher.replace("[bus_permissions]", '[bus_permissions]\nkdl_read = ["../niri"]'),
      withLauncher.replace("[bus_permissions]", '[bus_permissions]\nkdl_manage = ["-niri"]'),
      withLauncher.replace("[bus_permissions]", '[bus_permissions]\nkdl_manage = ["Niri"]'),
      withLauncher.replace(
        "[bus_permissions]",
        '[bus_permissions]\nlauncher_providers = ["other/example:search"]',
      ),
      withLauncher.replace(
        "[bus_permissions]",
        '[bus_permissions]\nlauncher_providers = ["z-shell/example:worker"]',
      ),
      withLauncher.replace(
        "[bus_permissions]",
        '[bus_permissions]\nlauncher_providers = ["z-shell/example:undeclared"]',
      ),
      validManifest.replace(
        'entry = "src/indicator.tsx"',
        'entry = "src/indicator.tsx"\nwidth_tier = "compact"',
      ),
      `${validManifest}[[panel]]\nid = "bad"\nentry = "src/indicator.tsx"\nwidth_tier = "wide"\n`,
    ]) {
      writePlugin(root, badManifest);
      expect(() => parsePluginManifest(root)).toThrow();
    }
  });
});

describe("digest & symlink containment", () => {
  test("computeContentDigest matches the golden byte-stream vector and ignores .git", () => {
    const root = tempDir();
    mkdirSync(join(root, "nested"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, "a.txt"), "alpha\n");
    writeFileSync(join(root, "nested", "b.bin"), Buffer.from([0, 1, 255]));
    writeFileSync(join(root, ".git", "ignored"), "not hashed");

    const golden = "sha256:cd5749f5a5d58859370dd22510e17987d9ce90810b1f3367ffadb2359891c2b5";
    expect(computeContentDigest(root)).toBe(golden);
    writeFileSync(join(root, ".git", "ignored"), "changed");
    expect(computeContentDigest(root)).toBe(golden);
  });

  test("rejects symlinks escaping the plugin root in plugin.toml, entry paths, and digest walks", () => {
    const outside = tempDir();
    writeFileSync(join(outside, "escaped.toml"), validManifest);
    writeFileSync(join(outside, "escape.ts"), "export default 1;\n");

    const manifestEscape = tempDir();
    symlinkSync(join(outside, "escaped.toml"), join(manifestEscape, "plugin.toml"));
    expect(() => parsePluginManifest(manifestEscape)).toThrow();

    const entryEscape = tempDir();
    writePlugin(entryEscape);
    rmSync(join(entryEscape, "src", "worker.ts"));
    symlinkSync(join(outside, "escape.ts"), join(entryEscape, "src", "worker.ts"));
    expect(() => parsePluginManifest(entryEscape)).toThrow();

    const digestEscape = tempDir();
    symlinkSync(join(outside, "escape.ts"), join(digestEscape, "escape"));
    expect(() => computeContentDigest(digestEscape)).toThrow();
  });
});

describe("composePlugins & buildShellApplication", () => {
  test("composes loadable services/instances, redacts secrets, and allows settings for disabled plugins", async () => {
    const settings =
      '[plugin_settings."z-shell/example"]\nrefresh_seconds = 60\ntoken = "instance-secret"\n';
    const { root, outDir, registryPath, settingsPath } = setupComposeCase({ settings });
    const report = composePlugins({
      registryPath,
      outDir,
      candidateId: "candidate-smoke",
      settingsPath,
      entryInstances: [
        {
          pluginId: "z-shell/example",
          entryId: "z-shell/example:indicator",
          instanceId: "bar-dp-1",
          outputId: "DP-1",
          settings: { compact: false },
        },
        {
          pluginId: "z-shell/example",
          entryId: "z-shell/example:indicator",
          instanceId: "bar-hdmi-a-1",
          outputId: "HDMI-A-1",
          settings: { compact: true },
        },
      ],
    });

    const source = readFileSync(join(outDir, "composed-plugins.ts"), "utf8");
    const reportRaw = readFileSync(join(outDir, "compose-report.json"), "utf8");
    expect(source).not.toContain("instance-secret");
    expect(source).not.toContain("do-not-export");
    expect(reportRaw).not.toContain("instance-secret");
    expect(JSON.parse(readFileSync(join(outDir, "manifest-capabilities.json"), "utf8"))).toEqual({
      commands: ["notify-send"],
      imagePrefixes: ["/tmp/plugin-images"],
    });
    expect(JSON.parse(reportRaw)).toMatchObject({
      candidateId: "candidate-smoke",
      status: "candidate_published",
      nativeAcceptance: null,
      pluginDigests: { "z-shell/example": computeContentDigest(root) },
    });

    const generated = await import(join(outDir, "composed-plugins.ts"));
    expect(generated.default.services).toHaveLength(1);
    expect(generated.default.services[0].pluginSettings).toEqual({ refresh_seconds: 60 });
    expect(generated.default.services[0].settings).toEqual({});
    expect(generated.default.entryInstances.map((i: { outputId: string }) => i.outputId)).toEqual([
      "DP-1",
      "HDMI-A-1",
    ]);
    expect(generated.default.entryInstances.map((i: { settings: unknown }) => i.settings)).toEqual([
      { compact: false },
      { compact: true },
    ]);
    expect(report.status).toBe("candidate_published");

    const disabled = setupComposeCase({ enabled: false, settings });
    expect(
      composePlugins({
        registryPath: disabled.registryPath,
        outDir: disabled.outDir,
        candidateId: "cand-disabled",
        settingsPath: disabled.settingsPath,
      }).plugins,
    ).toHaveLength(0);
  });

  test("fails closed on unapproved expansion, revocation, digest drift, and v2 migration re-approval", () => {
    const v2Ok = setupComposeCase({ separateBundle: true });
    expect(
      composePlugins({ registryPath: v2Ok.registryPath, outDir: v2Ok.outDir, candidateId: "v2-ok" })
        .plugins,
    ).toHaveLength(1);

    const cases = [
      setupComposeCase({ expandRequested: true }),
      setupComposeCase({ revoked: true }),
      setupComposeCase({ separateBundle: true, migrationReapprovalRequired: true }),
    ];
    const tampered = setupComposeCase();
    writeFileSync(join(tampered.root, "src", "worker.ts"), "tampered\n");
    cases.push(tampered);

    for (const c of cases) {
      expect(() =>
        composePlugins({ registryPath: c.registryPath, outDir: c.outDir, candidateId: "fail" }),
      ).toThrow();
    }
  });

  test("rejects undeclared shared/instance settings while dropping legacy enable_chrome_blur only for z-shell/niri", () => {
    for (const instanceOverride of [false, true]) {
      const c = setupComposeCase({
        settings: instanceOverride
          ? ""
          : '[plugin_settings."z-shell/example"]\nundeclared = true\n',
      });
      expect(() =>
        composePlugins({
          registryPath: c.registryPath,
          outDir: c.outDir,
          candidateId: "cand-settings",
          settingsPath: c.settingsPath,
          entryInstances: [
            {
              pluginId: "z-shell/example",
              entryId: "z-shell/example:indicator",
              instanceId: "bar",
              settings: instanceOverride ? { undeclared: true } : {},
            },
          ],
        }),
      ).toThrow();
    }

    const niri = setupComposeCase({
      manifest:
        'id = "z-shell/niri"\nname = "Niri"\nversion = "0.1.0"\nplugin_api = 1\n[[service]]\nid = "service"\nentry = "src/worker.ts"\ntitle = "Niri"\n[[setting]]\nkey = "disable_chrome_xray"\ntype = "boolean"\ndefault = false\n',
      settings: '[plugin_settings."z-shell/niri"]\nenable_chrome_blur = true\n',
    });
    expect(
      composePlugins({
        registryPath: niri.registryPath,
        outDir: niri.outDir,
        candidateId: "cand-niri",
        settingsPath: niri.settingsPath,
      }).plugins[0]?.settings,
    ).toEqual({ disable_chrome_xray: false });

    const other = setupComposeCase({
      settings: '[plugin_settings."z-shell/example"]\nenable_chrome_blur = false\n',
    });
    expect(() =>
      composePlugins({
        registryPath: other.registryPath,
        outDir: other.outDir,
        candidateId: "cand-other",
        settingsPath: other.settingsPath,
      }),
    ).toThrow();
  });

  test("buildShellApplication accepts composed host capabilities and rejects invalid capability entries", async () => {
    const c = setupComposeCase({
      manifest: validManifest.replace(
        'image_prefixes = ["/tmp/plugin-images"]',
        'image_prefixes = ["/", "/tmp/plugin-images"]\nunix_sockets = ["/run/user/1000/plugin.sock"]',
      ),
    });
    composePlugins({ registryPath: c.registryPath, outDir: c.outDir, candidateId: "cand-schema" });

    const appDirectory = tempDir();
    mkdirSync(join(appDirectory, "src"));
    symlinkSync(
      join(import.meta.dir, "../../../node_modules"),
      join(appDirectory, "node_modules"),
      "dir",
    );
    writeFileSync(
      join(appDirectory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          types: [],
          skipLibCheck: true,
        },
        include: ["src"],
      }),
    );
    writeFileSync(
      join(appDirectory, "src/main.tsx"),
      'import { createSignal } from "solid-js";\nexport const hostApiVersion = 1;\nexport function mount() { createSignal(0); }\n',
    );

    const capabilitiesFile = join(c.outDir, "manifest-capabilities.json");
    const build = () => buildShellApplication({ appDirectory, capabilitiesFile });
    const { manifest } = await build();
    expect(normalizeHostCapabilities(manifest.capabilities)).toEqual({
      commands: ["notify-send"],
      imagePrefixes: ["/", "/tmp/plugin-images"],
      unixSockets: ["/run/user/1000/plugin.sock"],
    });

    for (const invalid of [{ commands: ["bad\ncommand"] }, { unixSockets: ["relative.sock"] }]) {
      expect(() => normalizeHostCapabilities(invalid)).toThrow();
      writeFileSync(capabilitiesFile, JSON.stringify(invalid));
      await expect(build()).rejects.toThrow();
    }
  });
});
