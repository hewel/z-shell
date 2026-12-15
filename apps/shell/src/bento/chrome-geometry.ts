import {
  PANEL_MAX_HEIGHTS,
  POPOVER_SHADOW_INSETS,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  type BarSettings,
  type LogicalSize,
  type ResolvedBarLayout,
  type WaylandOutputsSnapshot,
} from "../topics.ts";

const dock = { height: 60, bottomMargin: 10, layerHeight: 112, exclusiveZone: 0 } as const;
const ceiling = Math.max(...Object.values(PANEL_MAX_HEIGHTS));

export interface ResolvedChromeGeometry {
  readonly bar: ResolvedBarLayout;
  readonly dock: typeof dock & { readonly width: number };
  readonly popover: {
    readonly shadowInsets: typeof POPOVER_SHADOW_INSETS;
    readonly gap: number;
    readonly safeWidth: number;
    readonly safeHeight: number;
  };
  readonly cssTokens: Readonly<Record<`--${string}`, string>>;
}

/** Per-output budgets are logical content pixels. Wayland geometry insets exclude shadow bleed. */
export function resolveChromeGeometry(
  settings: BarSettings | undefined,
  monitor: Parameters<typeof resolveMonitorLogicalSize>[0],
  outputs?: WaylandOutputsSnapshot,
): ResolvedChromeGeometry {
  const size: LogicalSize = resolveMonitorLogicalSize(monitor, outputs);
  const bar = resolveBarLayout(settings, size);
  const gap = bar.style === "docked" ? 10 : 12;
  const inset = bar.exclusiveZone + gap;
  const safeWidth = Math.max(0, size.width - (bar.isVertical ? inset : 0));
  const safeHeight = Math.max(0, Math.min(ceiling, size.height - (bar.isVertical ? 0 : inset)));
  const shadowInsets = POPOVER_SHADOW_INSETS;
  return {
    bar,
    dock: { ...dock, width: Math.max(1, Math.round(size.width)) },
    popover: { shadowInsets, gap, safeWidth, safeHeight },
    cssTokens: {
      "--bar-exclusive-zone": `${bar.exclusiveZone}px`,
      "--dock-height": `${dock.height}px`,
      "--dock-layer-height": `${dock.layerHeight}px`,
      "--dock-bottom-margin": `${dock.bottomMargin}px`,
      "--popover-gap": `${gap}px`,
      "--popover-safe-height": `${safeHeight}px`,
      "--popover-safe-width": `${safeWidth}px`,
      "--popover-shadow-insets": `${shadowInsets.top}px ${shadowInsets.right}px ${shadowInsets.bottom}px ${shadowInsets.left}px`,
    },
  };
}
