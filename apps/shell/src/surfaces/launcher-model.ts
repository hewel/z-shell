import type { ShellIconName } from "../icons.tsx";
import type { LauncherItem } from "../topics.ts";

export const LAUNCHER_QUERY_LIMIT = 48;

export const LAUNCHER_LIST_METRICS = {
  paddingTop: 8,
  sectionGap: 8,
  headerHeight: 24,
  rowGap: 2,
  rowHeight: 42,
} as const;

export type LauncherQueryMode = "all" | "commands" | "hotkeys";

export interface LauncherModeInfo {
  readonly mode: LauncherQueryMode;
  readonly label: string | null;
  readonly icon: ShellIconName;
  readonly placeholder: string;
}

export type LauncherItemKind =
  | "application"
  | "command"
  | "window"
  | "workspace"
  | "hotkey"
  | "extension";

export interface LauncherItemMeta {
  readonly kind: LauncherItemKind;
  readonly subtitle: string | undefined;
  readonly accessoryLabel: string;
  readonly shortcutBadge: string | undefined;
  readonly primaryActionLabel: string;
  readonly primaryActionIcon: ShellIconName;
  readonly fallbackGlyph: ShellIconName | null;
}

export interface LauncherSection {
  readonly id: string;
  readonly title: string;
  readonly items: readonly LauncherItem[];
}

export interface LauncherMenuAction {
  readonly id: string;
  readonly title: string;
  readonly icon: ShellIconName;
  readonly shortcut?: string | undefined;
  readonly destructive?: boolean | undefined;
  readonly kind: "primary" | "item-action" | "toggle-pin";
  readonly actionId?: string | undefined;
}

const DESTRUCTIVE_ACTION_RE = /\b(?:close|delete|remove|quit|kill|forget|clear)\b/i;

export function launcherItemKey(item: Pick<LauncherItem, "provider_id" | "item_id">): string {
  return `${item.provider_id}:${item.item_id}`;
}

export function resolveLauncherMode(query: string): LauncherModeInfo {
  if (query.startsWith(">")) {
    return {
      mode: "commands",
      label: "Commands",
      icon: "terminal",
      placeholder: "Search commands, windows, workspaces",
    };
  }
  if (query.startsWith("?")) {
    return {
      mode: "hotkeys",
      label: "Hotkeys",
      icon: "bolt",
      placeholder: "Search keyboard shortcuts",
    };
  }
  return {
    mode: "all",
    label: null,
    icon: "search",
    placeholder: "Search apps, > commands, ? hotkeys",
  };
}

function cleanSubtitle(title: string, subtitle: string | undefined): string | undefined {
  const trimmed = subtitle?.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === title.trim().toLowerCase()) return undefined;
  return trimmed;
}

export function classifyLauncherItem(item: LauncherItem, query: string): LauncherItemMeta {
  if (item.provider_id === "desktop") {
    return {
      kind: "application",
      subtitle: cleanSubtitle(item.title, item.subtitle),
      accessoryLabel: "Application",
      shortcutBadge: undefined,
      primaryActionLabel: "Open Application",
      primaryActionIcon: "openInNew",
      fallbackGlyph: null,
    };
  }

  if (item.item_id.startsWith("bind:")) {
    const rawSubtitle = item.subtitle?.trim();
    const sep = rawSubtitle?.indexOf(" · ") ?? -1;
    let shortcutBadge: string | undefined;
    let subtitle = cleanSubtitle(item.title, rawSubtitle);
    if (rawSubtitle && sep > 0) {
      const chord = rawSubtitle.slice(0, sep).trim();
      const summary = rawSubtitle.slice(sep + 3).trim();
      if (chord) {
        shortcutBadge = chord;
        subtitle = cleanSubtitle(item.title, summary);
      }
    }
    return {
      kind: "hotkey",
      subtitle,
      accessoryLabel: "Shortcut",
      shortcutBadge,
      primaryActionLabel: "Run Shortcut",
      primaryActionIcon: "bolt",
      fallbackGlyph: "bolt",
    };
  }

  if (item.item_id.startsWith("window:")) {
    return {
      kind: "window",
      subtitle: cleanSubtitle(item.title, item.subtitle),
      accessoryLabel: "Window",
      shortcutBadge: undefined,
      primaryActionLabel: "Focus Window",
      primaryActionIcon: "arrowRight",
      fallbackGlyph: "layers",
    };
  }

  if (item.item_id.startsWith("workspace:")) {
    return {
      kind: "workspace",
      subtitle: cleanSubtitle(item.title, item.subtitle),
      accessoryLabel: "Workspace",
      shortcutBadge: undefined,
      primaryActionLabel: "Switch Workspace",
      primaryActionIcon: "arrowRight",
      fallbackGlyph: "dashboard",
    };
  }

  if (query.startsWith(">")) {
    return {
      kind: "command",
      subtitle: cleanSubtitle(item.title, item.subtitle),
      accessoryLabel: "Command",
      shortcutBadge: undefined,
      primaryActionLabel: "Run Command",
      primaryActionIcon: "terminal",
      fallbackGlyph: "terminal",
    };
  }

  return {
    kind: "extension",
    subtitle: cleanSubtitle(item.title, item.subtitle),
    accessoryLabel: "Extension",
    shortcutBadge: undefined,
    primaryActionLabel: "Run",
    primaryActionIcon: "arrowRight",
    fallbackGlyph: "extension",
  };
}

function pushSection(
  sections: LauncherSection[],
  id: string,
  title: string,
  items: readonly LauncherItem[],
): void {
  if (items.length > 0) {
    sections.push({ id, title, items });
  }
}

export function groupLauncherItems(
  items: readonly LauncherItem[],
  query: string,
): readonly LauncherSection[] {
  if (items.length === 0) return [];
  const trimmed = query.trim();

  if (trimmed === "") {
    const pinned: LauncherItem[] = [];
    const apps: LauncherItem[] = [];
    const commands: LauncherItem[] = [];
    for (const item of items) {
      if (item.provider_id === "desktop") {
        if (item.pinned) pinned.push(item);
        else apps.push(item);
      } else {
        commands.push(item);
      }
    }
    const sections: LauncherSection[] = [];
    pushSection(sections, "pinned", "Pinned", pinned);
    pushSection(sections, "applications", "Applications", apps);
    pushSection(sections, "commands", "Commands", commands);
    return sections;
  }

  if (query.startsWith("?")) {
    const hotkeys: LauncherItem[] = [];
    const other: LauncherItem[] = [];
    for (const item of items) {
      if (classifyLauncherItem(item, query).kind === "hotkey") hotkeys.push(item);
      else other.push(item);
    }
    const sections: LauncherSection[] = [];
    pushSection(sections, "hotkeys", "Hotkeys", hotkeys);
    pushSection(sections, "results", "Results", other);
    return sections;
  }

  if (query.startsWith(">")) {
    const commands: LauncherItem[] = [];
    const windows: LauncherItem[] = [];
    const workspaces: LauncherItem[] = [];
    const apps: LauncherItem[] = [];
    for (const item of items) {
      const kind = classifyLauncherItem(item, query).kind;
      if (kind === "window") windows.push(item);
      else if (kind === "workspace") workspaces.push(item);
      else if (kind === "application") apps.push(item);
      else commands.push(item);
    }
    const sections: LauncherSection[] = [];
    pushSection(sections, "commands", "Commands", commands);
    pushSection(sections, "windows", "Windows", windows);
    pushSection(sections, "workspaces", "Workspaces", workspaces);
    pushSection(sections, "applications", "Applications", apps);
    return sections;
  }

  // Keep exact relevance order from the daemon when fuzzy-searching across results.
  return [{ id: "results", title: "Results", items }];
}

export function buildLauncherActions(
  item: LauncherItem,
  query: string,
): readonly LauncherMenuAction[] {
  const meta = classifyLauncherItem(item, query);
  const actions: LauncherMenuAction[] = [
    {
      id: "primary",
      title: meta.primaryActionLabel,
      icon: meta.primaryActionIcon,
      shortcut: "Enter",
      kind: "primary",
    },
  ];

  for (const action of item.actions ?? []) {
    const destructive = action.action_id === "close" || DESTRUCTIVE_ACTION_RE.test(action.title);
    actions.push({
      id: `action-${action.action_id}`,
      title: action.title,
      icon: destructive ? (action.action_id === "close" ? "close" : "trash") : "bolt",
      destructive,
      kind: "item-action",
      actionId: action.action_id,
    });
  }

  if (item.provider_id === "desktop" && typeof item.pinned === "boolean") {
    actions.push({
      id: "toggle-pin",
      title: item.pinned ? "Unpin from Dock" : "Pin to Dock",
      icon: "pin",
      kind: "toggle-pin",
    });
  }

  return actions;
}

export function computeHighlightFallbackY(
  sections: readonly LauncherSection[],
  activeKey: string,
): number | null {
  let y = LAUNCHER_LIST_METRICS.paddingTop;
  for (let s = 0; s < sections.length; s++) {
    if (s > 0) y += LAUNCHER_LIST_METRICS.sectionGap;
    y += LAUNCHER_LIST_METRICS.headerHeight;
    const section = sections[s]!;
    for (let r = 0; r < section.items.length; r++) {
      y += LAUNCHER_LIST_METRICS.rowGap;
      if (launcherItemKey(section.items[r]!) === activeKey) {
        return y;
      }
      y += LAUNCHER_LIST_METRICS.rowHeight;
    }
  }
  return null;
}

export function formatLauncherFooterCount(count: number, query: string): string {
  if (query.startsWith(">")) {
    return `${count} ${count === 1 ? "command" : "commands"}`;
  }
  if (query.startsWith("?")) {
    return `${count} ${count === 1 ? "shortcut" : "shortcuts"}`;
  }
  if (query.trim() === "") {
    return `${count} ${count === 1 ? "app" : "apps"}`;
  }
  return `${count} ${count === 1 ? "result" : "results"}`;
}
