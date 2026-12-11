import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectBuiltHostExecutable } from "../resolve-zgui-host.ts";
import {
  findLocalLinkSpecs,
  inspectUpstreamState,
  REGISTRY_LOCKSTEP_PACKAGES,
  resolveRegistryDistTag,
  switchManifestsToLocal,
  switchManifestsToNpm,
  validateUpstreamCheckout,
} from "../zgui-upstream.ts";

function writeExecutable(filePath: string, mtimeSec: number): void {
  writeFileSync(filePath, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  chmodSync(filePath, 0o755);
  utimesSync(filePath, mtimeSec, mtimeSec);
}

function createMockRepos(tempDir: string): {
  readonly shellRoot: string;
  readonly upstreamRoot: string;
} {
  const shellRoot = join(tempDir, "z-shell");
  const upstreamRoot = join(tempDir, "zgui-js");

  for (const dir of [
    join(shellRoot, "apps/shell"),
    join(shellRoot, "packages/composer"),
    join(upstreamRoot, "crates/zgui-host"),
    join(upstreamRoot, "packages/ui"),
    join(upstreamRoot, "packages/services"),
    join(upstreamRoot, "packages/build"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(join(upstreamRoot, "Cargo.toml"), "[workspace]\n");
  writeFileSync(
    join(upstreamRoot, "crates/zgui-host/Cargo.toml"),
    '[package]\nname = "zgui-host"\n',
  );
  for (const [pkgDir, pkgName] of [
    ["packages/ui", "@hewel/zgui"],
    ["packages/services", "@hewel/zgui-services"],
    ["packages/build", "@hewel/zgui-build"],
  ] as const) {
    writeFileSync(
      join(upstreamRoot, pkgDir, "package.json"),
      JSON.stringify({ name: pkgName, version: "0.2.3" }, null, 2),
    );
  }

  writeFileSync(
    join(shellRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "z-shell",
        private: true,
        devDependencies: {
          "@hewel/zgui": "0.2.3",
          "@hewel/zgui-build": "0.2.3",
          "@hewel/zgui-cli": "0.2.3",
          "@hewel/zgui-services": "0.2.3",
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(shellRoot, "apps/shell/package.json"),
    `${JSON.stringify(
      {
        name: "@z-shell/shell",
        dependencies: {
          "@hewel/zgui": "0.2.3",
          "@hewel/zgui-services": "0.2.3",
        },
        devDependencies: {
          "@hewel/zgui-build": "0.2.3",
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(shellRoot, "packages/composer/package.json"),
    `${JSON.stringify(
      {
        name: "@z-shell/composer",
        dependencies: {
          "@hewel/zgui-build": "0.2.3",
        },
      },
      null,
      2,
    )}\n`,
  );

  return { shellRoot, upstreamRoot };
}

describe("resolve-zgui-host profile selection", () => {
  test("selectBuiltHostExecutable picks the newer binary by default and honors explicit profiles", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-host-profile-"));
    try {
      const releaseDir = join(tempDir, "target/release");
      const debugDir = join(tempDir, "target/debug");
      mkdirSync(releaseDir, { recursive: true });
      mkdirSync(debugDir, { recursive: true });

      const releaseBin = join(releaseDir, "zgui-host");
      const debugBin = join(debugDir, "zgui-host");

      // Newer debug overrides stale release under default "newest".
      writeExecutable(releaseBin, 1_700_000_100);
      writeExecutable(debugBin, 1_700_000_200);
      expect(selectBuiltHostExecutable(tempDir, "newest")).toBe(debugBin);
      expect(selectBuiltHostExecutable(tempDir, "release")).toBe(releaseBin);
      expect(selectBuiltHostExecutable(tempDir, "debug")).toBe(debugBin);

      // Equal mtime breaks ties in favor of release.
      utimesSync(releaseBin, 1_700_000_200, 1_700_000_200);
      expect(selectBuiltHostExecutable(tempDir, "newest")).toBe(releaseBin);

      // Newer release wins under "newest", while "debug" still selects debug.
      utimesSync(releaseBin, 1_700_000_300, 1_700_000_300);
      expect(selectBuiltHostExecutable(tempDir, "newest")).toBe(releaseBin);
      expect(selectBuiltHostExecutable(tempDir, "debug")).toBe(debugBin);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("zgui-upstream CLI helpers", () => {
  test("switches manifests between local link: checkout and npm versions while preserving @hewel/zgui-cli in local mode", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-upstream-switch-"));
    try {
      const { shellRoot, upstreamRoot } = createMockRepos(tempDir);

      expect(inspectUpstreamState(shellRoot).mode).toBe("npm");
      expect(() => validateUpstreamCheckout(join(tempDir, "missing"))).toThrow();

      const localResult = switchManifestsToLocal(shellRoot, upstreamRoot);
      expect(localResult.upstreamRoot).toBe(upstreamRoot);
      expect(localResult.updatedFiles).toEqual([
        "package.json",
        "apps/shell/package.json",
        "packages/composer/package.json",
      ]);

      const localState = inspectUpstreamState(shellRoot);
      expect(localState.mode).toBe("local");
      expect(localState.cliVersion).toBe("0.2.3");
      expect(localState.linkedRoot).toBe(upstreamRoot);

      const rootPkg = JSON.parse(readFileSync(join(shellRoot, "package.json"), "utf8"));
      expect(rootPkg.devDependencies["@hewel/zgui"]).toBe("link:../zgui-js/packages/ui");
      expect(rootPkg.devDependencies["@hewel/zgui-services"]).toBe(
        "link:../zgui-js/packages/services",
      );
      expect(rootPkg.devDependencies["@hewel/zgui-build"]).toBe("link:../zgui-js/packages/build");
      expect(rootPkg.devDependencies["@hewel/zgui-cli"]).toBe("0.2.3");

      const shellPkg = JSON.parse(readFileSync(join(shellRoot, "apps/shell/package.json"), "utf8"));
      expect(shellPkg.dependencies["@hewel/zgui"]).toBe("link:../../../zgui-js/packages/ui");
      expect(shellPkg.dependencies["@hewel/zgui-services"]).toBe(
        "link:../../../zgui-js/packages/services",
      );
      expect(shellPkg.devDependencies["@hewel/zgui-build"]).toBe(
        "link:../../../zgui-js/packages/build",
      );

      const composerPkg = JSON.parse(
        readFileSync(join(shellRoot, "packages/composer/package.json"), "utf8"),
      );
      expect(composerPkg.dependencies["@hewel/zgui-build"]).toBe(
        "link:../../../zgui-js/packages/build",
      );

      const canaryVersion = "0.2.4-canary.20261212002015.g1a2b3c4";
      switchManifestsToNpm(shellRoot, canaryVersion);
      const npmState = inspectUpstreamState(shellRoot);
      expect(npmState.mode).toBe("npm");
      expect(npmState.cliVersion).toBe(canaryVersion);
      expect(npmState.linkedRoot).toBeNull();
      expect(npmState.entries.every((entry) => entry.spec === canaryVersion)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("findLocalLinkSpecs separates unstaged local links from staged index blobs", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-upstream-git-"));
    try {
      const { shellRoot, upstreamRoot } = createMockRepos(tempDir);
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: shellRoot,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(res.exitCode, res.stderr.toString()).toBe(0);
      };

      git(["init", "-q"]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.com"]);
      git(["add", "package.json", "apps/shell/package.json", "packages/composer/package.json"]);
      git(["commit", "-q", "-m", "initial"]);

      switchManifestsToLocal(shellRoot, upstreamRoot);

      // Working tree has 7 link: specs, but staged index is still clean.
      expect(findLocalLinkSpecs(shellRoot, { staged: false })).toHaveLength(7);
      expect(findLocalLinkSpecs(shellRoot, { staged: true })).toHaveLength(0);

      // Staging root package.json triggers pre-commit guard.
      git(["add", "package.json"]);
      const stagedViolations = findLocalLinkSpecs(shellRoot, { staged: true });
      expect(stagedViolations).toHaveLength(3);
      expect(stagedViolations.every((v) => v.file === "package.json")).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("resolveRegistryDistTag enforces lockstep availability across all 5 packages", async () => {
    const canaryVersion = "0.2.4-canary.20261212002015.g0123456";
    let missingPackage: string | null = null;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const pkgName = decodeURIComponent(new URL(req.url).pathname.slice(1));
        if (!(REGISTRY_LOCKSTEP_PACKAGES as readonly string[]).includes(pkgName)) {
          return new Response("Not Found", { status: 404 });
        }
        const versions: Record<string, object> = { "0.2.3": {} };
        if (pkgName !== missingPackage) {
          versions[canaryVersion] = {};
        }
        return Response.json({
          name: pkgName,
          "dist-tags": { latest: "0.2.3", canary: canaryVersion },
          versions,
        });
      },
    });

    try {
      const registry = `http://127.0.0.1:${server.port}`;
      expect(await resolveRegistryDistTag("canary", { registry })).toBe(canaryVersion);
      expect(await resolveRegistryDistTag("latest", { registry })).toBe("0.2.3");
      await expect(resolveRegistryDistTag("nonexistent", { registry })).rejects.toThrow(
        /未找到 dist-tag/,
      );

      missingPackage = "@hewel/zgui-host-linux-x64";
      await expect(resolveRegistryDistTag("canary", { registry })).rejects.toThrow(
        /@hewel\/zgui-host-linux-x64/,
      );
    } finally {
      await server.stop(true);
    }
  });
});
