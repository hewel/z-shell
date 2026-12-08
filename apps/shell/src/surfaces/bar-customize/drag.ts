import { createSignal, type Accessor, type NativeWindowRect } from "@hewel/zgui";
import { BAR_ZONES, type BarZone } from "../../bar-items.ts";
import type { ShellIconName } from "../../icons.tsx";
import type { ShellStore } from "../../store.ts";
import type { ResolvedBarLayout } from "../../topics.ts";
import type { Selection, Slot } from "./model.ts";

export interface MonitorPoint {
  readonly x: number;
  readonly y: number;
}

export interface MeasuredBarItem {
  readonly key: string;
  readonly rect: NativeWindowRect;
}

export interface MeasuredBarZone {
  readonly zone: BarZone;
  readonly rect: NativeWindowRect;
  readonly items: readonly MeasuredBarItem[];
}

export interface BarGeometrySnapshot {
  readonly vertical: boolean;
  readonly barRect: NativeWindowRect;
  readonly zones: readonly MeasuredBarZone[];
}

export type BarDropTarget =
  | { readonly kind: "slot"; readonly slot: Slot }
  | { readonly kind: "remove" };

export interface ActiveBarDrag {
  readonly monitorId: string;
  readonly source: "bar" | "palette";
  readonly selection: Selection;
  readonly label: string;
  readonly icon: ShellIconName;
  readonly pointer: MonitorPoint;
  readonly target: BarDropTarget | null;
}

export const BAR_DRAG_THRESHOLD_PX = 5;
const BAR_REORDER_SNAP_DISTANCE = 140;
const PALETTE_DROP_SNAP_DISTANCE = 110;
const BAR_AXIS_OVERSHOOT = 48;

/** Compute the top-left origin of a StatusBar LayerSurface in monitor-logical coordinates. */
export function barSurfaceOrigin(
  layout: Pick<ResolvedBarLayout, "position" | "margin" | "width">,
  monitorSize: { readonly width: number; readonly height: number },
): MonitorPoint {
  if (layout.position === "right") {
    return {
      x: Math.max(0, monitorSize.width - layout.margin.right - layout.width),
      y: layout.margin.top,
    };
  }
  return { x: layout.margin.left, y: layout.margin.top };
}

export function offsetRect(rect: NativeWindowRect, origin: MonitorPoint): NativeWindowRect {
  return {
    x: rect.x + origin.x,
    y: rect.y + origin.y,
    width: rect.width,
    height: rect.height,
  };
}

function pointInRect(point: MonitorPoint, rect: NativeWindowRect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

function intervalDistance(value: number, start: number, end: number): number {
  if (value < start) return start - value;
  if (value > end) return value - end;
  return 0;
}

/**
 * Pure hit-test resolving a monitor-space pointer coordinate to a bar insertion slot
 * (using item midpoints across all zones) or a palette drop-to-remove target.
 */
export function resolveBarDropTarget(
  pointer: MonitorPoint,
  snapshot: BarGeometrySnapshot | null,
  options: {
    readonly source: "bar" | "palette";
    readonly draggedKey?: string;
    readonly paletteRect?: NativeWindowRect | null;
  },
): BarDropTarget | null {
  if (!snapshot || snapshot.zones.length === 0) return null;

  const { barRect, vertical, zones } = snapshot;
  const crossDist = vertical
    ? intervalDistance(pointer.x, barRect.x, barRect.x + barRect.width)
    : intervalDistance(pointer.y, barRect.y, barRect.y + barRect.height);
  const mainCoord = vertical ? pointer.y : pointer.x;
  const barMainStart = vertical ? barRect.y : barRect.x;
  const barMainEnd = vertical ? barRect.y + barRect.height : barRect.x + barRect.width;
  const mainDist = intervalDistance(mainCoord, barMainStart, barMainEnd);

  // Dragging an existing bar item onto the customization palette removes it (Firefox-style).
  // Require the pointer to actually be outside the bar's immediate hit strip first.
  if (
    options.source === "bar" &&
    options.paletteRect &&
    crossDist > 12 &&
    pointInRect(pointer, options.paletteRect)
  ) {
    return { kind: "remove" };
  }

  const maxCross =
    options.source === "bar" ? BAR_REORDER_SNAP_DISTANCE : PALETTE_DROP_SNAP_DISTANCE;
  if (crossDist > maxCross || mainDist > BAR_AXIS_OVERSHOOT) {
    return null;
  }

  // Pick the closest zone along the bar's primary axis.
  let bestZone = zones[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const zone of zones) {
    const start = vertical ? zone.rect.y : zone.rect.x;
    const end = vertical ? zone.rect.y + zone.rect.height : zone.rect.x + zone.rect.width;
    const dist = intervalDistance(mainCoord, start, end);
    if (dist < bestDistance) {
      bestDistance = dist;
      bestZone = zone;
    }
  }

  // Compare pointer against each item's midpoint (skipping the dragged item itself).
  for (const item of bestZone.items) {
    if (options.draggedKey !== undefined && item.key === options.draggedKey) continue;
    const start = vertical ? item.rect.y : item.rect.x;
    const size = vertical ? item.rect.height : item.rect.width;
    if (mainCoord < start + size / 2) {
      return { kind: "slot", slot: { zone: bestZone.zone, before: item.key } };
    }
  }

  return { kind: "slot", slot: { zone: bestZone.zone, before: null } };
}

export interface BarDragBridge {
  readonly activeDrag: Accessor<ActiveBarDrag | null>;
  registerBar(monitorId: string, measure: () => BarGeometrySnapshot | null): () => void;
  registerPalette(monitorId: string, measure: () => NativeWindowRect | null): () => void;
  beginDrag(init: {
    readonly monitorId: string;
    readonly source: "bar" | "palette";
    readonly selection: Selection;
    readonly label: string;
    readonly icon: ShellIconName;
    readonly pointer: MonitorPoint;
  }): void;
  updateDrag(pointer: MonitorPoint): void;
  finishDrag(): ActiveBarDrag | null;
  cancelDrag(): void;
}

function createBarDragBridge(): BarDragBridge {
  const barProviders = new Map<string, () => BarGeometrySnapshot | null>();
  const paletteProviders = new Map<string, () => NativeWindowRect | null>();
  const [activeDrag, setActiveDrag] = createSignal<ActiveBarDrag | null>(null);
  let frozenBar: BarGeometrySnapshot | null = null;
  let frozenPalette: NativeWindowRect | null = null;

  function computeTarget(
    drag: Pick<ActiveBarDrag, "source" | "selection">,
    pointer: MonitorPoint,
  ): BarDropTarget | null {
    return resolveBarDropTarget(pointer, frozenBar, {
      source: drag.source,
      ...("key" in drag.selection ? { draggedKey: drag.selection.key } : {}),
      paletteRect: frozenPalette,
    });
  }

  return {
    activeDrag,
    registerBar(monitorId, measure) {
      barProviders.set(monitorId, measure);
      return () => {
        if (barProviders.get(monitorId) === measure) barProviders.delete(monitorId);
      };
    },
    registerPalette(monitorId, measure) {
      paletteProviders.set(monitorId, measure);
      return () => {
        if (paletteProviders.get(monitorId) === measure) paletteProviders.delete(monitorId);
      };
    },
    beginDrag(init) {
      frozenBar = barProviders.get(init.monitorId)?.() ?? null;
      frozenPalette = paletteProviders.get(init.monitorId)?.() ?? null;
      const target = computeTarget(init, init.pointer);
      setActiveDrag({ ...init, target });
    },
    updateDrag(pointer) {
      const current = activeDrag();
      if (!current) return;
      const target = computeTarget(current, pointer);
      setActiveDrag({ ...current, pointer, target });
    },
    finishDrag() {
      const current = activeDrag();
      frozenBar = null;
      frozenPalette = null;
      setActiveDrag(null);
      return current;
    },
    cancelDrag() {
      frozenBar = null;
      frozenPalette = null;
      setActiveDrag(null);
    },
  };
}

const bridges = new WeakMap<ShellStore, BarDragBridge>();
export function barDragBridge(store: ShellStore): BarDragBridge {
  const existing = bridges.get(store);
  if (existing) return existing;
  const bridge = createBarDragBridge();
  bridges.set(store, bridge);
  return bridge;
}

export function orderedMeasuredZones(
  zones: ReadonlyMap<BarZone, NativeWindowRect>,
  itemsByZone: ReadonlyMap<BarZone, readonly MeasuredBarItem[]>,
): MeasuredBarZone[] {
  const result: MeasuredBarZone[] = [];
  for (const zone of BAR_ZONES) {
    const rect = zones.get(zone);
    if (!rect) continue;
    result.push({ zone, rect, items: itemsByZone.get(zone) ?? [] });
  }
  return result;
}
