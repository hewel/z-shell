import { probeNativeHost, resolveNativeHost, type ResolvedNativeHost } from "@hewel/zgui-build";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

export interface ResolvedZguiHost {
  readonly executable: string;
  readonly source: ResolvedNativeHost["source"];
  readonly runRoot?: string | undefined;
  readonly cargoRoot?: string | undefined;
  readonly abi?: ResolvedNativeHost["abi"];
}

export function detectLinkedZguiRoot(rootDir: string = repoRoot): string | null {
  try {
    const raw = readFileSync(join(rootDir, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as {
      readonly dependencies?: Readonly<Record<string, unknown>>;
      readonly devDependencies?: Readonly<Record<string, unknown>>;
    };
    const spec =
      pkg.devDependencies?.["@hewel/zgui-build"] ?? pkg.dependencies?.["@hewel/zgui-build"];
    if (typeof spec !== "string") return null;

    let rawPath: string | null = null;
    if (spec.startsWith("link:")) rawPath = spec.slice("link:".length);
    else if (spec.startsWith("file:")) rawPath = spec.slice("file:".length);
    if (rawPath === null || rawPath.length === 0) return null;

    let dir = resolve(rootDir, rawPath);
    for (let depth = 0; depth <= 3; depth++) {
      if (
        existsSync(join(dir, "Cargo.toml")) &&
        existsSync(join(dir, "crates", "zgui-host", "Cargo.toml"))
      ) {
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

export type HostBuildProfile = "newest" | "release" | "debug";

function parseHostBuildProfile(raw: string | undefined): HostBuildProfile {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "newest") return "newest";
  if (normalized === "release" || normalized === "debug") return normalized;
  throw new Error(`无效的宿主构建配置 "${raw}"（仅支持 newest、release 或 debug）。`);
}

export function selectBuiltHostExecutable(
  cargoRoot: string,
  profilePreference: HostBuildProfile = "newest",
): string | null {
  const candidates: Array<{
    readonly profile: "release" | "debug";
    readonly executable: string;
    readonly mtimeMs: number;
  }> = [];
  const profiles: readonly ("release" | "debug")[] =
    profilePreference === "newest" ? ["release", "debug"] : [profilePreference];

  for (const profile of profiles) {
    const executable = join(cargoRoot, "target", profile, "zgui-host");
    try {
      accessSync(executable, constants.X_OK);
      const { mtimeMs } = statSync(executable);
      candidates.push({ profile, executable, mtimeMs });
    } catch {
      continue;
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.profile === "release" ? -1 : 1;
  });
  return candidates[0]!.executable;
}

function resolveBuiltHost(
  cargoRoot: string,
  profilePreference: HostBuildProfile = "newest",
): ResolvedZguiHost | null {
  const executable = selectBuiltHostExecutable(cargoRoot, profilePreference);
  if (executable === null) return null;
  return {
    executable,
    source: "cargo",
    runRoot: cargoRoot,
    cargoRoot,
    abi: probeNativeHost(executable),
  };
}

export async function resolveZguiHost(optionsArg?: {
  readonly profile?: HostBuildProfile;
}): Promise<ResolvedZguiHost | null> {
  const options = { allowCargoBuild: false, verifyAbi: true };
  if (process.env.ZGUI_JS_HOST_EXECUTABLE?.trim()) return resolveNativeHost(options);

  const profilePreference =
    optionsArg?.profile ?? parseHostBuildProfile(process.env.ZGUI_HOST_PROFILE);

  const root = process.env.ZGUI_ROOT?.trim();
  if (root) {
    const cargoRoot = resolve(root);
    const host = resolveBuiltHost(cargoRoot, profilePreference);
    if (host === null) throw new Error(`ZGUI_ROOT 下没有已构建的可执行 zgui-host：${cargoRoot}`);
    return host;
  }

  const linkedRoot = detectLinkedZguiRoot(repoRoot);
  if (linkedRoot !== null) {
    const linkedHost = resolveBuiltHost(linkedRoot, profilePreference);
    if (linkedHost !== null) return linkedHost;
  }

  const require = createRequire(join(repoRoot, "package.json"));
  // Bun 隔离安装时，平台包只能从声明该可选依赖的 CLI 包解析。
  const cliDir = dirname(require.resolve("@hewel/zgui-cli/package.json"));
  try {
    return await resolveNativeHost({ ...options, cwd: repoRoot, searchFrom: [cliDir] });
  } catch (error) {
    // NativeHostUnavailableError 未公开导出；仅在找不到宿主时回退，不掩盖完整性或 ABI 错误。
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("Cannot locate a zgui-js zgui-host binary")
    ) {
      throw error;
    }
    return resolveBuiltHost(resolve(repoRoot, "../zgui-js"), profilePreference);
  }
}

if (import.meta.main) {
  if (process.argv.includes("--print-linked-root")) {
    const linkedRoot = detectLinkedZguiRoot(repoRoot);
    if (linkedRoot === null) {
      process.exitCode = 1;
    } else {
      console.log(linkedRoot);
    }
  } else {
    let profile: HostBuildProfile | undefined;
    const profileIdx = process.argv.indexOf("--profile");
    if (profileIdx !== -1) {
      const value = process.argv[profileIdx + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--profile 需要指定配置值（newest、release 或 debug）。");
      }
      profile = parseHostBuildProfile(value);
    }
    const host = await resolveZguiHost(profile !== undefined ? { profile } : undefined);
    if (host === null) {
      console.error("未找到 zgui-host。");
      process.exitCode = 1;
    } else {
      console.log(host.executable);
    }
  }
}
