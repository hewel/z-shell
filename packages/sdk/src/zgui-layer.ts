import * as zgui from "@hewel/zgui";
import {
  LayerSurface,
  createEffect,
  createSignal,
  flush,
  getBackgroundBlurSupported,
  onCleanup,
  type Accessor,
  type LayerSurfaceProps,
  type NativeChild,
} from "@hewel/zgui";

export type BackgroundBlurMode = "none" | "region" | "shape" | "unknown";

interface ShellBlurBridge {
  readonly getBackgroundBlurMode?: () => unknown;
  readonly subscribeBackgroundBlurMode?: (listener: (mode: unknown) => void) => () => void;
  readonly getBackgroundBlurSupported?: () => unknown;
  readonly subscribeBackgroundBlurSupported?: (
    listener: (supported: unknown) => void,
  ) => () => void;
}

function parseBackgroundBlurMode(value: unknown): BackgroundBlurMode | null {
  return value === "none" || value === "region" || value === "shape" || value === "unknown"
    ? value
    : null;
}

function readShellBlurBridge(): ShellBlurBridge | undefined {
  const candidate = Reflect.get(globalThis, "__zguiShell");
  return typeof candidate === "object" && candidate !== null
    ? (candidate as ShellBlurBridge)
    : undefined;
}

function readOptionalZguiBlurMode(): (() => BackgroundBlurMode) | undefined {
  const fn = Reflect.get(zgui, "getBackgroundBlurMode");
  return typeof fn === "function" ? (fn as () => BackgroundBlurMode) : undefined;
}

function readBooleanBlurFallback(): BackgroundBlurMode {
  try {
    return getBackgroundBlurSupported() ? "unknown" : "none";
  } catch {
    return "none";
  }
}

function subscribeBridgeBlur(
  readInitial: () => BackgroundBlurMode,
  subscribe: ((listener: (next: unknown) => void) => () => void) | undefined,
  parse: (value: unknown) => BackgroundBlurMode | null,
): Accessor<BackgroundBlurMode> {
  let current: BackgroundBlurMode;
  try {
    current = readInitial();
  } catch {
    current = "none";
  }
  const [mode, setMode] = createSignal<BackgroundBlurMode>(current);
  let mounting = true;
  const unsubscribe = subscribe?.((next) => {
    const parsed = parse(next);
    if (!parsed || parsed === current) return;
    current = parsed;
    setMode(parsed);
    if (!mounting) flush();
  });
  mounting = false;
  onCleanup(() => {
    unsubscribe?.();
  });
  return mode;
}

/**
 * Reactive Wayland background-blur protocol mode advertised by the native host.
 *
 * Uses `@hewel/zgui`'s `getBackgroundBlurMode()` when available, or reads the
 * optional `getBackgroundBlurMode` / `subscribeBackgroundBlurMode` shell bridge
 * directly so older `@hewel/zgui` JS bundles still observe live `region` / `shape`
 * modes on newer `zgui-host` binaries. Older hosts exposing only boolean blur
 * support report `"unknown"` when true and `"none"` when false.
 */
export function useBackgroundBlurMode(): Accessor<BackgroundBlurMode> {
  const zguiBlurMode = readOptionalZguiBlurMode();
  if (zguiBlurMode) {
    return () => {
      try {
        return parseBackgroundBlurMode(zguiBlurMode()) ?? "none";
      } catch {
        return "none";
      }
    };
  }

  const shell = readShellBlurBridge();
  if (
    shell &&
    (typeof shell.getBackgroundBlurMode === "function" ||
      typeof shell.subscribeBackgroundBlurMode === "function")
  ) {
    return subscribeBridgeBlur(
      () =>
        parseBackgroundBlurMode(shell.getBackgroundBlurMode?.()) ??
        (shell.getBackgroundBlurSupported?.() === true ? "unknown" : "none"),
      shell.subscribeBackgroundBlurMode,
      parseBackgroundBlurMode,
    );
  }

  if (shell && typeof shell.subscribeBackgroundBlurSupported === "function") {
    return subscribeBridgeBlur(
      () => (shell.getBackgroundBlurSupported?.() === true ? "unknown" : "none"),
      shell.subscribeBackgroundBlurSupported,
      (next) => (next === true ? "unknown" : "none"),
    );
  }

  return readBooleanBlurFallback;
}

export function formatBackgroundBlurMode(mode: BackgroundBlurMode): string {
  switch (mode) {
    case "region":
      return "ext_background_effect_v1 (region)";
    case "shape":
      return "niri_blur_shape_v1 (shape)";
    case "unknown":
      return "Advertised (protocol unknown)";
    case "none":
      return "None (solid fallback)";
  }
}

export type ShellLayerNamespace =
  | "z-shell-wallpaper"
  | "z-shell-bar"
  | "z-shell-dock"
  | "z-shell-notifications"
  | "z-shell-overlay"
  | "z-shell-backdrop"
  | "z-shell-osd"
  | "z-shell-kimpanel";

export type MountedShellLayerNamespace = {
  readonly name: string;
  readonly output: string | null;
  readonly namespace: ShellLayerNamespace;
};

const mounted = new Map<symbol, MountedShellLayerNamespace>();

export function ShellLayerSurface(
  props: LayerSurfaceProps & { readonly namespace: ShellLayerNamespace },
): NativeChild {
  const mount = Symbol();
  createEffect(
    () => ({ name: props.name, output: props.output ?? null, namespace: props.namespace }),
    (value) => {
      mounted.set(mount, value);
    },
  );
  onCleanup(() => {
    mounted.delete(mount);
  });
  return LayerSurface(props);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Shell-declared namespaces, not a report of what the native host sent to Wayland. */
export function getMountedShellLayerNamespaces(): readonly MountedShellLayerNamespace[] {
  return [...mounted.values()].sort(
    (left, right) =>
      compare(left.name, right.name) ||
      compare(left.output ?? "", right.output ?? "") ||
      compare(left.namespace, right.namespace),
  );
}
