import { Option, Schema } from "effect";
import { MAX_IDENTIFIER_LEN, MAX_SEGMENT_LEN } from "@z-shell/sdk";
import {
  DEFAULT_BAR_SETTINGS,
  barPluginOutputMatches,
  pluginBarWidgetKey,
  projectPluginBarWidgets,
  serializeBarPluginRow,
  type BarPluginMonitor,
  type BarPluginZone,
  type BarPluginsSettings,
  type PluginBarWidgetRegistration,
  type PluginBarWidgetRow,
  type PluginBarWidgetRows,
} from "./topics.ts";

export const BAR_ZONES = ["left", "center", "right"] as const;
export type BarZone = (typeof BAR_ZONES)[number];
type Zones<T> = Readonly<Record<BarZone, readonly T[]>>;

export const BAR_BUILTINS = [
  "launcher",
  "workspaces",
  "active_window",
  "clock",
  "media",
  "sysmon",
  "tray",
  "system",
  "keep_awake",
  "ime",
  "privacy",
  "clipboard",
] as const;
export type BarBuiltin = (typeof BAR_BUILTINS)[number];
export const SPACER_WIDTHS = [12, 24, 48] as const;
export type SpacerWidth = (typeof SPACER_WIDTHS)[number];

const slugPart = `[a-z0-9_](?:[a-z0-9_-]{0,${MAX_SEGMENT_LEN - 2}}[a-z0-9_])?`;
const entryPattern = `${slugPart}/${slugPart}:${slugPart}`;
const end = "(?![\\s\\S])";
const slug = Schema.String.check(Schema.isPattern(new RegExp(`^${slugPart}${end}`, "u")));
const entry = Schema.String.check(
  Schema.isPattern(new RegExp(`^${entryPattern}${end}`, "u")),
  Schema.isBetweenLength(1, MAX_IDENTIFIER_LEN),
);
const output = Schema.String.check(
  Schema.isPattern(/^(?=.*[^\p{White_Space}/])[^/\p{Cc}]+(?![\s\S])/u),
);
const pluginPrefix = "plugin:";
const BarLayoutWireItemSchema = Schema.Union([
  Schema.Literals(BAR_BUILTINS),
  Schema.Literals(["blank_spacer", "flex_spacer", "separator"]),
  Schema.TemplateLiteral([pluginPrefix, Schema.String]).check(
    Schema.isPattern(new RegExp(`^${pluginPrefix}${entryPattern}${end}`, "u")),
    Schema.isBetweenLength(pluginPrefix.length + 1, pluginPrefix.length + MAX_IDENTIFIER_LEN),
  ),
  Schema.Struct({
    kind: Schema.Literal("blank_spacer"),
    width: Schema.optionalKey(Schema.Literals(SPACER_WIDTHS)),
  }),
  Schema.Struct({ plugin: entry, instance: slug, output: Schema.optionalKey(output) }),
]);
const zoneSchema = Schema.Array(BarLayoutWireItemSchema);
export const BarLayoutWireSchema = Schema.Struct({
  left: zoneSchema,
  center: zoneSchema,
  right: zoneSchema,
});
export type BarLayoutWireItem = typeof BarLayoutWireItemSchema.Type;
export type BarLayoutWire = typeof BarLayoutWireSchema.Type;

export interface BarPluginReference {
  readonly kind: "plugin";
  readonly entry: string;
  readonly instance: string;
  readonly output?: string;
}

export type BarLayoutItem =
  | { readonly kind: "builtin"; readonly id: BarBuiltin }
  | { readonly kind: "blank_spacer"; readonly width: SpacerWidth }
  | { readonly kind: "flex_spacer" | "separator" }
  | BarPluginReference;
export type BarLayout = Zones<BarLayoutItem>;

const builtin = (id: BarBuiltin): BarLayoutItem => ({ kind: "builtin", id });
const reference = (
  entry: string,
  instance: string,
  output?: string | null,
): BarPluginReference => ({
  kind: "plugin",
  entry,
  instance,
  ...(output != null ? { output } : {}),
});
const pluginKey = (item: BarPluginReference) =>
  pluginBarWidgetKey(item.entry, item.instance, item.output);

export const DEFAULT_BAR_ITEM_LAYOUT: BarLayout = {
  left: [builtin("launcher"), builtin("workspaces"), builtin("active_window")],
  center: [builtin("clock")],
  right: [
    builtin("media"),
    builtin("sysmon"),
    builtin("tray"),
    builtin("ime"),
    builtin("keep_awake"),
    builtin("privacy"),
    builtin("system"),
  ],
};

export const RESET_BAR_LAYOUT_PATCH = {
  bar: {
    layout: null,
    position: DEFAULT_BAR_SETTINGS.position,
    style: DEFAULT_BAR_SETTINGS.style,
    gaps: DEFAULT_BAR_SETTINGS.gaps,
    edge_overrides: null,
    launcher_enabled: DEFAULT_BAR_SETTINGS.launcher_enabled,
    clock_24h: DEFAULT_BAR_SETTINGS.clock_24h,
    clock_seconds: DEFAULT_BAR_SETTINGS.clock_seconds,
    workspace_numbers: DEFAULT_BAR_SETTINGS.workspace_numbers,
    workspace_style: null,
    workspace_direction: null,
  },
} as const;

function mapZones<T>(map: (zone: BarZone) => readonly T[]): Zones<T> {
  return { left: map("left"), center: map("center"), right: map("right") };
}

const decodeWire = Schema.decodeUnknownOption(BarLayoutWireSchema, { onExcessProperty: "error" });
const hasBuiltin = (wire: string): wire is BarBuiltin => BAR_BUILTINS.some((id) => id === wire);

export function decodeBarLayout(input: unknown): BarLayout | undefined {
  const wire = Option.getOrUndefined(decodeWire(input));
  if (!wire) return undefined;
  const seen = new Set<string>();
  const layout = mapZones((zone) =>
    wire[zone].map((item): BarLayoutItem => {
      if (typeof item !== "string") {
        return "plugin" in item
          ? reference(item.plugin, item.instance, item.output)
          : {
              kind: "blank_spacer",
              width: item.width ?? 24,
            };
      }
      if (hasBuiltin(item)) return builtin(item);
      if (item === "blank_spacer") return { kind: item, width: 24 };
      if (item === "flex_spacer" || item === "separator") return { kind: item };
      return reference(item.slice(pluginPrefix.length), "default");
    }),
  );
  for (const zone of BAR_ZONES) {
    for (const item of layout[zone]) {
      const key =
        item.kind === "builtin" ? item.id : item.kind === "plugin" ? pluginKey(item) : null;
      if (key !== null) {
        if (seen.has(key)) return undefined;
        seen.add(key);
      }
    }
  }
  return layout;
}

function encodeItem(item: BarLayoutItem): BarLayoutWireItem {
  switch (item.kind) {
    case "builtin":
      return item.id;
    case "blank_spacer":
      return item.width === 24 ? item.kind : item;
    case "flex_spacer":
    case "separator":
      return item.kind;
    case "plugin": {
      const { entry, instance, output } = item;
      return { plugin: entry, instance, ...(output !== undefined ? { output } : {}) };
    }
  }
}

export function encodeBarLayout(layout: BarLayout): BarLayoutWire {
  return mapZones((zone) => layout[zone].map(encodeItem));
}

export function nextSpacerWidth(width: SpacerWidth): SpacerWidth {
  return width === 12 ? 24 : width === 24 ? 48 : 12;
}

export type ResolvedBarItem<T> =
  | Exclude<BarLayoutItem, BarPluginReference>
  | (BarPluginReference & {
      readonly registration: T;
    });

function fillPluginSlots<T extends BarPluginReference, U = never>(
  items: readonly BarLayoutItem[],
  plugins: readonly T[],
  zone: BarZone,
  keyOf: (item: BarPluginReference) => string,
  retain?: (item: BarPluginReference) => U | undefined,
): readonly (Exclude<BarLayoutItem, BarPluginReference> | T | U)[] {
  const eligible = new Set(plugins.map(keyOf));
  const result: (Exclude<BarLayoutItem, BarPluginReference> | T | U)[] = [];
  // Count positional slots, not order: [bar.plugins] controls relative plugin order.
  const slots = new Set<string>();
  for (const item of items) {
    if (item.kind === "plugin") {
      const key = keyOf(item);
      if (eligible.has(key)) slots.add(key);
    }
  }
  const missing = plugins.length - slots.size;
  let next = zone === "right" ? missing : 0;
  for (let index = 0; index < next; index++) result.push(plugins[index]!);
  for (const item of items) {
    if (item.kind !== "plugin") result.push(item);
    else if (slots.delete(keyOf(item))) {
      const plugin = plugins[next++];
      if (plugin) result.push(plugin);
    } else if (!eligible.has(keyOf(item))) {
      const saved = retain?.(item);
      if (saved !== undefined) result.push(saved);
    }
  }
  for (; next < plugins.length; next++) result.push(plugins[next]!);
  return result;
}

/** Hides unavailable instances and resolves aliases against the monitor displaying this bar. */
export function resolveBarItems<T extends PluginBarWidgetRegistration>(
  layout: BarLayout | undefined,
  config: BarPluginsSettings | undefined,
  registrations: readonly T[],
  monitor: BarPluginMonitor,
): Zones<ResolvedBarItem<T>> {
  const ordered = projectPluginBarWidgets(registrations, config, monitor, (registration, rule) => ({
    ...reference(
      rule?.entry ?? registration.entryId,
      rule?.instance ?? registration.instanceSlug ?? registration.id,
      rule ? rule.output : registration.scopedOutputId,
    ),
    registration,
  }));
  const keyOf = (item: BarPluginReference) =>
    pluginBarWidgetKey(
      item.entry,
      item.instance,
      item.output !== undefined && barPluginOutputMatches(item.output, monitor)
        ? monitor.id
        : item.output,
    );
  return mapZones((zone) =>
    fillPluginSlots((layout ?? DEFAULT_BAR_ITEM_LAYOUT)[zone], ordered[zone], zone, keyOf),
  );
}

export interface BarItemOccurrence {
  readonly key: string;
  readonly item: BarLayoutItem;
}

export interface BarLayoutDraft {
  readonly zones: Zones<BarItemOccurrence>;
  readonly plugins: PluginBarWidgetRows;
  readonly nextKey: number;
}

/** Session keys stay stable across edits; no key is written to settings. */
export function createBarLayoutDraft(
  layout: BarLayout | undefined,
  plugins: PluginBarWidgetRows,
): BarLayoutDraft {
  let nextKey = 0;
  // Keep layout-only references without letting a hidden or moved rule generate a visual slot.
  const known = new Set(
    [...plugins.left, ...plugins.center, ...plugins.right, ...plugins.hidden].map((row) => row.key),
  );
  const zones = mapZones((zone) => {
    const rules = plugins[zone].map(({ entry, instance, output }) =>
      reference(entry, instance, output),
    );
    const items = (layout ?? DEFAULT_BAR_ITEM_LAYOUT)[zone];
    return fillPluginSlots(items, rules, zone, pluginKey, (item) =>
      known.has(pluginKey(item)) ? undefined : item,
    ).map((item) => ({ key: String(nextKey++), item }));
  });
  return { zones, plugins, nextKey };
}

/** Insertion indexes refer to the destination after removing the moving occurrence. */
export type BarLayoutEdit =
  | {
      readonly kind: "place";
      readonly zone: BarZone;
      readonly index: number;
      readonly item: BarLayoutItem;
    }
  | { readonly kind: "move"; readonly key: string; readonly zone: BarZone; readonly index: number }
  | { readonly kind: "remove" | "cycle_width"; readonly key: string }
  | { readonly kind: "remove_plugin_rule"; readonly pluginKey: string };

export interface BarLayoutPatch {
  readonly bar: { readonly layout: BarLayoutWire; readonly plugins?: Partial<BarPluginsSettings> };
}

export function applyBarLayoutEdit(
  draft: BarLayoutDraft,
  edit: BarLayoutEdit,
): { readonly draft: BarLayoutDraft; readonly patch: BarLayoutPatch } | undefined {
  const zones = { ...draft.zones };
  const plugins = { ...draft.plugins };
  let nextKey = draft.nextKey;
  const rows = [...plugins.left, ...plugins.center, ...plugins.right, ...plugins.hidden];
  let item: BarLayoutItem;
  let target: BarPluginZone | undefined;
  let row: PluginBarWidgetRow | undefined;
  if (edit.kind === "remove_plugin_rule") {
    row = rows.find((candidate) => candidate.key === edit.pluginKey && candidate.saved);
    if (!row) return undefined;
    for (const zone of BAR_ZONES) {
      zones[zone] = zones[zone].filter(
        ({ item }) => item.kind !== "plugin" || pluginKey(item) !== edit.pluginKey,
      );
    }
    item = reference(row.entry, row.instance, row.output);
  } else if (edit.kind === "place") {
    item = edit.item;
    if (
      BAR_ZONES.some((zone) =>
        zones[zone].some(
          ({ item: existing }) =>
            (item.kind === "builtin" && existing.kind === "builtin" && item.id === existing.id) ||
            (item.kind === "plugin" &&
              existing.kind === "plugin" &&
              pluginKey(item) === pluginKey(existing)),
        ),
      )
    )
      return undefined;
    const insert = insertOccurrence(zones[edit.zone], edit.index, { key: String(nextKey++), item });
    if (!insert) return undefined;
    zones[edit.zone] = insert;
    target = edit.zone;
  } else {
    const zone = BAR_ZONES.find((zone) => zones[zone].some(({ key }) => key === edit.key));
    if (zone === undefined) return undefined;
    const items = zones[zone].slice();
    const index = items.findIndex(({ key }) => key === edit.key);
    const occurrence = items[index]!;
    item = occurrence.item;
    if (edit.kind === "cycle_width") {
      if (item.kind !== "blank_spacer") return undefined;
      items[index] = { ...occurrence, item: { ...item, width: nextSpacerWidth(item.width) } };
      zones[zone] = items;
    } else {
      items.splice(index, 1);
      zones[zone] = items;
      if (edit.kind === "move") {
        if (edit.zone === zone && edit.index === index) return undefined;
        const insert = insertOccurrence(zones[edit.zone], edit.index, occurrence);
        if (!insert) return undefined;
        zones[edit.zone] = insert;
        target = edit.zone;
      } else {
        target = "hidden";
      }
    }
  }
  const changed: { -readonly [K in BarPluginZone]?: BarPluginsSettings[K] } = {};
  if (item.kind === "plugin") {
    const key = pluginKey(item);
    row ??= rows.find((candidate) => candidate.key === key);
    if (row) {
      const touched = new Set([row.zone]);
      plugins[row.zone] = plugins[row.zone].filter((candidate) => candidate.key !== key);
      if (target !== undefined) {
        touched.add(target);
        plugins[target] = [...plugins[target], { ...row, zone: target, saved: true }];
      }
      for (const zone of touched) {
        if (zone !== "hidden") {
          const byKey = new Map(plugins[zone].map((candidate) => [candidate.key, candidate]));
          plugins[zone] = zones[zone].flatMap(({ item }) => {
            const candidate = item.kind === "plugin" ? byKey.get(pluginKey(item)) : undefined;
            return candidate ? [candidate] : [];
          });
          // Implicit registrations append on the right: persist any prefix needed for this order.
          const through = plugins[zone].findLastIndex((candidate) => candidate.saved);
          plugins[zone] = plugins[zone].map((candidate, index) =>
            index <= through && !candidate.saved ? { ...candidate, saved: true } : candidate,
          );
        }
        changed[zone] = plugins[zone]
          .filter((candidate) => candidate.saved)
          .map(serializeBarPluginRow);
      }
    }
  }
  return {
    draft: { zones, plugins, nextKey },
    patch: {
      bar: {
        layout: mapZones((zone) => zones[zone].map(({ item }) => encodeItem(item))),
        ...(Object.keys(changed).length > 0 ? { plugins: changed } : {}),
      },
    },
  };
}

function insertOccurrence(
  items: readonly BarItemOccurrence[],
  index: number,
  item: BarItemOccurrence,
) {
  if (!Number.isInteger(index) || index < 0 || index > items.length) return undefined;
  const next = items.slice();
  next.splice(index, 0, item);
  return next;
}
