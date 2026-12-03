import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectLinkedZguiRoot } from "../resolve-zgui-host.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function removeTempTree(target: string): void {
  try {
    chmodSync(target, 0o700);
  } catch {
    // Ignore missing directory.
  }
  rmSync(target, { recursive: true, force: true });
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

async function createUnixSocket(path: string): Promise<() => void> {
  const server = createServer();
  await new Promise<void>((ok, err) => {
    server.once("error", err);
    server.listen(path, ok);
  });
  return () => void server.close();
}

function createFakeRepo(root: string, readyFlag: string): string {
  for (const dir of [
    "tools/systemd",
    "tools/pam.d",
    "target/release",
    "apps/shell/.zgui-generations/gen-1",
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const rel of [
    "install.sh",
    "tools/z-shell-session.sh",
    "tools/pam.d/z-shell",
    "tools/systemd/z-shelld.service.in",
    "tools/systemd/z-shell-ui.service.in",
  ]) {
    cpSync(join(REPO_ROOT, rel), join(root, rel));
  }
  for (const plugin of ["ai-usage", "niri", "theme-bridges"]) {
    const dest = join(root, "plugins", plugin);
    mkdirSync(dest, { recursive: true });
    cpSync(join(REPO_ROOT, "plugins", plugin, "plugin.toml"), join(dest, "plugin.toml"));
    cpSync(join(REPO_ROOT, "plugins", plugin, "src"), join(dest, "src"), { recursive: true });
  }
  for (const bin of ["z-shelld", "z-shell-pam-helper"]) {
    writeExecutable(join(root, "target/release", bin), `#!/usr/bin/env bash\necho "${bin} ok"\n`);
  }
  writeExecutable(
    join(root, "target/release/z-shell"),
    `#!/usr/bin/env bash\n[[ "\${*}" == *"status"* && -f ${JSON.stringify(readyFlag)} ]] && exit 0\nexit 1\n`,
  );
  writeFileSync(
    join(root, "apps/shell/.zgui-generations/gen-1/manifest.json"),
    '{"id":"dev.zshell.shell"}',
  );
  symlinkSync(".zgui-generations/gen-1", join(root, "apps/shell/dist"), "dir");

  const mockHost = join(root, "mock-zgui-host");
  writeExecutable(
    mockHost,
    `#!/usr/bin/env bash
[[ "\${1:-}" == "--version" ]] && echo '{"name":"zgui-host","version":"0.1.2","hostApiVersion":1,"schemaVersion":2}' && exit 0
[[ "\${1:-}" == "msg" ]] && { [[ -f ${JSON.stringify(readyFlag)} ]] && exit 0 || exit 1; }
exit 0
`,
  );
  return mockHost;
}

describe("install.sh and z-shell-session", () => {
  test("detectLinkedZguiRoot resolves link: Cargo workspace and ignores semver specs", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-linked-root-"));
    try {
      const upstream = join(tempDir, "zgui-js");
      mkdirSync(join(upstream, "crates/zgui-host"), { recursive: true });
      mkdirSync(join(upstream, "packages/build"), { recursive: true });
      writeFileSync(join(upstream, "Cargo.toml"), "[workspace]\n");
      writeFileSync(
        join(upstream, "crates/zgui-host/Cargo.toml"),
        '[package]\nname = "zgui-host"\n',
      );

      for (const [name, dep, expected] of [
        ["linked", "link:../zgui-js/packages/build", upstream],
        ["registry", "0.1.0", null],
      ] as const) {
        const dir = join(tempDir, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "package.json"),
          JSON.stringify({ devDependencies: { "@hewel/zgui-build": dep } }),
        );
        expect(detectLinkedZguiRoot(dir)).toBe(expected);
      }
    } finally {
      removeTempTree(tempDir);
    }
  });

  test("install.sh --skip-build installs dereferenced bundle, preserves config, gates auto-start, and uninstalls/purges", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-install-test-"));
    let closeWayland: (() => void) | null = null;
    try {
      const fakeRepo = join(tempDir, "repo");
      const startedMarker = join(tempDir, "session-started");
      const mockHost = createFakeRepo(fakeRepo, startedMarker);
      const xdgHome = join(tempDir, "home");
      const binDir = join(xdgHome, ".local/bin");
      const dataDir = join(xdgHome, ".local/share");
      const configDir = join(xdgHome, ".config");
      const stateDir = join(xdgHome, ".local/state");
      const cacheDir = join(xdgHome, ".cache");
      const runtimeDir = join(tempDir, "runtime");
      const systemdDir = join(configDir, "systemd/user");
      const pamDir = join(tempDir, "pam.d");
      mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

      const env = {
        ...process.env,
        HOME: xdgHome,
        XDG_BIN_HOME: binDir,
        XDG_DATA_HOME: dataDir,
        XDG_CONFIG_HOME: configDir,
        XDG_STATE_HOME: stateDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_RUNTIME_DIR: runtimeDir,
        WAYLAND_DISPLAY: "",
        NIRI_SOCKET: "",
        ZGUI_JS_HOST_EXECUTABLE: mockHost,
      };
      const runInstall = (args: string[], extraEnv: Record<string, string> = {}) =>
        Bun.spawnSync([join(fakeRepo, "install.sh"), ...args], {
          cwd: fakeRepo,
          env: { ...env, ...extraEnv },
          stdout: "pipe",
          stderr: "pipe",
        });

      expect(runInstall(["--no-start", "--restart"]).exitCode).toBe(2);
      const installRes = runInstall([
        "--skip-build",
        "--init-config",
        "--systemd-dir",
        systemdDir,
        "--pam-dir",
        pamDir,
      ]);
      expect(installRes.exitCode, installRes.stderr.toString()).toBe(0);

      for (const bin of ["z-shelld", "z-shell", "z-shell-pam-helper", "z-shell-session"]) {
        expect(existsSync(join(binDir, bin))).toBe(true);
      }
      const bundle = join(dataDir, "z-shell/bundle");
      expect(lstatSync(bundle).isSymbolicLink()).toBe(false);
      expect(existsSync(join(bundle, "manifest.json"))).toBe(true);
      expect(existsSync(join(dataDir, "z-shell/libexec/zgui-host"))).toBe(true);
      expect(existsSync(join(dataDir, "z-shell/bundled-plugins/ai-usage/plugin.toml"))).toBe(true);

      const pamFile = join(pamDir, "z-shell");
      expect(statSync(pamFile).mode & 0o777).toBe(0o644);
      expect(readFileSync(pamFile, "utf8")).toContain("auth");
      writeFileSync(pamFile, "# custom pam\n");

      const unitDaemon = readFileSync(join(systemdDir, "z-shelld.service"), "utf8");
      const unitUi = readFileSync(join(systemdDir, "z-shell-ui.service"), "utf8");
      expect(unitDaemon).toContain(`${binDir}/z-shelld`);
      expect(unitUi).toContain(`${binDir}/z-shell-session`);
      expect(unitUi).toContain("--ui-only");
      expect(unitUi).toContain("RestartPreventExitStatus=75");

      const settingsFile = join(configDir, "z-shell/settings.toml");
      expect(statSync(settingsFile).mode & 0o777).toBe(0o600);
      writeFileSync(settingsFile, "# custom edit\n");

      // Reinstall preserves customized PAM & settings and respects --no-systemd / --no-pam.
      const altSystemd = join(tempDir, "alt-systemd");
      const altPam = join(tempDir, "alt-pam.d");
      expect(runInstall(["--skip-build", "--no-systemd", "--pam-dir", pamDir]).exitCode).toBe(0);
      expect(readFileSync(pamFile, "utf8")).toBe("# custom pam\n");
      expect(
        runInstall([
          "--skip-build",
          "--init-config",
          "--no-systemd",
          "--systemd-dir",
          altSystemd,
          "--no-pam",
          "--pam-dir",
          altPam,
        ]).exitCode,
      ).toBe(0);
      expect(readFileSync(settingsFile, "utf8")).toBe("# custom edit\n");
      expect(existsSync(join(altSystemd, "z-shelld.service"))).toBe(false);
      expect(existsSync(join(altPam, "z-shell"))).toBe(false);

      // Active Wayland session auto-starts via z-shell-session unless --no-start is passed.
      closeWayland = await createUnixSocket(join(runtimeDir, "wayland-live"));
      writeExecutable(
        join(fakeRepo, "tools/z-shell-session.sh"),
        `#!/usr/bin/env bash\ntouch ${JSON.stringify(startedMarker)}\n`,
      );
      expect(
        runInstall(["--skip-build", "--no-systemd", "--no-pam", "--no-start"], {
          WAYLAND_DISPLAY: "wayland-live",
        }).exitCode,
      ).toBe(0);
      expect(existsSync(startedMarker)).toBe(false);
      const autoStart = runInstall(["--skip-build", "--no-systemd", "--no-pam"], {
        WAYLAND_DISPLAY: "wayland-live",
      });
      expect(autoStart.exitCode, autoStart.stderr.toString()).toBe(0);
      expect(existsSync(startedMarker)).toBe(true);

      // Read-only plugin bundle survives --uninstall and is removed by --purge.
      const roBundle = join(stateDir, "z-shell/plugins/bundles/z-shell__ai-usage/sha256_abc");
      mkdirSync(roBundle, { recursive: true });
      writeFileSync(join(roBundle, "plugin.toml"), 'id = "z-shell/ai-usage"\n', { mode: 0o444 });
      chmodSync(roBundle, 0o555);
      mkdirSync(join(cacheDir, "z-shell"), { recursive: true });
      writeFileSync(join(cacheDir, "z-shell/marker"), "cached");

      expect(
        runInstall(["--uninstall", "--systemd-dir", systemdDir, "--pam-dir", pamDir]).exitCode,
      ).toBe(0);
      for (const removed of [
        join(binDir, "z-shell-session"),
        join(dataDir, "z-shell"),
        join(systemdDir, "z-shelld.service"),
        pamFile,
      ]) {
        expect(existsSync(removed)).toBe(false);
      }
      expect(existsSync(settingsFile) && existsSync(roBundle)).toBe(true);

      expect(runInstall(["--uninstall", "--purge", "--systemd-dir", systemdDir]).exitCode).toBe(0);
      for (const purged of [
        join(configDir, "z-shell"),
        join(stateDir, "z-shell"),
        join(cacheDir, "z-shell"),
      ]) {
        expect(existsSync(purged)).toBe(false);
      }
    } finally {
      closeWayland?.();
      removeTempTree(tempDir);
    }
  });

  test("z-shell-session rejects invalid env, cleans stale sockets, exits 75 on live conflict, and stops standalone daemon", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-session-test-"));
    try {
      const binDir = join(tempDir, "bin");
      const dataDir = join(tempDir, "data");
      const runtimeBase = join(tempDir, "runtime");
      const cacheHome = join(tempDir, "cache");
      const bundleDir = join(dataDir, "bundle");
      const libexecDir = join(dataDir, "libexec");
      for (const dir of [binDir, bundleDir, libexecDir, runtimeBase])
        mkdirSync(dir, { recursive: true });
      writeFileSync(join(bundleDir, "manifest.json"), '{"id":"dev.zshell.shell"}');

      const sessionScript = join(binDir, "z-shell-session");
      writeExecutable(
        sessionScript,
        readFileSync(join(REPO_ROOT, "tools/z-shell-session.sh"), "utf8")
          .replaceAll("@BINDIR@", binDir)
          .replaceAll("@DATADIR@", dataDir),
      );
      const hostLog = join(tempDir, "host-args.log");
      writeExecutable(
        join(libexecDir, "zgui-host"),
        `#!/usr/bin/env bash
printf '%s\n' "$*" >> ${JSON.stringify(hostLog)}
[[ "\${1:-}" == "msg" ]] && { [[ "\${MOCK_PING_OK:-0}" == "1" ]] && exit 0 || exit 1; }
exit 0
`,
      );

      const baseEnv: Record<string, string> = {
        ...process.env,
        HOME: tempDir,
        XDG_RUNTIME_DIR: runtimeBase,
        XDG_CACHE_HOME: cacheHome,
        WAYLAND_DISPLAY: "wayland-test",
        NIRI_SOCKET: "",
      };

      const noRuntimeEnv = { ...baseEnv };
      delete noRuntimeEnv.XDG_RUNTIME_DIR;
      expect(Bun.spawnSync([sessionScript, "msg", "ping"], { env: noRuntimeEnv }).exitCode).toBe(1);
      expect(
        Bun.spawnSync([sessionScript, "msg", "ping"], {
          env: { ...baseEnv, WAYLAND_DISPLAY: "../escape" },
        }).exitCode,
      ).toBe(2);

      const uiSock = join(runtimeBase, "z-shell/ui-wayland-test.sock");
      expect(
        Bun.spawnSync([sessionScript, "msg", "panel", "launcher"], {
          env: { ...baseEnv, MOCK_PING_OK: "1" },
        }).exitCode,
      ).toBe(0);
      const recordedMsg = readFileSync(hostLog, "utf8").trim().split("\n").pop() ?? "";
      expect(recordedMsg).toContain(`--control-socket ${uiSock}`);
      expect(recordedMsg).toContain("panel launcher");
      expect(recordedMsg).not.toContain("--app-id");

      // Stale UI socket is unlinked and NIRI_SOCKET is forwarded when live.
      mkdirSync(join(runtimeBase, "z-shell"), { recursive: true, mode: 0o700 });
      writeFileSync(uiSock, "stale");
      const niriSock = join(tempDir, "niri.sock");
      const busSock = join(runtimeBase, "z-shell/bus-wayland-test.sock");
      const closeNiri = await createUnixSocket(niriSock);
      const closeBus = await createUnixSocket(busSock);
      writeExecutable(
        join(binDir, "z-shell"),
        '#!/usr/bin/env bash\n[[ "${*}" == *"status"* ]] && exit 0\nexit 1\n',
      );

      writeFileSync(hostLog, "");
      const reuseRes = Bun.spawnSync([sessionScript], {
        env: { ...baseEnv, MOCK_PING_OK: "0", NIRI_SOCKET: niriSock },
        stdout: "pipe",
        stderr: "pipe",
      });
      closeNiri();
      closeBus();
      expect(reuseRes.exitCode, reuseRes.stderr.toString()).toBe(0);
      expect(existsSync(uiSock)).toBe(false);
      const launchLine = readFileSync(hostLog, "utf8").trim().split("\n").at(-1) ?? "";
      for (const fragment of [
        "--pure-shell",
        `--bundle ${bundleDir}`,
        `--control-socket ${uiSock}`,
        `--bytecode-cache-dir ${join(cacheHome, "z-shell/plugin-bytecode")}`,
        `--bind-socket niri=${niriSock}`,
      ]) {
        expect(launchLine).toContain(fragment);
      }

      // Live UI socket causes exit 75 without unlinking.
      const closeBus2 = await createUnixSocket(busSock);
      const closeUi = await createUnixSocket(uiSock);
      expect(
        Bun.spawnSync([sessionScript], { env: { ...baseEnv, MOCK_PING_OK: "1" } }).exitCode,
      ).toBe(75);
      expect(existsSync(uiSock)).toBe(true);
      closeUi();
      closeBus2();

      // Standalone mode spawns z-shelld and terminates it when zgui-host exits.
      rmSync(uiSock, { force: true });
      rmSync(busSock, { force: true });
      const daemonState = join(tempDir, "daemon-stopped");
      writeExecutable(join(binDir, "z-shell"), "#!/usr/bin/env bash\nexit 1\n");
      writeExecutable(
        join(binDir, "z-shelld"),
        `#!/usr/bin/env bash
bun -e 'require("node:net").createServer().listen(process.argv[1]); setInterval(() => {}, 1000);' ${JSON.stringify(busSock)} &
CHILD=$!
trap 'kill -TERM "$CHILD" 2>/dev/null || true; wait "$CHILD" 2>/dev/null || true; echo stopped > ${JSON.stringify(daemonState)}; rm -f ${JSON.stringify(busSock)}; exit 0' TERM INT
wait "$CHILD"
`,
      );
      const standaloneRes = Bun.spawnSync([sessionScript], {
        env: baseEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(standaloneRes.exitCode, standaloneRes.stderr.toString()).toBe(0);
      expect(existsSync(daemonState)).toBe(true);
    } finally {
      removeTempTree(tempDir);
    }
  });
});
