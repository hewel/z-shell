import { widgetColumnSpan } from "../desktop-widget-layout.ts";
import type { BentoTilePlacement, BentoTileShape, WidgetPlacement } from "../topics.ts";

export interface BentoGridConfig {
  readonly unit: number;
  readonly gap: number;
  readonly columns: number;
  readonly rows: number;
  readonly scaleFactor?: number;
}
export interface BentoSpan {
  readonly w: number;
  readonly h: number;
}
export interface BentoCell {
  readonly x: number;
  readonly y: number;
}
interface GridItem extends BentoCell, BentoSpan {
  readonly id?: string;
  readonly instance_id?: string;
}

/** Snap both edges on the physical grid, returning logical coordinates for zgui. */
export function measureBentoBox(
  col: number,
  row: number,
  w: number,
  h: number,
  { unit, gap, scaleFactor = 1 }: BentoGridConfig,
) {
  const step = unit + gap;
  const snap = (px: number) => Math.round(px * scaleFactor) / scaleFactor;
  const x = snap(col * step),
    y = snap(row * step);
  return {
    x,
    y,
    width: snap((col + w) * step - gap) - x,
    height: snap((row + h) * step - gap) - y,
  };
}

export function hasBentoCollision(
  items: readonly GridItem[],
  candidate: GridItem,
  ignoreId?: string,
): boolean {
  const { x, y, w, h } = candidate;
  return items.some(
    (item) =>
      (ignoreId === undefined || (item.instance_id ?? item.id) !== ignoreId) &&
      item.x < x + w &&
      x < item.x + item.w &&
      item.y < y + h &&
      y < item.y + item.h,
  );
}

export function findFirstOpenSlot(
  items: readonly GridItem[],
  w: number,
  h: number,
  columns: number,
  rows: number,
): BentoCell | null {
  if (w < 1 || h < 1) return null;
  const candidate = { x: 0, y: 0, w, h };
  for (let y = 0; y <= rows - h; y++) {
    candidate.y = y;
    for (let x = 0; x <= columns - w; x++) {
      candidate.x = x;
      if (!hasBentoCollision(items, candidate)) return { x, y };
    }
  }
  return null;
}

/** Drag coordinates are the tile's logical top-left after subtracting the grab offset. */
export function snapPointToBentoCell(
  px: number,
  py: number,
  w: number,
  h: number,
  config: BentoGridConfig,
): BentoCell {
  const step = config.unit + config.gap;
  return {
    x: Math.max(0, Math.min(config.columns - w, Math.round(px / step))),
    y: Math.max(0, Math.min(config.rows - h, Math.round(py / step))),
  };
}

/** Prefer the nearest fitting span; ties follow the face's preference order. */
export function negotiateBentoSpan(
  supportedSpans: readonly BentoSpan[],
  requested: BentoSpan,
  maxCols: number,
  maxRows: number,
): BentoSpan | null {
  let best: BentoSpan | null = null;
  let distance = Infinity;
  for (const span of supportedSpans) {
    if (span.w < 1 || span.h < 1 || span.w > maxCols || span.h > maxRows) continue;
    const d = Math.abs(span.w - requested.w) + Math.abs(span.h - requested.h);
    if (d === 0) return span;
    if (d < distance) {
      best = span;
      distance = d;
    }
  }
  return best;
}

export const DESKTOP_BENTO_GAP = 12;

export function desktopBentoColumns(width: number) {
  const gap = DESKTOP_BENTO_GAP;
  return Math.min(12, Math.max(6, Math.floor((width + gap) / (96 + gap))));
}

/** Stack classic rows from each edge, sharing a row for paired single-cell widgets. */
export function migrateLegacyDesktopWidgets(
  items: readonly WidgetPlacement[],
  columns = 12,
): BentoTilePlacement[] {
  const cols = Math.min(12, Math.max(1, Math.floor(columns)));
  const tiles = new Array<BentoTilePlacement>(items.length);
  const nextY = new Array<number>(cols).fill(0);
  // Classic settings may be unsorted. Pack in visual order but retain source order and IDs.
  const order = items.map((_, i) => i).sort((a, b) => items[a]!.row - items[b]!.row);
  for (const i of order) {
    const item = items[i]!;
    const h = widgetColumnSpan(item.id);
    const w = h === 1 ? 1 : Math.min(cols, cols >= 10 ? 3 : 2);
    const x =
      item.side === "left"
        ? Math.min(cols - w, item.col)
        : Math.max(0, cols - Math.max(2, w) + item.col);
    let y = 0;
    for (let col = x; col < x + w; col++) y = Math.max(y, nextY[col]!);
    nextY.fill(y + h, x, x + w);
    tiles[i] = {
      instance_id: `${item.id}-${item.side}-${item.row}-${item.col}`,
      content: item.id,
      x,
      y,
      w,
      h,
      shape: "rounded",
      polarity: "auto",
    };
  }
  return tiles;
}

export function resolveBentoSafeInset(
  shape: BentoTileShape,
  width: number,
  height: number,
): number {
  const side = Math.min(width, height);
  if (shape === "cutout") return 0;
  // Inscribe the content rectangle inside the arc, not its bounding box.
  if (shape === "circle" || shape === "pill") return Math.ceil((side * (1 - Math.SQRT1_2)) / 2);
  return Math.min(16, Math.ceil(side * (shape === "squircle" ? 0.12 : 0.1)));
}
