import { Option, Schema } from "effect";

export const DESKTOP_WIDGET_IDS = [
  "clock-weather",
  "now-playing",
  "ai-quota",
  "keep-awake",
  "system-telemetry",
  "calendar-agenda",
  "quick-tasks",
] as const;
export const DESKTOP_WIDGET_MATERIALS = ["tonal", "frosted", "minimal"] as const;
export const DESKTOP_WIDGET_SIDES = ["left", "right"] as const;
export const MAX_WIDGET_ROW = 31;

const connector = Schema.String.check(
  Schema.isPattern(/^(?!\p{White_Space})(?!.*\p{White_Space}(?![\s\S]))[^/\p{Cc}]+(?![\s\S])/u),
);
const Placement = Schema.Struct({
  id: Schema.Literals(DESKTOP_WIDGET_IDS),
  side: Schema.Literals(DESKTOP_WIDGET_SIDES),
  row: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WIDGET_ROW })),
  col: Schema.Literals([0, 1]),
});
const OutputLayout = Schema.Struct({ items: Schema.Array(Placement) });
export const DesktopWidgetsSchema = Schema.Struct({
  enabled: Schema.Boolean,
  material: Schema.Literals(DESKTOP_WIDGET_MATERIALS),
  items: Schema.Array(Placement),
  outputs: Schema.Record(connector, OutputLayout),
});
export type DesktopWidgetId = (typeof DESKTOP_WIDGET_IDS)[number];
export type DesktopWidgetMaterial = (typeof DESKTOP_WIDGET_MATERIALS)[number];
export type WidgetSide = (typeof DESKTOP_WIDGET_SIDES)[number];
export type WidgetPlacement = typeof Placement.Type;
export type WidgetCell = Omit<WidgetPlacement, "id">;
export type WidgetOutputLayout = typeof OutputLayout.Type;
export type DesktopWidgetsSettings = typeof DesktopWidgetsSchema.Type;

export const DEFAULT_DESKTOP_WIDGETS: DesktopWidgetsSettings = {
  enabled: false,
  material: "tonal",
  items: [
    { id: "clock-weather", side: "left", row: 0, col: 0 },
    { id: "now-playing", side: "left", row: 1, col: 0 },
    { id: "ai-quota", side: "left", row: 2, col: 0 },
    { id: "keep-awake", side: "left", row: 2, col: 1 },
    { id: "system-telemetry", side: "right", row: 0, col: 0 },
    { id: "calendar-agenda", side: "right", row: 1, col: 0 },
    { id: "quick-tasks", side: "right", row: 2, col: 0 },
  ],
  outputs: {},
};

export function widgetColumnSpan(id: DesktopWidgetId): 1 | 2 {
  return id === "ai-quota" || id === "keep-awake" ? 1 : 2;
}

function isInBounds({ id, row, col }: WidgetPlacement): boolean {
  return (
    Number.isInteger(row) &&
    row >= 0 &&
    row <= MAX_WIDGET_ROW &&
    Number.isInteger(col) &&
    col >= 0 &&
    col + widgetColumnSpan(id) <= 2
  );
}

function overlaps(a: WidgetPlacement, b: WidgetPlacement): boolean {
  return (
    a.side === b.side &&
    a.row === b.row &&
    a.col < b.col + widgetColumnSpan(b.id) &&
    b.col < a.col + widgetColumnSpan(a.id)
  );
}

function isValidLayout(items: readonly WidgetPlacement[]): boolean {
  if (items.length > DESKTOP_WIDGET_IDS.length) return false;
  return items.every(
    (item, index) =>
      isInBounds(item) &&
      !items.some(
        (other, otherIndex) =>
          otherIndex < index && (other.id === item.id || overlaps(item, other)),
      ),
  );
}

const decode = Schema.decodeUnknownOption(DesktopWidgetsSchema, { onExcessProperty: "error" });
export function decodeDesktopWidgets(input: unknown): DesktopWidgetsSettings | undefined {
  const settings = Option.getOrUndefined(decode(input));
  if (!settings || !isValidLayout(settings.items)) return undefined;
  return Object.values(settings.outputs).every(({ items }) => isValidLayout(items))
    ? settings
    : undefined;
}

/** Connector is the authored Wayland name, not a transient monitor ID. */
export function effectiveWidgetLayout(
  settings: DesktopWidgetsSettings,
  connector: string,
): readonly WidgetPlacement[] {
  return Object.hasOwn(settings.outputs, connector)
    ? settings.outputs[connector]!.items
    : settings.items;
}

/** Finds the next legal insertion cell, visiting the preferred cluster first. */
export function findWidgetCell(
  items: readonly WidgetPlacement[],
  id: DesktopWidgetId,
  preferred: WidgetSide,
): WidgetCell | undefined {
  if (items.some((item) => item.id === id)) return undefined;
  const sides = preferred === "left" ? DESKTOP_WIDGET_SIDES : (["right", "left"] as const);
  for (const side of sides) {
    for (let row = 0; row <= MAX_WIDGET_ROW; row++) {
      for (const col of [0, 1] as const) {
        const placement = { id, side, row, col };
        if (isInBounds(placement) && !items.some((other) => overlaps(placement, other)))
          return { side, row, col };
      }
    }
  }
  return undefined;
}

export type DesktopWidgetEdit =
  | { readonly kind: "place"; readonly connector: string; readonly placement: WidgetPlacement }
  | {
      readonly kind: "swap";
      readonly connector: string;
      readonly first: WidgetPlacement;
      readonly second: WidgetPlacement;
    }
  | { readonly kind: "remove"; readonly connector: string; readonly id: DesktopWidgetId }
  | { readonly kind: "inherit"; readonly connector: string }
  | { readonly kind: "material"; readonly material: DesktopWidgetMaterial }
  | { readonly kind: "enabled"; readonly enabled: boolean };

export interface DesktopWidgetPatch {
  readonly desktop_widgets: {
    readonly enabled?: boolean;
    readonly material?: DesktopWidgetMaterial;
    readonly outputs?: Readonly<Record<string, WidgetOutputLayout | null>>;
  };
}

const isConnector = Schema.is(connector);

/** Edits one connector's effective layout; other connectors and the global template are untouched. */
export function applyDesktopWidgetEdit(
  settings: DesktopWidgetsSettings,
  edit: DesktopWidgetEdit,
): { readonly settings: DesktopWidgetsSettings; readonly patch: DesktopWidgetPatch } | undefined {
  if (edit.kind === "material" || edit.kind === "enabled") {
    const change =
      edit.kind === "material" ? { material: edit.material } : { enabled: edit.enabled };
    if (
      edit.kind === "material"
        ? settings.material === edit.material
        : settings.enabled === edit.enabled
    )
      return undefined;
    return { settings: { ...settings, ...change }, patch: { desktop_widgets: change } };
  }
  const name = edit.connector;
  if (!isConnector(name)) return undefined;
  if (edit.kind === "inherit") {
    if (!Object.hasOwn(settings.outputs, name)) return undefined;
    const outputs = { ...settings.outputs };
    delete outputs[name];
    return {
      settings: { ...settings, outputs },
      patch: { desktop_widgets: { outputs: { [name]: null } } },
    };
  }
  const current = effectiveWidgetLayout(settings, name);
  const items = current.slice();
  if (edit.kind === "swap") {
    const firstIndex = current.findIndex((item) => item.id === edit.first.id);
    const secondIndex = current.findIndex((item) => item.id === edit.second.id);
    if (firstIndex < 0 || secondIndex < 0 || edit.first.id === edit.second.id) return undefined;
    items[firstIndex] = edit.first;
    items[secondIndex] = edit.second;
    if (!isValidLayout(items)) return undefined;
  } else if (edit.kind === "place") {
    const { placement } = edit;
    const id = placement.id;
    const index = current.findIndex((item) => item.id === id);
    if (
      !isInBounds(placement) ||
      current.some((item) => item.id !== id && overlaps(placement, item))
    )
      return undefined;
    const previous = current[index];
    if (
      previous?.side === placement.side &&
      previous.row === placement.row &&
      previous.col === placement.col
    )
      return undefined;
    if (index < 0) items.push(placement);
    else items[index] = placement;
  } else {
    const index = current.findIndex((item) => item.id === edit.id);
    if (index < 0) return undefined;
    items.splice(index, 1);
  }
  const layout = { items };
  return {
    settings: { ...settings, outputs: { ...settings.outputs, [name]: layout } },
    patch: { desktop_widgets: { outputs: { [name]: layout } } },
  };
}

const taskId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
export const QuickTasksSchema = Schema.Struct({
  version: Schema.Literal(1),
  next_id: taskId,
  items: Schema.Array(
    Schema.Struct({
      id: taskId,
      text: Schema.String.check(
        Schema.isBetweenCodePoints(1, 256),
        Schema.isPattern(/^(?!\p{White_Space})[\s\S]*[^\p{White_Space}](?![\s\S])/u),
      ),
      done: Schema.Boolean,
    }),
  ),
});
export type QuickTasksList = typeof QuickTasksSchema.Type;
export const EMPTY_QUICK_TASKS: QuickTasksList = { version: 1, next_id: 1, items: [] };
const decodeTasks = Schema.decodeUnknownOption(QuickTasksSchema, { onExcessProperty: "error" });

export function decodeQuickTasks(input: unknown): QuickTasksList | undefined {
  const table = Option.getOrUndefined(decodeTasks(input));
  if (!table || table.items.length > 200) return undefined;
  const ids = new Set<number>();
  for (const { id } of table.items) {
    if (id >= table.next_id || ids.has(id)) return undefined;
    ids.add(id);
  }
  return table;
}
