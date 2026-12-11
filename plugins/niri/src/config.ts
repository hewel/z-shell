import type { KdlNodeAst, KdlReadData, KdlValueAst } from "@z-shell/plugin-api";
import {
  isTransform,
  record,
  type Mode,
  type NiriOutput,
  type NiriRequest,
  type Transform,
} from "./socket.ts";

export const NIRI_DEFAULTS = {
  enable_theme: true,
  enable_rules: true,
  disable_chrome_xray: false,
  enable_motion_sync: true,
  enable_input: true,
  enable_outputs: true,
  enable_binds: false,
  border_preset: "m3_accent" as "glass_hairline" | "m3_accent",
  overview_mode: "native" as "native" | "custom",
  zoom_scale: 0.5,
  max_queue_depth: 64,
  override_gaps: false,
  layout_gaps: 16,
  override_corner_radius: false,
  corner_radius: 0,
  override_touchpad_tap: false,
  touchpad_tap: false,
  override_touchpad_natural_scroll: false,
  touchpad_natural_scroll: false,
  override_touchpad_dwt: false,
  touchpad_dwt: false,
  override_keyboard_numlock: false,
  keyboard_numlock: false,
  override_repeat_delay: false,
  repeat_delay: 600,
  override_repeat_rate: false,
  repeat_rate: 25,
  override_focus_follows_mouse: false,
  focus_follows_mouse: false,
  override_workspace_auto_back_and_forth: false,
  workspace_auto_back_and_forth: false,
  confirmed_outputs_json: "{}",
};
export type NiriConfig = typeof NIRI_DEFAULTS;
export const overrideFields = {
  gaps: ["override_gaps", "layout_gaps"],
  corner_radius: ["override_corner_radius", "corner_radius"],
  touchpad_tap: ["override_touchpad_tap", "touchpad_tap"],
  touchpad_natural_scroll: ["override_touchpad_natural_scroll", "touchpad_natural_scroll"],
  touchpad_dwt: ["override_touchpad_dwt", "touchpad_dwt"],
  keyboard_numlock: ["override_keyboard_numlock", "keyboard_numlock"],
  repeat_delay: ["override_repeat_delay", "repeat_delay"],
  repeat_rate: ["override_repeat_rate", "repeat_rate"],
  focus_follows_mouse: ["override_focus_follows_mouse", "focus_follows_mouse"],
  workspace_auto_back_and_forth: [
    "override_workspace_auto_back_and_forth",
    "workspace_auto_back_and_forth",
  ],
} as const;
export type OverrideField = keyof typeof overrideFields;
export const repeatLimits = {
  repeat_delay: { min: 100, max: 2000 },
  repeat_rate: { min: 1, max: 200 },
} as const;
export const includeSnippet = 'include optional=true "z-shell.kdl"';
export const fragments = ["theme", "rules", "input", "outputs", "binds"] as const;
export type Fragment = (typeof fragments)[number] | "entrypoint";

const quote = (value: string) => JSON.stringify(value).replace(/\\u([0-9a-f]{4})/g, "\\u{$1}");
const identifier = (value: string) =>
  /^[a-zA-Z][\w-]*$/.test(value) && !["true", "false", "null"].includes(value)
    ? value
    : quote(value);
export function arg(node: KdlNodeAst | undefined, index = 0): KdlValueAst | undefined {
  return node?.entries.filter((entry) => entry.name === null)[index]?.value;
}
function scalar(value: KdlValueAst): string {
  if (typeof value === "string") return quote(value);
  return value === null || typeof value === "boolean" ? String(value) : value.raw;
}
export function serialize(node: KdlNodeAst): string {
  const annotation = (type: string | null) => (type ? `(${identifier(type)})` : "");
  const head =
    annotation(node.ty) +
    identifier(node.name) +
    node.entries
      .map(
        (entry) =>
          ` ${entry.name === null ? "" : `${identifier(entry.name)}=`}${annotation(entry.ty)}${scalar(entry.value)}`,
      )
      .join("");
  return node.children === null ? head : block(head, node.children.map(serialize));
}
export function block(name: string, children: readonly string[]): string {
  return children.length === 0
    ? `${name} {}`
    : `${name} {\n${children.join("\n").replace(/^/gm, "    ")}\n}`;
}
function last(nodes: readonly KdlNodeAst[], name: string): KdlNodeAst | undefined {
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index]!;
    if (node.name === name) return node;
  }
  return undefined;
}
interface UserInput {
  readonly touchpad: readonly KdlNodeAst[];
  readonly focus: KdlNodeAst | undefined;
  readonly baseline: InputBaseline;
}
function numeric(value: KdlValueAst | undefined, fallback: number): number {
  if (!value || typeof value !== "object") return fallback;
  const raw = value.raw.replaceAll("_", "");
  const sign = raw.startsWith("-") ? -1 : 1;
  const parsed = sign * Number(raw.replace(/^[+-]/, ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}
const flag = (node: KdlNodeAst | undefined) => node !== undefined && arg(node) !== false;
export interface InputBaseline {
  readonly layout_gaps: number;
  readonly corner_radius: number;
  readonly cornerRadii: readonly number[];
  readonly touchpad_tap: boolean;
  readonly touchpad_natural_scroll: boolean;
  readonly touchpad_dwt: boolean;
  readonly keyboard_numlock: boolean;
  readonly repeat_delay: number;
  readonly repeat_rate: number;
  readonly focus_follows_mouse: boolean;
  readonly workspace_auto_back_and_forth: boolean;
}
export function readInput(nodes: readonly KdlNodeAst[]): UserInput {
  const children = (name: string) =>
    nodes.filter((node) => node.name === name).flatMap((node) => node.children ?? []);
  const input = children("input");
  const touchpad = last(input, "touchpad")?.children ?? [];
  // Niri replaces touchpad blocks but merges keyboard fields independently.
  const keyboard = input
    .filter((node) => node.name === "keyboard")
    .flatMap((node) => node.children ?? []);
  const radius = last(
    nodes
      .filter(
        (node) =>
          node.name === "window-rule" &&
          !node.children?.some((child) => child.name === "match" || child.name === "exclude"),
      )
      .flatMap((node) => node.children ?? []),
    "geometry-corner-radius",
  );
  const cornerRadii =
    radius?.entries
      .filter((entry) => entry.name === null)
      .map((entry) => numeric(entry.value, 0)) ?? [];
  return {
    touchpad,
    focus: last(input, "focus-follows-mouse"),
    baseline: {
      layout_gaps: numeric(arg(last(children("layout"), "gaps")), 16),
      corner_radius: cornerRadii[0] ?? 0,
      cornerRadii,
      touchpad_tap: flag(last(touchpad, "tap")),
      touchpad_natural_scroll: flag(last(touchpad, "natural-scroll")),
      touchpad_dwt: flag(last(touchpad, "dwt")),
      keyboard_numlock: flag(last(keyboard, "numlock")),
      repeat_delay: numeric(arg(last(keyboard, "repeat-delay")), NIRI_DEFAULTS.repeat_delay),
      repeat_rate: numeric(arg(last(keyboard, "repeat-rate")), NIRI_DEFAULTS.repeat_rate),
      focus_follows_mouse: flag(last(input, "focus-follows-mouse")),
      workspace_auto_back_and_forth: flag(last(input, "workspace-auto-back-and-forth")),
    } satisfies InputBaseline,
  };
}
export function inputFragment(
  config: NiriConfig,
  reduced: boolean,
  input: UserInput,
): string | null {
  const lines: string[] = [],
    settings: string[] = [];
  if (config.enable_motion_sync && reduced) lines.push("animations { off; }");
  if (config.enable_input) {
    if (config.override_gaps) lines.push(block("layout", [`gaps ${config.layout_gaps}`]));
    if (config.override_corner_radius)
      lines.push(block("window-rule", [`geometry-corner-radius ${config.corner_radius}`]));
    const touchpadOverrides = [
      ["tap", config.override_touchpad_tap, config.touchpad_tap],
      ["natural-scroll", config.override_touchpad_natural_scroll, config.touchpad_natural_scroll],
      ["dwt", config.override_touchpad_dwt, config.touchpad_dwt],
    ] as const;
    if (touchpadOverrides.some(([, enabled]) => enabled)) {
      // Niri replaces a whole touchpad block. Preserve the options we did not override.
      const touchpad = input.touchpad
        .filter(
          (node) => !touchpadOverrides.some(([name, enabled]) => enabled && name === node.name),
        )
        .map(serialize);
      for (const [name, enabled, value] of touchpadOverrides)
        if (enabled && value) touchpad.push(name);
      settings.push(block("touchpad", touchpad));
    }
    const keyboard: string[] = [];
    if (config.override_keyboard_numlock) keyboard.push(`numlock ${config.keyboard_numlock}`);
    if (config.override_repeat_delay) keyboard.push(`repeat-delay ${config.repeat_delay}`);
    if (config.override_repeat_rate) keyboard.push(`repeat-rate ${config.repeat_rate}`);
    if (keyboard.length) settings.push(block("keyboard", keyboard));
    // Upstream Niri has no syntax to unset an inherited focus-follows-mouse block.
    if (config.override_focus_follows_mouse && config.focus_follows_mouse) {
      settings.push(input.focus ? serialize(input.focus) : "focus-follows-mouse");
    }
    if (config.override_workspace_auto_back_and_forth)
      settings.push(`workspace-auto-back-and-forth ${config.workspace_auto_back_and_forth}`);
  }
  if (settings.length) lines.push(block("input", settings));
  return lines.length ? lines.join("\n") + "\n" : null;
}

export function themeFragment(
  input: unknown,
  preset: NiriConfig["border_preset"],
): string | undefined {
  const theme = record(input);
  const roles = record(theme?.scheme ?? theme?.roles ?? record(theme?.palette)?.roles);
  if (!roles) return undefined;
  const valid = (value: unknown): value is string =>
    typeof value === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value);
  const { primary, error } = roles;
  const inactive = roles.outline_variant ?? roles.outlineVariant;
  if (!valid(primary) || !valid(error) || !valid(inactive)) return undefined;
  const light = theme?.dark === false || theme?.mode === "light";
  const [activeBorder, inactiveBorder] =
    preset === "m3_accent"
      ? [primary, inactive]
      : light
        ? ["#00000024", "#00000010"]
        : ["#ffffff28", "#ffffff10"];
  const colors = (active: string, muted: string) => [
    `active-color ${quote(active)}`,
    `inactive-color ${quote(muted)}`,
    `urgent-color ${quote(error)}`,
  ];
  const surface = valid(roles.surface) ? roles.surface : inactive;
  return (
    [
      block("layout", [
        block("focus-ring", colors(activeBorder, inactiveBorder)),
        block("border", colors(activeBorder, inactiveBorder)),
        block("tab-indicator", colors(primary, inactive)),
        block("insert-hint", [`color ${quote(primary)}`]),
        block("shadow", [
          `color ${quote(valid(roles.shadow) ? `${roles.shadow.slice(0, 7)}66` : "#00000066")}`,
        ]),
      ]),
      block("overview", [`backdrop-color ${quote(surface)}`]),
      block("recent-windows", [
        block("highlight", [`active-color ${quote(primary)}`, `urgent-color ${quote(error)}`]),
      ]),
    ].join("\n") + "\n"
  );
}

export const wallpaperRule = `layer-rule {\n    match namespace="^z-shell-wallpaper$"\n    place-within-backdrop true\n}\n`;
export const overlayXrayRule = `layer-rule {\n    match namespace="^z-shell-overlay$"\n    background-effect {\n        xray false\n    }\n}\n`;
export const xrayRule = `layer-rule {\n    match namespace="^z-shell-(bar|dock|notifications|osd|kimpanel|overlay)$"\n    background-effect {\n        xray false\n    }\n}\n`;

export type ShadowDomain = "outputs" | "theme" | "input" | "rules";
export interface ShadowWarning {
  readonly domain: ShadowDomain;
  readonly message: string;
}

const themeChildren = new Set(["focus-ring", "border", "tab-indicator", "insert-hint", "shadow"]);

function resolveRelativePath(from: string, target: string): string {
  const slash = from.lastIndexOf("/");
  const base = slash >= 0 ? from.slice(0, slash).split("/") : [];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") base.pop();
    else base.push(part);
  }
  return base.join("/");
}

/**
 * Detects user KDL blocks whose position relative to `include "z-shell.kdl"` can shadow
 * managed fragments under upstream Niri merge semantics (first-match `output`, later-wins
 * `theme`/`input`/`layer-rule`).
 */
export function detectShadowWarnings(read: KdlReadData, config: NiriConfig): ShadowWarning[] {
  if (!read.valid || !read.includes.some((edge) => edge.target === "z-shell.kdl")) return [];
  const docs = new Map(read.documents.map((doc) => [doc.path, doc]));
  const warnings = new Map<ShadowDomain, string>();
  const active = new Set<string>();
  let sawManaged = false;

  const visit = (path: string) => {
    const doc = docs.get(path);
    if (!doc || doc.managed || active.has(path)) return;
    active.add(path);
    for (const node of doc.nodes) {
      if (node.name === "include") {
        const rawTarget = arg(node);
        if (typeof rawTarget === "string") {
          const target = resolveRelativePath(path, rawTarget);
          if (target === "z-shell.kdl") {
            sawManaged = true;
          } else {
            visit(target);
          }
        }
        continue;
      }
      if (!sawManaged) {
        if (node.name === "output" && config.enable_outputs && !warnings.has("outputs")) {
          warnings.set(
            "outputs",
            'User output blocks appear before z-shell.kdl. Niri applies the first matching output block, so move include optional=true "z-shell.kdl" above output blocks to manage displays.',
          );
        }
        continue;
      }
      if (
        config.enable_theme &&
        !warnings.has("theme") &&
        (node.name === "overview" ||
          node.name === "recent-windows" ||
          (node.name === "layout" &&
            (node.children ?? []).some((child) => themeChildren.has(child.name))))
      ) {
        warnings.set(
          "theme",
          "User layout, overview, or recent-windows blocks appear after z-shell.kdl and may override managed theme colors.",
        );
      }
      if (
        !warnings.has("input") &&
        ((config.enable_motion_sync && node.name === "animations") ||
          (config.enable_input &&
            (node.name === "input" ||
              (node.name === "layout" &&
                (node.children ?? []).some((child) => child.name === "gaps")) ||
              (node.name === "window-rule" &&
                !(node.children ?? []).some(
                  (child) => child.name === "match" || child.name === "exclude",
                ) &&
                (node.children ?? []).some((child) => child.name === "geometry-corner-radius")))))
      ) {
        warnings.set(
          "input",
          "User input, layout, or animations blocks appear after z-shell.kdl and may override managed settings.",
        );
      }
      if (
        config.enable_rules &&
        !warnings.has("rules") &&
        node.name === "layer-rule" &&
        (node.children ?? []).some(
          (child) => child.name === "place-within-backdrop" || child.name === "background-effect",
        )
      ) {
        warnings.set(
          "rules",
          "User layer-rule blocks appear after z-shell.kdl and may override managed wallpaper or X-ray rules.",
        );
      }
    }
    active.delete(path);
  };

  visit(read.root);
  const order: readonly ShadowDomain[] = ["outputs", "theme", "input", "rules"];
  return order.flatMap((domain) => {
    const message = warnings.get(domain);
    return message ? [{ domain, message }] : [];
  });
}

export function sanitizeNiriConfig(raw: Readonly<Record<string, unknown>>): NiriConfig {
  const next: Record<string, unknown> = { ...NIRI_DEFAULTS };
  for (const key of Object.keys(NIRI_DEFAULTS) as (keyof NiriConfig)[]) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) next[key] = raw[key];
  }
  return next as NiriConfig;
}

export interface OutputConfig {
  readonly scale?: number;
  readonly mode?: Mode;
  readonly customMode?: boolean;
  readonly transform?: Transform;
  readonly position?: { readonly x: number; readonly y: number };
  readonly vrr?: boolean;
  readonly vrrOnDemand?: boolean;
}
export interface PendingOutputConfirmation {
  readonly output: string;
  readonly config: OutputConfig;
  readonly previous: OutputConfig;
  readonly expiresAt: number;
}
export const outputKeys = ["scale", "mode", "transform", "position", "vrr"] as const;
export const transformNames: Record<Transform, string> = {
  Normal: "normal",
  "90": "90",
  "180": "180",
  "270": "270",
  Flipped: "flipped",
  Flipped90: "flipped-90",
  Flipped180: "flipped-180",
  Flipped270: "flipped-270",
};
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
export function parseOutputConfig(value: unknown): OutputConfig {
  const input = record(value);
  if (!input) throw new Error("Output config must be an object");
  const { scale, mode: rawMode, transform, position: rawPosition, vrr } = input;
  const mode = record(rawMode),
    position = record(rawPosition);
  if (scale !== undefined && !(typeof scale === "number" && scale >= 0.1 && scale <= 10))
    throw new Error("Invalid output scale");
  if (
    rawMode !== undefined &&
    (!mode ||
      !integer(mode.width, 1, 65535) ||
      !integer(mode.height, 1, 65535) ||
      !integer(mode.refreshRate, 1, 4294967295))
  )
    throw new Error("Invalid output mode");
  if (transform !== undefined && !isTransform(transform))
    throw new Error("Invalid output transform");
  if (
    rawPosition !== undefined &&
    (!position ||
      !integer(position.x, -2147483648, 2147483647) ||
      !integer(position.y, -2147483648, 2147483647))
  ) {
    throw new Error("Invalid output position");
  }
  if (vrr !== undefined && typeof vrr !== "boolean") throw new Error("Invalid VRR value");
  return {
    ...(scale === undefined ? {} : { scale }),
    ...(isTransform(transform) ? { transform } : {}),
    ...(typeof vrr === "boolean" ? { vrr } : {}),
    ...(mode
      ? {
          mode: {
            width: Number(mode.width),
            height: Number(mode.height),
            refreshRate: Number(mode.refreshRate),
          },
        }
      : {}),
    ...(position ? { position: { x: Number(position.x), y: Number(position.y) } } : {}),
  };
}
export function parseConfirmed(json: string): Map<string, OutputConfig> {
  const result = new Map<string, OutputConfig>();
  for (const [name, raw] of Object.entries(record(JSON.parse(json)) ?? {})) {
    const config = parseOutputConfig(raw);
    if (Object.keys(config).length) result.set(name, config);
  }
  return result;
}

function userOutputNode(
  nodes: readonly KdlNodeAst[],
  name: string,
  output?: NiriOutput,
): KdlNodeAst | undefined {
  // Match Niri's first applicable block, not the first connector-only block.
  const fold = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const connector = fold(name);
  const { make, model, serial } = output ?? {};
  const hardware =
    (make && make !== "Unknown") || (model && model !== "Unknown") || serial !== undefined
      ? fold(`${make ?? "Unknown"} ${model ?? "Unknown"} ${serial ?? "Unknown"}`)
      : undefined;
  return nodes.find((node) => {
    if (node.name !== "output") return false;
    const selector = arg(node);
    if (typeof selector !== "string") return false;
    const match = fold(selector);
    return match === connector || match === hardware;
  });
}

export function outputChanges(
  output: NiriOutput,
  proposed: OutputConfig,
  nodes: readonly KdlNodeAst[],
): OutputConfig {
  const mode = output.currentMode === null ? undefined : output.modes[output.currentMode];
  const logical = output.logical;
  if (!logical || !mode) throw new Error("Cannot preview an inactive output");
  if (proposed.vrr !== undefined && !output.vrrSupported)
    throw new Error("This output does not support VRR");
  if (
    proposed.mode &&
    !output.modes.some(
      (mode) =>
        mode.width === proposed.mode?.width &&
        mode.height === proposed.mode?.height &&
        mode.refreshRate === proposed.mode?.refreshRate,
    )
  )
    throw new Error("Mode is not advertised by the output");
  const vrr = last(
    userOutputNode(nodes, output.name, output)?.children ?? [],
    "variable-refresh-rate",
  );
  const onDemand =
    vrr?.entries.some((entry) => entry.name === "on-demand" && entry.value === true) ?? false;
  return {
    ...(proposed.scale === undefined ? {} : { scale: logical.scale }),
    ...(proposed.mode === undefined ? {} : { mode, customMode: output.customMode }),
    ...(proposed.transform === undefined ? {} : { transform: logical.transform }),
    ...(proposed.position === undefined ? {} : { position: { x: logical.x, y: logical.y } }),
    ...(proposed.vrr === undefined
      ? {}
      : { vrr: output.vrrEnabled || onDemand, vrrOnDemand: onDemand }),
  };
}

export function outputRequests(output: string, config: OutputConfig): NiriRequest[] {
  const requests: NiriRequest[] = [];
  const add = (action: Record<string, object>) => {
    requests.push({ Output: { output, action } });
  };
  if (config.mode) {
    const mode = {
      width: config.mode.width,
      height: config.mode.height,
      refresh: config.mode.refreshRate / 1000,
    };
    add(config.customMode ? { CustomMode: { mode } } : { Mode: { mode: { Specific: mode } } });
  }
  if (config.scale !== undefined) add({ Scale: { scale: { Specific: config.scale } } });
  if (config.transform !== undefined) add({ Transform: { transform: config.transform } });
  if (config.position) add({ Position: { position: { Specific: config.position } } });
  if (config.vrr !== undefined)
    add({ Vrr: { vrr: { vrr: config.vrr, on_demand: config.vrrOnDemand === true } } });
  return requests;
}

export function outputsFragment(
  confirmed: ReadonlyMap<string, OutputConfig>,
  nodes: readonly KdlNodeAst[],
  outputs: ReadonlyMap<string, NiriOutput>,
): string | null {
  if (!confirmed.size) return null;
  return (
    [...confirmed]
      .map(([name, config]) => {
        const userOutput = userOutputNode(nodes, name, outputs.get(name));
        const conflicting: Record<string, boolean> = {
          mode: !!config.mode,
          modeline: !!config.mode,
          scale: config.scale !== undefined,
          transform: config.transform !== undefined,
          position: !!config.position,
          "variable-refresh-rate": config.vrr !== undefined,
        };
        const lines = (userOutput?.children ?? [])
          .filter((node) => conflicting[node.name] !== true)
          .map(serialize);
        if (config.mode)
          lines.push(
            `mode ${quote(`${config.mode.width}x${config.mode.height}@${config.mode.refreshRate / 1000}`)}`,
          );
        if (config.scale !== undefined) lines.push(`scale ${config.scale}`);
        if (config.transform !== undefined)
          lines.push(`transform ${quote(transformNames[config.transform])}`);
        if (config.position) lines.push(`position x=${config.position.x} y=${config.position.y}`);
        if (config.vrr) lines.push("variable-refresh-rate");
        return block(`output ${quote(name)}`, lines);
      })
      .join("\n") + "\n"
  );
}
