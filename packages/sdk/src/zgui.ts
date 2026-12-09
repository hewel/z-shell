import type { Accessor, NativeNode } from "@hewel/zgui";
import type { ZShellClient } from "./client.ts";

export * from "./zgui-transport.ts";
export * from "./zgui-media.ts";
export * from "./zgui-hooks.ts";
export * from "./motion.ts";
export * from "./zgui-motion.ts";
export * from "./zgui-layer.ts";

/** Props injected by the shell into a plugin's bar widget. */
export interface PluginWidgetProps {
  readonly client: Accessor<ZShellClient | undefined>;
  readonly vertical: boolean;
  readonly onOpenPanel: (entryId?: string, anchor?: NativeNode) => void;
  readonly onOpenSettings?: () => void;
}
