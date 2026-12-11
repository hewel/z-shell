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

const BUILTIN_HINTS: Readonly<Partial<Record<BarBuiltin, string>>> = {
  active_window: "Shown when a window is focused",
  media: "Shown during media playback",
  tray: "Shown when tray apps are running",
  ime: "Shown when IME indicator is enabled",
  keep_awake: "Shown while Keep awake is active",
  privacy: "Shown while microphone is active",
};

export const SPACERS = [
  { item: { kind: "blank_spacer", width: 24 }, label: "Blank space", detail: "12 / 24 / 48px gap" },
  { item: { kind: "flex_spacer" }, label: "Flexible space", detail: "Auto-expands" },
  { item: { kind: "separator" }, label: "Separator", detail: "Hairline divider" },
] as const;

export function itemIdentity(item: BarLayoutItem): string {
  return item.kind === "builtin"
    ? item.id
    : item.kind === "plugin"
      ? pluginBarWidgetKey(item.entry, item.instance, item.output)
      : item.kind;
}

export function findPluginRow(draft: BarLayoutDraft, key: string): PluginBarWidgetRow | undefined {
  return (
    draft.plugins.left.find((row) => row.key === key) ??
    draft.plugins.center.find((row) => row.key === key) ??
    draft.plugins.right.find((row) => row.key === key) ??
    draft.plugins.hidden.find((row) => row.key === key)
  );
}

export function pluginScopeLabel(
  row: Pick<PluginBarWidgetRow, "output" | "instance" | "explicitInstance">,
): string {
  return [row.output, row.explicitInstance || row.instance !== "default" ? row.instance : undefined]
    .filter(Boolean)
    .join(" · ");
}

export function itemLabel(item: BarLayoutItem, draft: BarLayoutDraft): string {
  switch (item.kind) {
    case "builtin":
      return BUILTIN_DESCRIPTORS[item.id][0];
    case "plugin": {
      const row = findPluginRow(draft, itemIdentity(item));
      return row?.title ?? item.entry;
    }
    case "blank_spacer":
      return "Blank space";
    case "flex_spacer":
      return "Flexible space";
    case "separator":
      return "Separator";
  }
}

export function itemDetail(item: BarLayoutItem, draft: BarLayoutDraft): string | undefined {
  switch (item.kind) {
    case "builtin":
      return BUILTIN_HINTS[item.id];
    case "plugin": {
      const row = findPluginRow(draft, itemIdentity(item));
      const scope = row ? pluginScopeLabel(row) : (item.output ?? "");
      const base = scope ? `${item.entry} · ${scope}` : item.entry;
      return row && !row.mounted ? `${base} · Not mounted` : base;
    }
    case "blank_spacer":
      return "Fixed gap · Click size to cycle";
    case "flex_spacer":
      return "Expands to fill available space";
    case "separator":
      return "Visible hairline divider";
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

export function zoneShortLabel(zone: BarZone, vertical: boolean): string {
  if (vertical) return zone === "left" ? "T" : zone === "center" ? "M" : "B";
  return zone === "left" ? "L" : zone === "center" ? "C" : "R";
}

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

export function moveToZoneEdit(
  draft: BarLayoutDraft,
  key: string,
  zone: BarZone,
): BarLayoutEdit | undefined {
  const from = findOccurrence(draft, key);
  if (!from || from.zone === zone) return undefined;
  return { kind: "move", key, zone, index: draft.zones[zone].length };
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
  return occurrence
    ? moveToZoneEdit(draft, occurrence.key, change.zone)
    : { kind: "place", item, zone: change.zone, index: draft.zones[change.zone].length };
}
