import type { Accessor, NativeNode } from "@hewel/zgui";
import type { ZShellClient } from "./client.ts";

export * from "./zgui-transport.ts";
export * from "./zgui-media.ts";
export * from "./zgui-hooks.ts";
export * from "./motion.ts";
export * from "./zgui-motion.ts";
export * from "./zgui-layer.ts";

/** Available presentations for a horizontal bar widget, from most to least detail. */
export type BarWidgetDensity = "full" | "compact" | "minimal";

/** Props injected by the shell into a plugin's bar widget. */
export interface PluginWidgetProps {
  readonly client: Accessor<ZShellClient | undefined>;
  readonly vertical: boolean;
  /** Live layout hint for this bar. Read reactively; vertical widgets can ignore it. */
  readonly density: BarWidgetDensity;
  readonly onOpenPanel: (entryId?: string, anchor?: NativeNode) => void;
  readonly onOpenSettings?: () => void;
}
