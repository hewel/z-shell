import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";

import { buildShellApplication } from "@z-shell/composer";
import type { PublishedApplication } from "@hewel/zgui-build";
import { resolveZguiHost } from "../../../tools/resolve-zgui-host.ts";

export const shellDir = resolve(import.meta.dir, "..");
export const repoRoot = resolve(shellDir, "../..");
const resolvedHost = await resolveZguiHost();
export const zguiHost = resolvedHost?.executable ?? null;
export const previewAvailable = zguiHost !== null;
const runCwd = resolvedHost?.cargoRoot ?? repoRoot;
const useNixShell = Bun.which("nix-shell") !== null && existsSync(join(runCwd, "shell.nix"));
export const previewTest = previewAvailable ? test : test.skip;

let cachedBuild: Promise<PublishedApplication> | undefined;

export function buildPublishedShell(): Promise<PublishedApplication> {
  cachedBuild ??= buildShellApplication({ app: "shell", appDirectory: shellDir });
  return cachedBuild;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;
}

export function pngRgba(file: string): DecodedPng {
  const bytes = readFileSync(file);
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error(`Invalid PNG signature: ${file}`);
  }
  let width = 0;
  let height = 0;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      if (chunk[8] !== 8 || chunk[9] !== 6 || chunk[12] !== 0) {
        throw new Error("Expected non-interlaced 8-bit RGBA PNG");
      }
    } else if (type === "IDAT") chunks.push(chunk);
    offset += length + 12;
    if (type === "IEND") break;
  }
  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(chunks));
  if (!width || !height || raw.length !== (stride + 1) * height) {
    throw new Error(`Invalid PNG data: ${file}`);
  }
  const data = Buffer.alloc(stride * height);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a),
      pb = Math.abs(p - b),
      pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const index = y * stride + x;
      const a = x >= 4 ? data[index - 4]! : 0;
      const b = y ? data[index - stride]! : 0;
      const c = y && x >= 4 ? data[index - stride - 4]! : 0;
      const prediction =
        filter === 0
          ? 0
          : filter === 1
            ? a
            : filter === 2
              ? b
              : filter === 3
                ? Math.floor((a + b) / 2)
                : paeth(a, b, c);
      data[index] = (raw[y * (stride + 1) + 1 + x]! + prediction) & 255;
    }
  }
  return { width, height, data };
}

export interface PreviewResult {
  readonly exitCode: number;
  readonly status: string;
  readonly captureCount: number;
  readonly assertions: { readonly passed: number; readonly failed: number };
  readonly teardown: {
    readonly clean: boolean;
    readonly resources: Record<string, number | boolean | undefined>;
  };
}

export interface DeviceBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PreviewScrollMetrics {
  readonly overflowY?: boolean;
  readonly offsetY?: number;
  readonly contentHeight?: number;
  readonly viewportHeight?: number;
}

export interface PreviewTreeNode {
  readonly token?: string;
  readonly parent?: string;
  readonly kind?: string;
  readonly testId?: string;
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly state?: {
    readonly enabled?: boolean;
    readonly focused?: boolean;
    readonly [k: string]: unknown;
  };
  readonly boundsLogical?: DeviceBounds;
  readonly boundsDevice?: DeviceBounds;
  readonly scrollMetrics?: PreviewScrollMetrics;
}

export type PreviewTree = { readonly nodes: readonly PreviewTreeNode[] };

function removeWorkspaceTree(target: string): void {
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if ((stat.mode & 0o700) !== 0o700) chmodSync(current, 0o700);
    for (const name of readdirSync(current)) stack.push(join(current, name));
  }
  rmSync(target, { recursive: true, force: true });
}

/**
 * Allocates a workspace directory for preview runs.
 * Set `PREVIEW_OUT_DIR=/path/to/dir` to retain captured PNGs and trees for visual inspection.
 */
export function createPreviewWorkspace(prefix: string): {
  readonly workspace: string;
  readonly out: string;
  readonly cleanup: () => void;
} {
  const keepRoot = process.env.PREVIEW_OUT_DIR?.trim();
  if (keepRoot) {
    const slug = prefix.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "preview";
    const workspace = join(resolve(keepRoot), slug);
    const out = join(workspace, "out");
    removeWorkspaceTree(workspace);
    mkdirSync(workspace, { recursive: true });
    return { workspace, out, cleanup: () => {} };
  }
  const workspace = mkdtempSync(join(tmpdir(), prefix));
  const out = join(workspace, "out");
  return { workspace, out, cleanup: () => removeWorkspaceTree(workspace) };
}

/** Tracks cumulative virtual time across preview scenario steps so reply timestamps stay aligned. */
export function createVirtualTimeline() {
  let elapsedMs = 0;
  let seq = 0;
  const steps: Record<string, unknown>[] = [];
  const nextId = (prefix: string) => `${prefix}-${++seq}`;
  const step = (entry: Record<string, unknown>): void => {
    if (entry.op === "clock.advance" && typeof entry.byMs === "number") {
      elapsedMs += entry.byMs;
    }
    steps.push(entry);
  };
  return {
    get nowMs(): number {
      return elapsedMs;
    },
    get steps(): readonly Record<string, unknown>[] {
      return steps;
    },
    step,
    advance(id: string, byMs: number): void {
      step({ id, op: "clock.advance", byMs });
    },
    after(offsetMs = 20): number {
      return elapsedMs + offsetMs;
    },
    boot(monitors: readonly Record<string, unknown>[], waitMs = 30): void {
      step({ id: nextId("outputs"), op: "monitors.set", monitors });
      step({ id: "daemon-events", op: "clock.advance", byMs: waitMs });
      step({ id: nextId("settle"), op: "settle" });
    },
    monitors(monitors: readonly Record<string, unknown>[], id = nextId("outputs")): void {
      step({ id, op: "monitors.set", monitors });
    },
    click(
      surface: string,
      testId: string,
      button: "primary" | "secondary" = "primary",
      id = nextId("click"),
    ): void {
      step({ id, op: "pointer.click", target: { surface, testId }, button });
    },
    move(surface: string, testId: string, id = nextId("move")): void {
      step({ id, op: "pointer.move", target: { surface, testId } });
    },
    capture(surface: string, captureId: string, waitMsOrId?: number | string): void {
      if (typeof waitMsOrId === "number") {
        step({ id: `wait-${captureId}-${++seq}`, op: "clock.advance", byMs: waitMsOrId });
        step({ id: `capture-${captureId}`, op: "capture", surface, captureId });
        return;
      }
      step({ id: waitMsOrId ?? `capture-${captureId}`, op: "capture", surface, captureId });
    },
    hover(surface: string, testId: string, captureId: string, waitMs = 150): void {
      step({ id: nextId("move"), op: "pointer.move", target: { surface, testId } });
      step({ id: `h-${captureId}-${++seq}`, op: "clock.advance", byMs: waitMs });
      step({ id: `capture-${captureId}`, op: "capture", surface, captureId });
    },
    key(surface: string, key: string, id = nextId("key")): void {
      step({ id, op: "key.press", surface, key });
    },
    text(surface: string, text: string, id = nextId("text")): void {
      step({ id, op: "text.commit", surface, text });
    },
    control(args: readonly string[], replyText: string, id = nextId("ctrl")): void {
      step({
        id,
        op: "service.emit",
        channel: "control.message",
        value: { args, reply: { text: replyText } },
      });
    },
    wheel(surface: string, testId: string, y: number, id = nextId("wheel")): void {
      step({ id, op: "wheel", target: { surface, testId }, delta: { x: 0, y, unit: "pixels" } });
    },
    settle(id = nextId("settle")): void {
      step({ id, op: "settle" });
    },
    assert(
      surface: string,
      testId: string,
      check: Record<string, unknown>,
      id = nextId("assert"),
    ): void {
      step({ id, op: "assert", target: { surface, testId }, check });
    },
  };
}

function resolvePreviewFontManifest(): string | null {
  const candidates: string[] = [];
  try {
    const req = createRequire(join(repoRoot, "package.json"));
    const buildPkgDir = realpathSync(dirname(req.resolve("@hewel/zgui-build/package.json")));
    candidates.push(
      join(buildPkgDir, "sdk/preview/fonts/fonts.json"),
      resolve(buildPkgDir, "../../preview/fonts/fonts.json"),
    );
  } catch {
    // Fall through to cargoRoot candidate below.
  }
  if (resolvedHost?.cargoRoot) {
    candidates.push(join(resolvedHost.cargoRoot, "preview/fonts/fonts.json"));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function resolvePreviewProfile(profilePath: string, outDir: string): string {
  const profile = JSON.parse(readFileSync(profilePath, "utf8")) as {
    readonly fonts?: { readonly manifest?: string; readonly [k: string]: unknown };
    readonly [k: string]: unknown;
  };
  const manifest = profile.fonts?.manifest;
  if (!manifest) return profilePath;
  if (existsSync(resolve(dirname(profilePath), manifest))) return profilePath;
  const resolvedManifest = resolvePreviewFontManifest();
  if (!resolvedManifest) return profilePath;
  const resolvedProfilePath = join(dirname(outDir), "resolved-profile.json");
  mkdirSync(dirname(resolvedProfilePath), { recursive: true });
  writeFileSync(
    resolvedProfilePath,
    JSON.stringify(
      {
        ...profile,
        fonts: {
          ...profile.fonts,
          manifest: relative(dirname(resolvedProfilePath), resolvedManifest),
        },
      },
      null,
      2,
    ),
  );
  return resolvedProfilePath;
}

export function runPreview(
  bundleDist: string,
  fixture: string,
  scenario: string,
  out: string,
  options?: { readonly profile?: string },
): PreviewResult {
  if (zguiHost === null) {
    throw new Error(
      "未找到预览所需的 zgui-host；请运行 bun install 或设置 ZGUI_JS_HOST_EXECUTABLE。",
    );
  }
  const profilePath = resolvePreviewProfile(
    options?.profile ?? join(shellDir, "preview/profile.json"),
    out,
  );
  const args = [
    "preview",
    "run",
    "--bundle",
    bundleDist,
    "--profile",
    profilePath,
    "--fixture",
    fixture,
    "--scenario",
    scenario,
    "--out",
    out,
  ];
  const [command, commandArgs] = useNixShell
    ? ["nix-shell", ["--run", [zguiHost, ...args].map(shellQuote).join(" ")]]
    : [zguiHost, args];
  const preview = spawnSync(command, commandArgs, {
    cwd: runCwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(preview.error).toBeUndefined();
  expect(preview.status, `${preview.stderr}\n${preview.stdout}`).toBe(0);
  return JSON.parse(preview.stdout) as PreviewResult;
}

export function expectCleanPreview(
  result: PreviewResult,
  captureCount: number,
  assertionCount: number,
) {
  expect(result.exitCode).toBe(0);
  expect(result.status).toBe("passed");
  expect(result.captureCount).toBe(captureCount);
  expect(result.assertions.passed).toBe(assertionCount);
  expect(result.assertions.failed).toBe(0);
  expect(result.teardown.clean).toBe(true);
  for (const resource of ["timers", "imageHandles", "unixSockets", "shellSurfaces"] as const) {
    expect(result.teardown.resources[resource] ?? 0, resource).toBe(0);
  }
  expect(result.teardown.resources.engineAlive).toBe(false);
  for (const [resource, count] of Object.entries(result.teardown.resources)) {
    if (typeof count === "number") expect(count, resource).toBe(0);
  }
}

export function createBlurProfile(
  workspace: string,
  options: { blurShapes?: boolean } = {},
): string {
  const basePath = join(shellDir, "preview/profile.json");
  const base = JSON.parse(readFileSync(basePath, "utf8")) as {
    readonly fonts: { readonly manifest: string };
  };
  const outPath = join(workspace, "profile-blur.json");
  writeFileSync(
    outPath,
    JSON.stringify({
      ...base,
      backgroundBlur: true,
      ...options,
      fonts: {
        ...base.fonts,
        manifest: relative(workspace, resolve(dirname(basePath), base.fonts.manifest)),
      },
    }),
  );
  return outPath;
}

export type RecordedBlurRegion = "none" | "full" | readonly DeviceBounds[];

export function readCaptureFrame(out: string, surface: string, captureId: string) {
  return JSON.parse(
    readFileSync(join(out, "captures/surfaces", surface, `${captureId}.frame.json`), "utf8"),
  ) as {
    readonly renderer: { readonly alphaMode: string };
    readonly blurRegion?: RecordedBlurRegion;
    readonly blurShapes?: readonly (DeviceBounds & {
      readonly radii: readonly number[];
      readonly cornerExponent: number;
    })[];
    readonly windowGeometry?: DeviceBounds;
    readonly layer?: {
      readonly anchor: readonly string[];
      readonly exclusiveZone: number;
      readonly namespace: string;
      readonly output: string;
      readonly layer: string;
      readonly margin: {
        readonly top: number;
        readonly bottom: number;
        readonly left: number;
        readonly right: number;
      };
    };
  };
}

export function readCapture(out: string, surface: string, captureId: string) {
  const capture = join(out, "captures/surfaces", surface, captureId);
  return {
    frame: readCaptureFrame(out, surface, captureId),
    tree: JSON.parse(readFileSync(`${capture}.tree.json`, "utf8")) as PreviewTree,
    image: pngRgba(`${capture}.png`),
  };
}

export type PreviewCapture = ReturnType<typeof readCapture>;

export function blurRegionCoversPoint(
  blurRegion: RecordedBlurRegion | undefined,
  x: number,
  y: number,
): boolean {
  if (blurRegion === "full") return true;
  if (!Array.isArray(blurRegion)) return false;
  return blurRegion.some((s) => x >= s.x && x < s.x + s.width && y >= s.y && y < s.y + s.height);
}

export function blurRegionIntersectsRect(
  blurRegion: RecordedBlurRegion | undefined,
  rect: DeviceBounds,
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (blurRegion === "full") return true;
  if (!Array.isArray(blurRegion)) return false;
  const rx1 = rect.x + rect.width;
  const ry1 = rect.y + rect.height;
  return blurRegion.some(
    (s) => s.x < rx1 && s.x + s.width > rect.x && s.y < ry1 && s.y + s.height > rect.y,
  );
}

export interface RoundedBlurStripOptions {
  readonly maxTopInset?: number;
}

/** Verifies integer horizontal blur strips (<=256) strictly inside `bounds` with rounded corners excluded. */
export function assertRoundedBlurStrips(
  blurRegion: RecordedBlurRegion | undefined,
  bounds: DeviceBounds,
  radius: number,
  label: string,
  options?: RoundedBlurStripOptions,
): void {
  expect(Array.isArray(blurRegion), `${label}: blurRegion is rounded strip array`).toBe(true);
  const strips = blurRegion as readonly DeviceBounds[];
  expect(strips.length, `${label}: non-empty blur strips`).toBeGreaterThan(0);
  expect(strips.length, `${label}: blur strips <= 256 protocol cap`).toBeLessThanOrEqual(256);
  const [x0, y0, x1, y1] = [
    bounds.x - 1,
    bounds.y - 1,
    bounds.x + bounds.width + 1,
    bounds.y + bounds.height + 1,
  ];
  for (const s of strips) {
    expect(
      Number.isInteger(s.x) &&
        Number.isInteger(s.y) &&
        Number.isInteger(s.width) &&
        Number.isInteger(s.height),
      `${label}: integer strip`,
    ).toBe(true);
    expect(s.x, `${label}: left`).toBeGreaterThanOrEqual(x0);
    expect(s.y, `${label}: top`).toBeGreaterThanOrEqual(y0);
    expect(s.x + s.width, `${label}: right`).toBeLessThanOrEqual(x1);
    expect(s.y + s.height, `${label}: bottom`).toBeLessThanOrEqual(y1);
  }
  const midY = Math.floor(bounds.y + bounds.height / 2);
  const midStrips = strips.filter((s) => midY >= s.y && midY < s.y + s.height);
  expect(midStrips.length, `${label}: middle band covered`).toBeGreaterThan(0);
  expect(Math.min(...midStrips.map((s) => s.x)), `${label}: mid left`).toBeLessThanOrEqual(
    Math.ceil(bounds.x) + 1,
  );
  expect(
    Math.max(...midStrips.map((s) => s.x + s.width)),
    `${label}: mid right`,
  ).toBeGreaterThanOrEqual(Math.floor(bounds.x + bounds.width) - 1);

  if (radius >= 8) {
    const [lx, rx, ty, by] = [
      Math.floor(bounds.x),
      Math.floor(bounds.x + bounds.width - 0.01),
      Math.floor(bounds.y),
      Math.floor(bounds.y + bounds.height - 0.01),
    ];
    for (const [cx, cy] of [
      [lx, ty],
      [rx, ty],
      [lx, by],
      [rx, by],
    ] as const) {
      expect(blurRegionCoversPoint(strips, cx, cy), `${label}: corner (${cx},${cy}) excluded`).toBe(
        false,
      );
    }
  }
  if (options?.maxTopInset !== undefined) {
    const minY = Math.min(...strips.map((s) => s.y));
    const topStrips = strips.filter((s) => s.y === minY);
    const leftInset = Math.min(...topStrips.map((s) => s.x)) - bounds.x;
    const rightInset = bounds.x + bounds.width - Math.max(...topStrips.map((s) => s.x + s.width));
    expect(minY, `${label}: top strip y`).toBeLessThanOrEqual(Math.ceil(bounds.y) + 1);
    expect(leftInset, `${label}: left tangent inset`).toBeGreaterThan(0);
    expect(leftInset, `${label}: left tangent inset`).toBeLessThanOrEqual(options.maxTopInset);
    expect(rightInset, `${label}: right tangent inset`).toBeGreaterThan(0);
    expect(rightInset, `${label}: right tangent inset`).toBeLessThanOrEqual(options.maxTopInset);
  }
}

export interface SessionLockSnapshot {
  readonly state: string;
  readonly unlockCount: number;
  readonly coveredOutputs: readonly string[];
  readonly fallbackOutputs: readonly string[];
}

interface PreviewStep {
  readonly id: string;
  readonly result?: {
    readonly surfaces?: readonly string[];
    readonly inputRegionAccepted?: boolean;
    readonly readiness?: { readonly sessionLock?: SessionLockSnapshot };
  };
}

export function previewStep(out: string, stepId: string): PreviewStep {
  const steps = readFileSync(join(out, "steps.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as PreviewStep);
  const step = steps.find((candidate) => candidate.id === stepId);
  expect(step, stepId).toBeDefined();
  return step!;
}

export const previewSurfaces = (out: string, stepId: string): readonly string[] =>
  previewStep(out, stepId).result?.surfaces ?? [];

export function previewSessionLock(out: string, stepId: string): SessionLockSnapshot {
  const snapshot = previewStep(out, stepId).result?.readiness?.sessionLock;
  expect(snapshot, stepId).toBeDefined();
  return snapshot!;
}

export function sessionLockTrace(out: string): SessionLockSnapshot {
  const trace = JSON.parse(readFileSync(join(out, "services.json"), "utf8")) as {
    readonly records: readonly { readonly kind: string; readonly detail: SessionLockSnapshot }[];
  };
  const record = [...trace.records].reverse().find((candidate) => candidate.kind === "sessionLock");
  expect(record).toBeDefined();
  return record!.detail;
}

export function treeNode(tree: PreviewTree, testId: string): PreviewTreeNode {
  const node = tree.nodes.find((candidate) => candidate.testId === testId);
  expect(node, testId).toBeDefined();
  return node!;
}

export const hasNode = (tree: PreviewTree, testId: string): boolean =>
  tree.nodes.some((n) => n.testId === testId);

export const hasText = (tree: PreviewTree, text: string): boolean =>
  tree.nodes.some((n) => n.text === text);

export function expectNodes(tree: PreviewTree, ids: readonly string[]): void {
  for (const id of ids) expect(treeNode(tree, id).boundsLogical, id).toBeDefined();
}

export const diffNode = (a: PreviewCapture, b: PreviewCapture, testId: string): number =>
  diffRegionPixels(a.image, b.image, treeNode(a.tree, testId).boundsDevice!);

export function pixel(image: DecodedPng, x: number, y: number): number[] {
  const offset = (y * image.width + x) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
}

export function centerPixel(image: DecodedPng, bounds: DeviceBounds | undefined): number[] {
  expect(bounds).toBeDefined();
  return pixel(
    image,
    Math.floor(bounds!.x + bounds!.width / 2),
    Math.floor(bounds!.y + bounds!.height / 2),
  );
}

export function maxRowAlpha(image: DecodedPng, y: number): number {
  let max = 0;
  for (let x = 0; x < image.width; x++) {
    const alpha = image.data[(y * image.width + x) * 4 + 3] ?? 0;
    if (alpha > max) max = alpha;
  }
  return max;
}

export function maxColAlpha(image: DecodedPng, x: number): number {
  let max = 0;
  for (let y = 0; y < image.height; y++) {
    const alpha = image.data[(y * image.width + x) * 4 + 3] ?? 0;
    if (alpha > max) max = alpha;
  }
  return max;
}

export function pixelChannelDiff(a: readonly number[], b: readonly number[]): number {
  return Math.max(
    Math.abs((a[0] ?? 0) - (b[0] ?? 0)),
    Math.abs((a[1] ?? 0) - (b[1] ?? 0)),
    Math.abs((a[2] ?? 0) - (b[2] ?? 0)),
    Math.abs((a[3] ?? 0) - (b[3] ?? 0)),
  );
}

export function diffRegionPixels(
  before: DecodedPng,
  after: DecodedPng,
  bounds: DeviceBounds,
  threshold = 4,
): number {
  const x0 = Math.max(0, Math.floor(bounds.x));
  const y0 = Math.max(0, Math.floor(bounds.y));
  const x1 = Math.min(
    Math.min(before.width, after.width) - 1,
    Math.ceil(bounds.x + bounds.width) - 1,
  );
  const y1 = Math.min(
    Math.min(before.height, after.height) - 1,
    Math.ceil(bounds.y + bounds.height) - 1,
  );
  let diff = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idxB = (y * before.width + x) * 4;
      const idxA = (y * after.width + x) * 4;
      const delta = Math.max(
        Math.abs((before.data[idxB] ?? 0) - (after.data[idxA] ?? 0)),
        Math.abs((before.data[idxB + 1] ?? 0) - (after.data[idxA + 1] ?? 0)),
        Math.abs((before.data[idxB + 2] ?? 0) - (after.data[idxA + 2] ?? 0)),
        Math.abs((before.data[idxB + 3] ?? 0) - (after.data[idxA + 3] ?? 0)),
      );
      if (delta > threshold) diff++;
    }
  }
  return diff;
}

export function assertSameBounds(a: DeviceBounds, b: DeviceBounds, label: string): void {
  expect(a.x, `${label} x`).toBe(b.x);
  expect(a.y, `${label} y`).toBe(b.y);
  expect(a.width, `${label} width`).toBe(b.width);
  expect(a.height, `${label} height`).toBe(b.height);
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "switch",
  "slider",
  "menuItem",
  "menuItemCheckBox",
  "menuItemRadio",
  "tab",
  "radio",
]);

/** WCAG 2.2 SC 2.5.8: every visible interactive control meets >= 24x24px hit area. */
export function assertMinHitTargets(tree: PreviewTree, label: string): void {
  const controls = tree.nodes.filter(
    (node) => node.role && INTERACTIVE_ROLES.has(node.role) && node.boundsLogical,
  );
  expect(controls.length, label).toBeGreaterThan(0);
  for (const node of controls) {
    expect(
      node.boundsLogical!.width,
      `${label} ${node.testId ?? node.role} width`,
    ).toBeGreaterThanOrEqual(24);
    expect(
      node.boundsLogical!.height,
      `${label} ${node.testId ?? node.role} height`,
    ).toBeGreaterThanOrEqual(24);
  }
}

/** Verifies PopupSurface transparent corners, shadow bleed <= 8, windowGeometry insets, and optional blurRegion. */
export function assertPopupChrome(
  capture: PreviewCapture,
  rootTestId: string,
  label: string,
  opts: { readonly width?: number; readonly maxHeight?: number; readonly blurRadius?: number } = {},
): void {
  const w = capture.image.width - 1;
  const h = capture.image.height - 1;
  for (const [cx, cy] of [
    [0, 0],
    [w, 0],
    [0, h],
    [w, h],
  ] as const) {
    expect(pixel(capture.image, cx, cy), `${label} corner (${cx},${cy}) transparent`).toEqual([
      0, 0, 0, 0,
    ]);
  }
  expect(maxRowAlpha(capture.image, 0), `${label} top shadow <= 8`).toBeLessThanOrEqual(8);
  expect(maxRowAlpha(capture.image, h), `${label} bottom shadow <= 8`).toBeLessThanOrEqual(8);
  expect(maxColAlpha(capture.image, 0), `${label} left shadow <= 8`).toBeLessThanOrEqual(8);
  expect(maxColAlpha(capture.image, w), `${label} right shadow <= 8`).toBeLessThanOrEqual(8);

  const geom = capture.frame.windowGeometry!;
  expect(geom, `${label} windowGeometry`).toBeDefined();
  expect([geom.x, geom.y], `${label} geometryInsets`).toEqual([28, 20]);
  if (opts.width !== undefined) {
    expect(geom.width, `${label} width`).toBe(opts.width);
    expect(capture.image.width, `${label} buffer width`).toBe(opts.width + 56);
  }
  expect(capture.image.height, `${label} buffer height`).toBe(geom.height + 58);
  if (opts.maxHeight !== undefined)
    expect(geom.height, `${label} maxHeight`).toBeLessThanOrEqual(opts.maxHeight);

  const card = treeNode(capture.tree, rootTestId).boundsLogical!;
  expect([Math.round(card.x), Math.round(card.y)], `${label} card offset`).toEqual([28, 20]);
  expect(
    pixel(
      capture.image,
      Math.round(geom.x + geom.width / 2),
      Math.round(geom.y + geom.height + 6),
    )[3],
    `${label} drop shadow visible`,
  ).toBeGreaterThan(15);
  if (opts.blurRadius !== undefined) {
    assertRoundedBlurStrips(capture.frame.blurRegion, geom, opts.blurRadius, `${label} blurRegion`);
  }
}

export function assertRoundedHoverCorners(
  beforeImg: DecodedPng,
  afterImg: DecodedPng,
  bounds: DeviceBounds,
  label: string,
): void {
  const [x0, y0, x1, y1] = [
    Math.floor(bounds.x),
    Math.floor(bounds.y),
    Math.ceil(bounds.x + bounds.width) - 1,
    Math.ceil(bounds.y + bounds.height) - 1,
  ];
  for (const [cx, cy] of [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ] as const) {
    expect(
      pixelChannelDiff(pixel(beforeImg, cx, cy), pixel(afterImg, cx, cy)),
      `${label} corner (${cx},${cy})`,
    ).toBe(0);
  }
}

/** Verifies full-card hover paints both left & right card edges while preserving rounded outer corners. */
export function assertCardHover(
  rest: PreviewCapture,
  hover: PreviewCapture,
  cardTestId: string,
  label: string,
): void {
  const card = treeNode(rest.tree, cardTestId).boundsDevice!;
  expect(
    diffRegionPixels(rest.image, hover.image, {
      x: card.x + 4,
      y: card.y + 12,
      width: 20,
      height: 24,
    }),
    `${label} left edge hover`,
  ).toBeGreaterThan(10);
  expect(
    diffRegionPixels(rest.image, hover.image, {
      x: card.x + card.width - 14,
      y: card.y + Math.max(12, card.height - 28),
      width: 10,
      height: Math.min(20, Math.max(10, card.height - 14)),
    }),
    `${label} right edge hover`,
  ).toBeGreaterThan(10);
  assertRoundedHoverCorners(rest.image, hover.image, card, label);
}

/** Verifies hovering an embedded secondary control highlights only that control and leaves the card body unchanged. */
export function assertIsolatedHover(
  rest: PreviewCapture,
  hover: PreviewCapture,
  targetTestId: string,
  quietRect: DeviceBounds,
  label: string,
): void {
  const target = treeNode(rest.tree, targetTestId).boundsDevice!;
  expect(
    diffRegionPixels(rest.image, hover.image, target),
    `${label} target highlight`,
  ).toBeGreaterThan(10);
  expect(
    diffRegionPixels(rest.image, hover.image, quietRect),
    `${label} quiet region unchanged`,
  ).toBe(0);
}
