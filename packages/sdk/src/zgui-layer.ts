import {
  LayerSurface,
  createEffect,
  getBackgroundBlurMode,
  onCleanup,
  type Accessor,
  type BackgroundBlurMode,
  type LayerSurfaceProps,
  type NativeChild,
} from "@hewel/zgui";

export type { BackgroundBlurMode };

/**
 * Reactive Wayland background-blur protocol mode advertised by the native host.
 *
 * Delegates directly to `@hewel/zgui`'s `getBackgroundBlurMode()`, falling back
 * to `"none"` outside a mounted shell session.
 */
export function useBackgroundBlurMode(): Accessor<BackgroundBlurMode> {
  return () => {
    try {
      return getBackgroundBlurMode();
    } catch {
      return "none";
    }
  };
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
  | "z-shell-widgets"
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
