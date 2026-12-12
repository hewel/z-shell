import type { BarWidgetDensity } from "@z-shell/sdk/zgui";
import { BAR_ZONES, type BarBuiltin, type BarZone } from "../../bar-items.ts";
import type { BarTrackGroup } from "./BarZoneTrack.tsx";

export type BarTracks = Readonly<Record<BarZone, readonly BarTrackGroup[]>>;
export type BarWidths = Partial<Record<BarWidgetDensity, number>>;

const GAP = 6;
const RESTORE_MARGIN = 12;
// Let native flex truncate titles to a useful fragment before dropping the text altogether.
const titleBudget = { full: 136, compact: 80, minimal: 32 };

export function trayLimit(density: BarWidgetDensity) {
  return density === "minimal" ? 0 : density === "compact" ? 2 : undefined;
}

export function trackKind(group: BarTrackGroup) {
  if (group.kind !== "item") return group.kind;
  const item = group.items[0]!.item;
  return item.kind === "builtin" ? item.id : item.kind;
}

type Kind = BarBuiltin | "plugin" | "legacy-divider" | "blank_spacer" | "flex_spacer" | "separator";

interface Track {
  readonly group: BarTrackGroup;
  readonly zone: BarZone;
  readonly kind: Kind;
  readonly sizes: BarWidths;
  width: number;
}

export interface BarFit {
  readonly density: ReadonlyMap<string, BarWidgetDensity>;
  readonly hidden: ReadonlySet<string>;
  readonly left: number;
  readonly right: number;
  readonly center: number;
  readonly measuring: boolean;
}

const compactOrder: readonly Kind[] = ["active_window", "media", "plugin", "sysmon", "tray"];
const overflowOrder: readonly Kind[] = [
  "blank_spacer",
  "separator",
  "legacy-divider",
  "active_window",
  "media",
  "plugin",
  "sysmon",
  "clipboard",
  "launcher",
  "workspaces",
  "tray",
  "system",
  "clock",
];

/** Allocate minimum widths, not positions. Native flex distributes the spare pixels and truncates text. */
export function fitTopBar(
  groups: BarTracks,
  available: number,
  measured: ReadonlyMap<string, BarWidths>,
  tray: { visible: number; collapsed: boolean },
  docked: boolean,
  previous?: BarFit,
): BarFit {
  const density = new Map<string, BarWidgetDensity>();
  const hidden = new Set<string>();
  const widths = { left: 0, center: 0, right: 0 };
  const tracks: Track[] = [];
  const space = available - GAP * 2;
  let measuring = false;
  let more = false;

  function trayWidth(mode: BarWidgetDensity) {
    const visible = Math.min(tray.visible, trayLimit(mode) ?? tray.visible);
    const count = visible + Number(tray.collapsed || visible < tray.visible);
    // One 24px slot per icon (including overflow), plus the island's gaps, padding and rim.
    return docked ? count * 25 + 5 : count * 26 + 8;
  }

  for (const zone of BAR_ZONES) {
    for (const group of groups[zone]) {
      const kind = trackKind(group);
      const item = group.items[0]?.item;
      let sizes: BarWidths;
      if (kind === "active_window" || kind === "media") sizes = titleBudget;
      else if (kind === "tray") {
        sizes = {
          full: trayWidth("full"),
          compact: trayWidth("compact"),
          minimal: trayWidth("minimal"),
        };
      } else if (item?.kind === "blank_spacer") sizes = { full: item.width };
      else if (kind === "flex_spacer") sizes = { full: 0 };
      else if (kind === "separator" || kind === "legacy-divider") sizes = { full: 1 };
      else sizes = measured.get(group.key) ?? {};
      const width = sizes.full ?? 0;
      widths[zone] += width + (group.spaced ? GAP : 0);
      tracks.push({ group, zone, kind, sizes, width });
      if (sizes.full === undefined) measuring = true;
    }
  }

  const total = () => widths.left + widths.center + widths.right;
  function reduce(kind: Kind, mode: "compact" | "minimal", centered: boolean) {
    for (const track of tracks) {
      if (track.kind !== kind) continue;
      const { zone, group, sizes } = track;
      const old = previous?.density.get(group.key);
      const restoring =
        previous?.hidden.has(group.key) ||
        old === "minimal" ||
        (mode === "compact" && old === "compact");
      const budget = space - (restoring ? RESTORE_MARGIN : 0);
      if (centered && groups.center.length) {
        const side = zone === "center" ? Math.max(widths.left, widths.right) : widths[zone];
        if (side * 2 + widths.center <= budget) continue;
      } else if (total() <= budget) continue;
      const next = sizes[mode];
      if (next !== undefined && next >= track.width) continue;
      density.set(group.key, mode);
      // Probe an unseen variant on its live control. Never mount a second plugin to measure it.
      if (next === undefined) {
        measuring = true;
        return;
      }
      widths[zone] += next - track.width;
      track.width = next;
    }
  }

  if (!measuring) {
    for (const mode of ["compact", "minimal"] as const) {
      for (const kind of compactOrder) {
        if (!measuring) reduce(kind, mode, true);
      }
    }
    if (!measuring) reduce("clock", "compact", true);
    if (!measuring) reduce("clock", "minimal", true);
    // Only collapse navigation and direct controls after borrowing the unused side space.
    if (!measuring) reduce("workspaces", "minimal", false);
    if (!measuring) reduce("system", "minimal", false);
  }

  if (!measuring) {
    for (const kind of overflowOrder) {
      for (const { group, zone, width, kind: candidate } of tracks) {
        if (
          kind !== candidate ||
          total() <= space - (previous?.hidden.has(group.key) ? RESTORE_MARGIN : 0)
        )
          continue;
        hidden.add(group.key);
        widths[zone] -= width + (group.spaced ? GAP : 0);
        if (!more && kind !== "blank_spacer" && kind !== "separator" && kind !== "legacy-divider") {
          widths.right += (docked ? 28 : 32) + GAP;
          more = true;
        }
      }
    }
  }
  const centerLimit = Math.max(widths.center, space - 2 * Math.max(widths.left, widths.right));
  const fills = groups.center.some((g) => trackKind(g) === "flex_spacer");
  return {
    density,
    hidden,
    measuring,
    left: widths.left,
    right: widths.right,
    center: fills ? Math.max(widths.center, Math.min(space / 3, centerLimit)) : centerLimit,
  };
}
