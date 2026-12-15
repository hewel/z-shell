import { expect, test } from "bun:test";
import {
  findFirstOpenSlot,
  hasBentoCollision,
  measureBentoBox,
  migrateLegacyDesktopWidgets,
  negotiateBentoSpan,
  resolveBentoSafeInset,
  snapPointToBentoCell,
} from "../src/bento/grid.ts";
import { resolveChromeGeometry } from "../src/bento/chrome-geometry.ts";
import { DEFAULT_DESKTOP_WIDGETS } from "../src/desktop-widget-layout.ts";
import { DEFAULT_BAR_SETTINGS, POPOVER_SHADOW_INSETS } from "../src/topics.ts";

const grid = { unit: 69, gap: 8, columns: 4, rows: 8 };
test("tile edges share the physical pixel grid at fractional scale; drag stays inside", () => {
  expect(measureBentoBox(1, 2, 2, 2, grid)).toEqual({ x: 77, y: 154, width: 146, height: 146 });
  const scaled = { ...grid, scaleFactor: 1.25 };
  const box = measureBentoBox(1, 2, 2, 2, scaled);
  expect((box.x + box.width) * 1.25).toBeCloseTo(279);
  expect(box.x * 1.25).toBeCloseTo(96);
  expect(snapPointToBentoCell(box.x, box.y, 2, 2, scaled)).toEqual({ x: 1, y: 2 });
  expect(snapPointToBentoCell(-56, 900, 2, 2, grid)).toEqual({ x: 0, y: 6 });
});

test("rectangular collisions distinguish touching edges and ignore only the dragged instance", () => {
  const items = [
    { x: 0, y: 0, w: 2, h: 2, instance_id: "first" },
    { x: 3, y: 1, w: 1, h: 1, id: "wifi" },
  ];
  expect(hasBentoCollision(items, { x: 2, y: 0, w: 1, h: 2 })).toBe(false);
  const candidate = { x: 1, y: 1, w: 2, h: 1 };
  expect(hasBentoCollision(items, candidate)).toBe(true);
  expect(hasBentoCollision(items, candidate, "first")).toBe(false);
  expect(hasBentoCollision(items, { ...candidate, w: 3 }, "first")).toBe(true);
  expect(findFirstOpenSlot(items, 2, 2, 4, 4)).toEqual({ x: 0, y: 2 });
  expect(findFirstOpenSlot(items, 2, 2, 4, 2)).toBeNull();
});

test("span negotiation stays within the face contract and output budget", () => {
  const spans = [
    { w: 1, h: 1 },
    { w: 2, h: 1 },
    { w: 4, h: 2 },
  ];
  expect(negotiateBentoSpan(spans, { w: 4, h: 2 }, 4, 2)).toEqual({ w: 4, h: 2 });
  expect(negotiateBentoSpan(spans, { w: 4, h: 2 }, 3, 2)).toEqual({ w: 2, h: 1 });
  expect(negotiateBentoSpan([{ w: 2, h: 2 }], { w: 1, h: 1 }, 1, 1)).toBeNull();
});

test("migration keeps both lanes, compacts sparse rows and never drops a widget", () => {
  const legacy = DEFAULT_DESKTOP_WIDGETS.items.map((item) => ({
    ...item,
    row: item.row === 2 ? 31 : item.row,
  }));
  for (const columns of [1, 2, 4, 6, 9, 12]) {
    const tiles = migrateLegacyDesktopWidgets(legacy, columns);
    expect(tiles.map((tile) => tile.content)).toEqual(legacy.map((item) => item.id));
    expect(tiles).toEqual(migrateLegacyDesktopWidgets(legacy, columns));
    for (const tile of tiles) {
      const small = tile.content === "ai-quota" || tile.content === "keep-awake";
      expect(tile.h).toBe(small ? 1 : 2);
      if (small) expect(tile.w).toBe(1);
      else if (columns >= 2) expect([2, 3]).toContain(tile.w);
      expect(tile.x + tile.w).toBeLessThanOrEqual(columns);
      expect(tile.y + tile.h).toBeLessThanOrEqual(12);
      expect(hasBentoCollision(tiles, tile, tile.instance_id)).toBe(false);
    }
    if (columns >= 4) {
      const telemetry = tiles.find((t) => t.content === "system-telemetry")!;
      expect(telemetry.x + telemetry.w).toBe(columns);
      expect(tiles.map((t) => t.y)).toEqual([0, 2, 4, 4, 0, 2, 4]);
    }
  }
  expect(migrateLegacyDesktopWidgets([])).toEqual([]);
});

test("round safe content corners remain inside the arc", () => {
  for (const shape of ["circle", "pill"] as const) {
    const inset = resolveBentoSafeInset(shape, 100, 100);
    expect(Math.hypot(50 - inset, 50 - inset)).toBeLessThanOrEqual(50);
    expect(inset).toBeGreaterThan(resolveBentoSafeInset("rounded", 100, 100));
  }
});

test("popover budgets follow logical output dimensions and the bar edge", () => {
  const monitor = { width: 1600, height: 1200, logicalWidth: 800, logicalHeight: 600 };
  for (const position of ["top", "left", "right"] as const) {
    const { bar, dock, popover, cssTokens } = resolveChromeGeometry(
      { ...DEFAULT_BAR_SETTINGS, position },
      monitor,
    );
    expect(dock.width).toBe(800);
    expect(popover.shadowInsets).toBe(POPOVER_SHADOW_INSETS);
    expect(popover.safeWidth).toBe(
      800 - (position === "top" ? 0 : bar.exclusiveZone + popover.gap),
    );
    expect(popover.safeHeight).toBe(
      600 - (position === "top" ? bar.exclusiveZone + popover.gap : 0),
    );
    expect(cssTokens["--popover-safe-width"]).toBe(`${popover.safeWidth}px`);
  }
});
