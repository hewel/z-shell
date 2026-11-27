import { LayerSurface, createEffect, onCleanup, type LayerSurfaceProps, type NativeChild } from "@hewel/zgui";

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

export function ShellLayerSurface(props: LayerSurfaceProps & { readonly namespace: ShellLayerNamespace }): NativeChild {
  const mount = Symbol();
  createEffect(
    () => ({ name: props.name, output: props.output ?? null, namespace: props.namespace }),
    value => { mounted.set(mount, value); },
  );
  onCleanup(() => { mounted.delete(mount); });
  // zgui 0.1.3 ignores namespace in its placement allowlist. Keep every prop reactive for newer hosts.
  return LayerSurface(props);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Shell-declared namespaces, not a report of what the native host sent to Wayland. */
export function getMountedShellLayerNamespaces(): readonly MountedShellLayerNamespace[] {
  return [...mounted.values()].sort((left, right) =>
    compare(left.name, right.name) || compare(left.output ?? "", right.output ?? "") || compare(left.namespace, right.namespace),
  );
}
