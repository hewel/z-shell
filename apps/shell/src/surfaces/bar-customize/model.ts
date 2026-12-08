import {
  BAR_ZONES,
  type BarBuiltin,
  type BarItemOccurrence,
  type BarLayoutDraft,
  type BarLayoutEdit,
  type BarLayoutItem,
  type BarZone,
} from "../../bar-items.ts";
import type { ShellIconName } from "../../icons.tsx";
import { pluginBarWidgetKey, type BarPluginZone, type PluginBarWidgetRow } from "../../topics.ts";

export const BUILTIN_DESCRIPTORS: Readonly<Record<BarBuiltin, readonly [string, ShellIconName]>> = {
  launcher: ["Launcher", "apps"],
  workspaces: ["Workspaces", "overview"],
  active_window: ["Active window", "terminal"],
  clock: ["Clock", "clock"],
  media: ["Media", "musicNote"],
  sysmon: ["System monitor", "pulse"],
  tray: ["System tray", "menu"],
  system: ["System controls", "tune"],
  keep_awake: ["Keep awake", "coffee"],
  ime: ["Input method", "keyboardCapslock"],
  privacy: ["Privacy indicator", "mic"],
  clipboard: ["Clipboard", "copy"],
};

export const SPACERS = [
  { item: { kind: "blank_spacer", width: 24 }, detail: "Invisible gap · 12/24/48px · Repeatable" },
  { item: { kind: "flex_spacer" }, detail: "Auto-expands · Repeatable" },
  { item: { kind: "separator" }, detail: "Visible hairline · Repeatable" },
] as const;

export function itemIdentity(item: BarLayoutItem): string {
  return item.kind === "builtin"
    ? item.id
    : item.kind === "plugin"
      ? pluginBarWidgetKey(item.entry, item.instance, item.output)
      : item.kind;
}

export function itemLabel(item: BarLayoutItem, draft: BarLayoutDraft): string {
  switch (item.kind) {
    case "builtin":
      return BUILTIN_DESCRIPTORS[item.id][0];
    case "plugin": {
      const row =
        draft.plugins.left.find((row) => row.key === itemIdentity(item)) ??
        draft.plugins.center.find((row) => row.key === itemIdentity(item)) ??
        draft.plugins.right.find((row) => row.key === itemIdentity(item)) ??
        draft.plugins.hidden.find((row) => row.key === itemIdentity(item));
      return row?.title ?? item.entry;
    }
    case "blank_spacer":
      return `Blank space, ${item.width} pixels`;
    case "flex_spacer":
      return "Flexible space";
    case "separator":
      return "Separator";
  }
}

export function itemIcon(item: BarLayoutItem, vertical: boolean): ShellIconName {
  switch (item.kind) {
    case "builtin":
      return BUILTIN_DESCRIPTORS[item.id][1];
    case "plugin":
      return "extension";
    case "blank_spacer":
    case "flex_spacer":
      return vertical ? "arrowsVertical" : "arrowsHorizontal";
    case "separator":
      return vertical ? "separator" : "separatorVertical";
  }
}

export function zoneLabel(zone: BarZone, vertical: boolean): string {
  if (vertical) return zone === "left" ? "Top" : zone === "center" ? "Middle" : "Bottom";
  return zone === "left" ? "Left" : zone === "center" ? "Center" : "Right";
}

export type Selection = { readonly key: string } | { readonly item: BarLayoutItem };
export type Slot = { readonly zone: BarZone; readonly before: string | null };

export function findOccurrence(draft: BarLayoutDraft, key: string) {
  for (const zone of BAR_ZONES) {
    const index = draft.zones[zone].findIndex((occurrence) => occurrence.key === key);
    if (index !== -1) return { zone, index, occurrence: draft.zones[zone][index]! };
  }
  return undefined;
}

export function placedItem(
  draft: BarLayoutDraft,
  item: BarLayoutItem,
): BarItemOccurrence | undefined {
  if (item.kind !== "builtin" && item.kind !== "plugin") return undefined;
  const key = itemIdentity(item);
  for (const zone of BAR_ZONES) {
    const occurrence = draft.zones[zone].find(({ item }) => itemIdentity(item) === key);
    if (occurrence) return occurrence;
  }
  return undefined;
}

/** Translate a visual insertion slot to the reducer's post-removal index. */
export function editForSlot(
  draft: BarLayoutDraft,
  selection: Selection,
  slot: Slot,
): BarLayoutEdit | undefined {
  const items = draft.zones[slot.zone];
  const index =
    slot.before === null ? items.length : items.findIndex(({ key }) => key === slot.before);
  if (index < 0) return undefined;
  if ("item" in selection) return { kind: "place", item: selection.item, zone: slot.zone, index };
  const from = findOccurrence(draft, selection.key);
  if (!from) return undefined;
  return {
    kind: "move",
    key: selection.key,
    zone: slot.zone,
    index: from.zone === slot.zone && from.index < index ? index - 1 : index,
  };
}

export function pluginWidgetEdit(
  draft: BarLayoutDraft,
  widget: PluginBarWidgetRow,
  change: { readonly zone: BarPluginZone } | { readonly by: -1 | 1 },
): BarLayoutEdit | undefined {
  const { entry, instance, output } = widget;
  const item = {
    kind: "plugin",
    entry,
    instance,
    ...(output === undefined ? {} : { output }),
  } as const;
  const occurrence = placedItem(draft, item);
  if ("by" in change) {
    if (!occurrence || widget.zone === "hidden") return undefined;
    const peers = draft.plugins[widget.zone].filter(({ mounted }) => mounted);
    const other = peers[peers.findIndex(({ key }) => key === widget.key) + change.by];
    if (!other) return undefined;
    const items = draft.zones[widget.zone];
    const from = items.indexOf(occurrence);
    const index = items.findIndex(({ item }) => itemIdentity(item) === other.key);
    if (from === -1 || index === -1) return undefined;
    return { kind: "move", key: occurrence.key, zone: widget.zone, index };
  }
  if (change.zone === widget.zone) return undefined;
  if (change.zone === "hidden") return occurrence && { kind: "remove", key: occurrence.key };
  return editForSlot(draft, occurrence ? { key: occurrence.key } : { item }, {
    zone: change.zone,
    before: null,
  });
}
