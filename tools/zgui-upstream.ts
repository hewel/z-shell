#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  detectLinkedZguiRoot,
  resolveZguiHost,
  selectBuiltHostExecutable,
} from "./resolve-zgui-host.ts";

const repoRoot = resolve(import.meta.dir, "..");

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const DIST_TAG_RE = /^[A-Za-z][0-9A-Za-z._-]*$/;

export const REGISTRY_LOCKSTEP_PACKAGES = [
  "@hewel/zgui",
  "@hewel/zgui-services",
  "@hewel/zgui-build",
  "@hewel/zgui-cli",
  "@hewel/zgui-host-linux-x64",
] as const;

type DependencySection = "dependencies" | "devDependencies";

interface PackageFieldSpec {
  readonly section: DependencySection;
  readonly name: string;
  readonly upstreamDir: string | null;
}

interface ManifestSpec {
  readonly relPath: string;
  readonly fields: readonly PackageFieldSpec[];
}

export const WORKSPACE_MANIFESTS: readonly ManifestSpec[] = [
  {
    relPath: "package.json",
    fields: [
      { section: "devDependencies", name: "@hewel/zgui", upstreamDir: "packages/ui" },
      { section: "devDependencies", name: "@hewel/zgui-build", upstreamDir: "packages/build" },
      { section: "devDependencies", name: "@hewel/zgui-cli", upstreamDir: null },
      {
        section: "devDependencies",
        name: "@hewel/zgui-services",
        upstreamDir: "packages/services",
      },
    ],
  },
  {
    relPath: "apps/shell/package.json",
    fields: [
      { section: "dependencies", name: "@hewel/zgui", upstreamDir: "packages/ui" },
      { section: "dependencies", name: "@hewel/zgui-services", upstreamDir: "packages/services" },
      { section: "devDependencies", name: "@hewel/zgui-build", upstreamDir: "packages/build" },
    ],
  },
  {
    relPath: "packages/composer/package.json",
    fields: [{ section: "dependencies", name: "@hewel/zgui-build", upstreamDir: "packages/build" }],
  },
];

interface ManifestJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LocalLinkViolation {
  readonly file: string;
  readonly section: string;
  readonly name: string;
  readonly spec: string;
}

export interface UpstreamState {
  readonly mode: "local" | "npm" | "mixed";
  readonly cliVersion: string | null;
  readonly linkedRoot: string | null;
  readonly entries: readonly {
    readonly file: string;
    readonly section: DependencySection;
    readonly name: string;
    readonly spec: string | null;
  }[];
}

function isLocalSpec(spec: string): boolean {
  return spec.startsWith("link:") || spec.startsWith("file:");
}

function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function writeJsonFile(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function toPosixRelative(fromDir: string, toDir: string): string {
  const rel = relative(fromDir, toDir).replaceAll("\\", "/");
  if (rel.length === 0) return ".";
  return rel.startsWith(".") ? rel : `./${rel}`;
}

export function validateUpstreamCheckout(upstreamDir: string): string {
  const resolved = resolve(upstreamDir);
  const requiredFiles = [
    "Cargo.toml",
    "crates/zgui-host/Cargo.toml",
    "packages/ui/package.json",
    "packages/services/package.json",
    "packages/build/package.json",
  ];
  for (const rel of requiredFiles) {
    const candidate = join(resolved, rel);
    if (!existsSync(candidate)) {
      throw new Error(`上游 zgui-js 目录不完整，缺少 ${rel}：${resolved}`);
    }
  }
  return resolved;
}

export function inspectUpstreamState(rootDir: string = repoRoot): UpstreamState {
  const entries: {
    readonly file: string;
    readonly section: DependencySection;
    readonly name: string;
    readonly spec: string | null;
  }[] = [];
  let localCount = 0;
  let linkableCount = 0;
  let cliVersion: string | null = null;

  for (const manifestSpec of WORKSPACE_MANIFESTS) {
    const manifest = readJsonFile<ManifestJson>(join(rootDir, manifestSpec.relPath));
    for (const field of manifestSpec.fields) {
      const value = manifest[field.section]?.[field.name];
      const spec = typeof value === "string" ? value : null;
      entries.push({ file: manifestSpec.relPath, section: field.section, name: field.name, spec });
      if (field.name === "@hewel/zgui-cli" && spec !== null) {
        cliVersion = spec;
      }
      if (field.upstreamDir !== null) {
        linkableCount += 1;
        if (spec !== null && isLocalSpec(spec)) {
          localCount += 1;
        }
      }
    }
  }

  const mode = localCount === 0 ? "npm" : localCount === linkableCount ? "local" : "mixed";
  return {
    mode,
    cliVersion,
    linkedRoot: detectLinkedZguiRoot(rootDir),
    entries,
  };
}

export function switchManifestsToLocal(
  rootDir: string,
  upstreamDir: string,
): { readonly upstreamRoot: string; readonly updatedFiles: readonly string[] } {
  const upstreamRoot = validateUpstreamCheckout(upstreamDir);
  const updatedFiles: string[] = [];

  for (const manifestSpec of WORKSPACE_MANIFESTS) {
    const manifestPath = join(rootDir, manifestSpec.relPath);
    const manifestDir = dirname(manifestPath);
    const manifest = readJsonFile<ManifestJson>(manifestPath);
    let changed = false;

    for (const field of manifestSpec.fields) {
      if (field.upstreamDir === null) continue;
      const section = manifest[field.section];
      if (!section) {
        throw new Error(`${manifestSpec.relPath} 缺少 ${field.section} 字段`);
      }
      const nextSpec = `link:${toPosixRelative(manifestDir, join(upstreamRoot, field.upstreamDir))}`;
      if (section[field.name] !== nextSpec) {
        section[field.name] = nextSpec;
        changed = true;
      }
    }

    if (changed) {
      writeJsonFile(manifestPath, manifest);
      updatedFiles.push(manifestSpec.relPath);
    }
  }

  return { upstreamRoot, updatedFiles };
}

export function switchManifestsToNpm(
  rootDir: string,
  version: string,
): { readonly version: string; readonly updatedFiles: readonly string[] } {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`无效的 SemVer 版本号：${version}`);
  }

  const updatedFiles: string[] = [];

  for (const manifestSpec of WORKSPACE_MANIFESTS) {
    const manifestPath = join(rootDir, manifestSpec.relPath);
    const manifest = readJsonFile<ManifestJson>(manifestPath);
    let changed = false;

    for (const field of manifestSpec.fields) {
      const section = manifest[field.section];
      if (!section) {
        throw new Error(`${manifestSpec.relPath} 缺少 ${field.section} 字段`);
      }
      if (section[field.name] !== version) {
        section[field.name] = version;
        changed = true;
      }
    }

    if (changed) {
      writeJsonFile(manifestPath, manifest);
      updatedFiles.push(manifestSpec.relPath);
    }
  }

  return { version, updatedFiles };
}

export async function resolveRegistryDistTag(
  distTag: string,
  options?: {
    readonly registry?: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<string> {
  if (!DIST_TAG_RE.test(distTag)) {
    throw new Error(`无效的 npm dist-tag：${distTag}`);
  }
  const base = (
    options?.registry ??
    process.env.NPM_CONFIG_REGISTRY ??
    "https://registry.npmjs.org"
  )
    .trim()
    .replace(/\/+$/, "");
  const fetchFn = options?.fetchImpl ?? fetch;

  async function fetchPackument(pkgName: string): Promise<{
    readonly "dist-tags"?: Readonly<Record<string, string>>;
    readonly versions?: Readonly<Record<string, unknown>>;
  }> {
    const url = `${base}/${pkgName.replace("/", "%2F")}`;
    const response = await fetchFn(url, {
      headers: { Accept: "application/vnd.npm.install-v1+json, application/json" },
    });
    if (!response.ok) {
      throw new Error(`查询 ${pkgName} 失败（HTTP ${response.status}）：${url}`);
    }
    return (await response.json()) as {
      readonly "dist-tags"?: Readonly<Record<string, string>>;
      readonly versions?: Readonly<Record<string, unknown>>;
    };
  }

  const primary = await fetchPackument("@hewel/zgui");
  const version = primary["dist-tags"]?.[distTag];
  if (!version || !SEMVER_RE.test(version)) {
    const available = Object.keys(primary["dist-tags"] ?? {}).join(", ") || "无";
    throw new Error(`@hewel/zgui 上未找到 dist-tag "${distTag}"（可用标签：${available}）。`);
  }

  const checks = await Promise.all(
    REGISTRY_LOCKSTEP_PACKAGES.slice(1).map(async (pkgName) => {
      const packument = await fetchPackument(pkgName);
      const hasVersion = Boolean(packument.versions && Object.hasOwn(packument.versions, version));
      return { pkgName, hasVersion };
    }),
  );
  const missing = checks.filter((entry) => !entry.hasVersion).map((entry) => entry.pkgName);
  if (missing.length > 0) {
    throw new Error(
      `dist-tag "${distTag}" 指向的 ${version} 尚未完成全量发布，缺少：${missing.join(", ")}`,
    );
  }

  return version;
}

function scanManifestForLocalSpecs(relPath: string, manifest: ManifestJson): LocalLinkViolation[] {
  const violations: LocalLinkViolation[] = [];
  for (const sectionName of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "overrides",
  ] as const) {
    const section = manifest[sectionName];
    if (!section || typeof section !== "object") continue;
    for (const [name, value] of Object.entries(section)) {
      if (!name.startsWith("@hewel/zgui")) continue;
      if (typeof value === "string" && isLocalSpec(value)) {
        violations.push({ file: relPath, section: sectionName, name, spec: value });
      }
    }
  }
  return violations;
}

function readStagedManifest(rootDir: string, relPath: string): ManifestJson | null {
  const child = Bun.spawnSync(["git", "show", `:${relPath}`], {
    cwd: rootDir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) return null;
  return JSON.parse(child.stdout.toString("utf8")) as ManifestJson;
}

export function findLocalLinkSpecs(
  rootDir: string = repoRoot,
  options?: { readonly staged?: boolean },
): LocalLinkViolation[] {
  const violations: LocalLinkViolation[] = [];
  for (const manifestSpec of WORKSPACE_MANIFESTS) {
    const manifest = options?.staged
      ? readStagedManifest(rootDir, manifestSpec.relPath)
      : readJsonFile<ManifestJson>(join(rootDir, manifestSpec.relPath));
    if (manifest === null) continue;
    violations.push(...scanManifestForLocalSpecs(manifestSpec.relPath, manifest));
  }
  return violations;
}

function runCommand(cmd: string[], cwd: string): void {
  const child = Bun.spawnSync(cmd, {
    cwd,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (!child.success) {
    throw new Error(
      `命令执行失败（exit ${child.signalCode ?? child.exitCode}）：${cmd.join(" ")} (cwd=${cwd})`,
    );
  }
}

const USAGE = `Usage:
  bun tools/zgui-upstream.ts status
  bun tools/zgui-upstream.ts local [--path <DIR>] [--skip-build] [--skip-install]
  bun tools/zgui-upstream.ts npm [SEMVER | DIST_TAG] [--registry <URL>] [--skip-install]
  bun tools/zgui-upstream.ts check-clean [--staged]`;

async function main(argv: readonly string[]): Promise<void> {
  const args = [...argv];
  const subcommand = args.shift();

  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    console.log(USAGE);
    return;
  }

  if (subcommand === "status") {
    const state = inspectUpstreamState(repoRoot);
    console.log(`mode: ${state.mode}`);
    console.log(`cliVersion: ${state.cliVersion ?? "(unknown)"}`);
    if (state.linkedRoot !== null) {
      console.log(`linkedRoot: ${state.linkedRoot}`);
    }
    for (const entry of state.entries) {
      console.log(
        `  ${entry.file} [${entry.section}] ${entry.name} = ${entry.spec ?? "(missing)"}`,
      );
    }
    try {
      const host = await resolveZguiHost();
      if (host === null) {
        console.log("zgui-host: (not found)");
      } else {
        console.log(`zgui-host: ${host.executable} [${host.source}]`);
      }
    } catch (error) {
      console.log(`zgui-host: (error: ${error instanceof Error ? error.message : String(error)})`);
    }
    return;
  }

  if (subcommand === "local") {
    let upstreamPath = process.env.ZGUI_ROOT?.trim() || resolve(repoRoot, "../zgui-js");
    let skipBuild = false;
    let skipInstall = false;
    while (args.length > 0) {
      const arg = args.shift()!;
      if (arg === "--path") {
        const next = args.shift();
        if (!next) throw new Error("--path 需要指定上游 zgui-js 路径");
        upstreamPath = resolve(repoRoot, next);
      } else if (arg === "--skip-build") {
        skipBuild = true;
      } else if (arg === "--skip-install") {
        skipInstall = true;
      } else {
        throw new Error(`未知参数：${arg}\n${USAGE}`);
      }
    }

    const upstreamRoot = validateUpstreamCheckout(upstreamPath);
    if (!skipBuild) {
      if (!existsSync(join(upstreamRoot, "node_modules"))) {
        console.log(`安装上游 zgui-js 依赖：${upstreamRoot}`);
        runCommand([process.execPath, "install", "--frozen-lockfile"], upstreamRoot);
      }
      console.log(`按需构建上游 SDK dist：${upstreamRoot}`);
      runCommand([process.execPath, "tools/build-packages.ts", "--if-stale"], upstreamRoot);
    }

    const { updatedFiles } = switchManifestsToLocal(repoRoot, upstreamRoot);
    console.log(
      updatedFiles.length > 0
        ? `已将 @hewel/zgui{,-services,-build} 切换为本地链接（${updatedFiles.join(", ")}）`
        : "工作区清单已处于本地链接模式。",
    );

    if (!skipInstall) {
      runCommand([process.execPath, "install"], repoRoot);
    }

    const hostBin = selectBuiltHostExecutable(upstreamRoot);
    if (hostBin === null) {
      console.log(
        `提示：${upstreamRoot} 下尚未检测到已构建的 zgui-host；如需联调宿主改动，请运行：` +
          `\n  (cd ${upstreamRoot} && cargo build -p zgui-host)`,
      );
    } else {
      console.log(`当前将使用本地宿主：${hostBin}`);
    }
    return;
  }

  if (subcommand === "npm") {
    let target: string | undefined;
    let registry: string | undefined;
    let skipInstall = false;
    while (args.length > 0) {
      const arg = args.shift()!;
      if (arg === "--registry") {
        registry = args.shift();
        if (!registry) throw new Error("--registry 需要指定 URL");
      } else if (arg === "--skip-install") {
        skipInstall = true;
      } else if (arg.startsWith("-")) {
        throw new Error(`未知参数：${arg}\n${USAGE}`);
      } else if (target === undefined) {
        target = arg;
      } else {
        throw new Error(`多余的位置参数：${arg}\n${USAGE}`);
      }
    }

    let resolvedVersion: string;
    if (target === undefined) {
      const state = inspectUpstreamState(repoRoot);
      if (!state.cliVersion || !SEMVER_RE.test(state.cliVersion)) {
        throw new Error(
          `无法从根 package.json 推断当前 @hewel/zgui-cli 的 SemVer 版本（当前值：${String(state.cliVersion)}）；请显式传入版本号或 dist-tag。`,
        );
      }
      resolvedVersion = state.cliVersion;
    } else if (SEMVER_RE.test(target)) {
      resolvedVersion = target;
    } else {
      console.log(`正在从 npm 查询 @hewel/zgui@${target} 的锁步版本...`);
      resolvedVersion = await resolveRegistryDistTag(
        target,
        registry !== undefined ? { registry } : undefined,
      );
    }

    const { updatedFiles } = switchManifestsToNpm(repoRoot, resolvedVersion);
    console.log(
      updatedFiles.length > 0
        ? `已将 @hewel/zgui* 切换至 npm ${resolvedVersion}（${updatedFiles.join(", ")}）`
        : `工作区清单已是 npm ${resolvedVersion}。`,
    );

    if (!skipInstall) {
      runCommand([process.execPath, "install"], repoRoot);
    }
    return;
  }

  if (subcommand === "check-clean") {
    let staged = false;
    while (args.length > 0) {
      const arg = args.shift()!;
      if (arg === "--staged") {
        staged = true;
      } else {
        throw new Error(`未知参数：${arg}\n${USAGE}`);
      }
    }

    const violations = findLocalLinkSpecs(repoRoot, { staged });
    if (violations.length > 0) {
      const scope = staged ? "暂存区" : "工作区";
      console.error(`拒绝继续：${scope}包含本地 link:/file: 形式的 @hewel/zgui* 依赖：`);
      for (const v of violations) {
        console.error(`  - ${v.file} [${v.section}] ${v.name}: ${v.spec}`);
      }
      console.error('请先运行 "bun run zgui:npm" 恢复 npm 依赖（或取消暂存上述清单文件）。');
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`未知子命令：${subcommand}\n${USAGE}`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
