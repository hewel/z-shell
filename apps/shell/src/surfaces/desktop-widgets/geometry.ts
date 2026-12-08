import {
  MAX_WIDGET_ROW,
  widgetColumnSpan,
  type DesktopWidgetId,
  type WidgetCell,
  type WidgetPlacement,
  type WidgetSide,
} from "../../desktop-widget-layout.ts";
import type { BarAnchorBox, ResolvedBarLayout } from "../../topics.ts";

const GUTTER = 14;
const UNIT = 170;
const GAP = 16;
const PITCH = UNIT + GAP;
const CLUSTER_WIDTH = UNIT + PITCH;
const DOCK_DEPTH = 70; // capsule height + bottom inset

export interface FittedWidget {
  readonly placement: WidgetPlacement;
  readonly rect?: BarAnchorBox;
}

export interface WidgetGridMetrics {
  readonly left: number;
  readonly right: number;
  readonly rightX: number;
  readonly top: number;
  readonly rightY: number;
  readonly bottom: number;
  readonly reflow: boolean;
}

export interface WidgetGrid {
  readonly tiles: readonly FittedWidget[];
  readonly metrics: WidgetGridMetrics;
  readonly footer: {
    readonly x: number;
    readonly width: number;
    readonly bottom: number;
    readonly drawerHeight: number;
    readonly compact: boolean;
  };
}

export function widgetCellRect(
  metrics: WidgetGridMetrics,
  cell: WidgetCell,
  span: 1 | 2,
): BarAnchorBox {
  const clusterY = cell.side === "right" && metrics.reflow ? metrics.rightY : metrics.top;
  const x = (cell.side === "left" ? metrics.left : metrics.rightX) + cell.col * PITCH;
  const y = clusterY + cell.row * PITCH;
  const width = span === 2 ? CLUSTER_WIDTH : UNIT;
  return { x, y, width, height: UNIT };
}

export function resolveWidgetGrid(
  items: readonly WidgetPlacement[],
  size: { readonly width: number; readonly height: number },
  bar: Pick<ResolvedBarLayout, "position" | "exclusiveZone">,
  dock: boolean,
  editing: boolean,
): WidgetGrid {
  const inset = bar.exclusiveZone + GAP;
  const left = bar.position === "left" ? inset : GUTTER;
  const right = size.width - (bar.position === "right" ? inset : GUTTER);
  const top = bar.position === "top" ? inset : GUTTER;
  const availableWidth = right - left;
  const footerWidth = Math.max(1, Math.min(640, availableWidth));
  const compact = footerWidth < 600;
  const footerHeight = compact ? 100 : 54;
  const footerBottom = GUTTER + (dock ? DOCK_DEPTH : 0);
  const bottom = size.height - footerBottom - (editing ? footerHeight + GAP : 0);
  const reflow = availableWidth < CLUSTER_WIDTH * 2 + GAP;
  const rightX = right - CLUSTER_WIDTH;

  function fit(placement: WidgetPlacement, clusterY: number): FittedWidget {
    const x = (placement.side === "left" ? left : rightX) + placement.col * PITCH;
    const y = clusterY + placement.row * PITCH;
    const width = widgetColumnSpan(placement.id) === 2 ? CLUSTER_WIDTH : UNIT;
    return x >= left && x + width <= right && y + UNIT <= bottom
      ? { placement, rect: { x, y, width, height: UNIT } }
      : { placement };
  }

  let rightY = top;
  const tiles = items.map((placement) => {
    const fitted = fit(placement, top);
    if (reflow && placement.side === "left" && fitted.rect) {
      rightY = Math.max(rightY, fitted.rect.y + PITCH);
    }
    return fitted;
  });
  if (rightY !== top) {
    for (let index = 0; index < tiles.length; index++) {
      const tile = tiles[index]!;
      if (tile.placement.side === "right") tiles[index] = fit(tile.placement, rightY);
    }
  }
  return {
    tiles,
    metrics: { left, right, rightX, top, rightY, bottom, reflow },
    footer: {
      x: Math.max(left, Math.min(right - footerWidth, (size.width - footerWidth) / 2)),
      width: footerWidth,
      bottom: footerBottom,
      drawerHeight: Math.max(0, size.height - top - footerBottom - footerHeight - GAP),
      compact,
    },
  };
}

export type WidgetDropTarget =
  | { readonly kind: "noop"; readonly cell: WidgetCell; readonly rect: BarAnchorBox }
  | { readonly kind: "place"; readonly cell: WidgetCell; readonly rect: BarAnchorBox }
  | {
      readonly kind: "swap";
      readonly cell: WidgetCell;
      readonly otherId: DesktopWidgetId;
      readonly otherCell: WidgetCell;
      readonly rect: BarAnchorBox;
    }
  | { readonly kind: "blocked"; readonly cell: WidgetCell; readonly rect: BarAnchorBox };

function cellsOverlap(
  a: {
    readonly side: WidgetSide;
    readonly row: number;
    readonly col: number;
    readonly span: 1 | 2;
  },
  b: {
    readonly side: WidgetSide;
    readonly row: number;
    readonly col: number;
    readonly span: 1 | 2;
  },
): boolean {
  return a.side === b.side && a.row === b.row && a.col < b.col + b.span && b.col < a.col + a.span;
}

/** Visible empty/occupied slot outlines shown while dragging a desktop widget. */
export function widgetGuideRects(metrics: WidgetGridMetrics, span: 1 | 2): BarAnchorBox[] {
  const rects: BarAnchorBox[] = [];
  const sides: readonly WidgetSide[] = ["left", "right"];
  for (const side of sides) {
    const clusterY = side === "right" && metrics.reflow ? metrics.rightY : metrics.top;
    const maxRow = Math.min(MAX_WIDGET_ROW, Math.floor((metrics.bottom - clusterY - UNIT) / PITCH));
    if (maxRow < 0) continue;
    const cols: readonly (0 | 1)[] = span === 2 ? [0] : [0, 1];
    for (let row = 0; row <= maxRow; row++) {
      for (const col of cols) {
        const rect = widgetCellRect(metrics, { side, row, col }, span);
        if (
          rect.x >= metrics.left &&
          rect.x + rect.width <= metrics.right &&
          rect.y + UNIT <= metrics.bottom
        ) {
          rects.push(rect);
        }
      }
    }
  }
  return rects;
}

/** Map a dragged widget's surface-local center point to a snapped grid target (place, swap, or blocked). */
export function resolveWidgetDropTarget(
  items: readonly WidgetPlacement[],
  dragged: WidgetPlacement,
  center: { readonly x: number; readonly y: number },
  metrics: WidgetGridMetrics,
): WidgetDropTarget | null {
  const span = widgetColumnSpan(dragged.id);
  let side: WidgetSide;
  if (metrics.reflow) {
    side = center.y >= metrics.rightY - GAP / 2 ? "right" : "left";
  } else {
    const splitX = (metrics.left + CLUSTER_WIDTH + metrics.rightX) / 2;
    side = center.x >= splitX ? "right" : "left";
  }
  const clusterY = side === "right" && metrics.reflow ? metrics.rightY : metrics.top;
  const maxRow = Math.min(MAX_WIDGET_ROW, Math.floor((metrics.bottom - clusterY - UNIT) / PITCH));
  if (maxRow < 0) return null;

  const row = Math.max(0, Math.min(maxRow, Math.round((center.y - clusterY - UNIT / 2) / PITCH)));
  const clusterX = side === "left" ? metrics.left : metrics.rightX;
  const col: 0 | 1 = span === 2 ? 0 : center.x < clusterX + UNIT + GAP / 2 ? 0 : 1;
  const cell: WidgetCell = { side, row, col };
  const rect = widgetCellRect(metrics, cell, span);
  if (
    rect.x < metrics.left ||
    rect.x + rect.width > metrics.right ||
    rect.y + UNIT > metrics.bottom
  ) {
    return null;
  }

  if (side === dragged.side && row === dragged.row && col === dragged.col) {
    return { kind: "noop", cell, rect };
  }

  const candidate = { side, row, col, span };
  const colliding = items.filter(
    (other) =>
      other.id !== dragged.id &&
      cellsOverlap(candidate, {
        side: other.side,
        row: other.row,
        col: other.col,
        span: widgetColumnSpan(other.id),
      }),
  );

  if (colliding.length === 0) {
    return { kind: "place", cell, rect };
  }

  if (colliding.length === 1) {
    const other = colliding[0]!;
    const otherSpan = widgetColumnSpan(other.id);
    const otherCell: WidgetCell =
      otherSpan === span
        ? { side: dragged.side, row: dragged.row, col: dragged.col }
        : otherSpan === 1
          ? { side: dragged.side, row: dragged.row, col: other.col }
          : { side: dragged.side, row: dragged.row, col: 0 };

    const swapValid =
      otherCell.col + otherSpan <= 2 &&
      !items.some(
        (third) =>
          third.id !== dragged.id &&
          third.id !== other.id &&
          cellsOverlap(
            { ...otherCell, span: otherSpan },
            {
              side: third.side,
              row: third.row,
              col: third.col,
              span: widgetColumnSpan(third.id),
            },
          ),
      );
    if (swapValid) {
      return { kind: "swap", cell, otherId: other.id, otherCell, rect };
    }
  }

  return { kind: "blocked", cell, rect };
}

export type WidgetMove = "previous" | "next" | "cluster";

/** Slot moves skip occupied cells; the cluster move starts at the same slot on the other side. */
export function nextWidgetSlot(
  items: readonly WidgetPlacement[],
  item: WidgetPlacement,
  move: WidgetMove,
): WidgetCell | undefined {
  const span = widgetColumnSpan(item.id);
  const side = move === "cluster" ? (item.side === "left" ? "right" : "left") : item.side;
  const columns = 3 - span;
  const slots = (MAX_WIDGET_ROW + 1) * columns;
  const origin = item.row * columns + item.col;
  const step = move === "previous" ? -1 : 1;
  for (
    let slot = origin + (move === "cluster" ? 0 : step), tried = 0;
    tried < slots && (move === "cluster" || (slot >= 0 && slot < slots));
    slot += step, tried++
  ) {
    const index = slot % slots;
    const row = Math.floor(index / columns);
    const col = index % columns === 0 ? 0 : 1;
    if (
      !items.some(
        (other) =>
          other.side === side &&
          other.row === row &&
          other.id !== item.id &&
          col < other.col + widgetColumnSpan(other.id) &&
          other.col < col + span,
      )
    ) {
      return { side, row, col };
    }
  }
  return undefined;
}
