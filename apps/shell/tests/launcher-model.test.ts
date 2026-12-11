import { describe, expect, test } from "bun:test";
import {
  LAUNCHER_LIST_METRICS,
  buildLauncherActions,
  classifyLauncherItem,
  computeHighlightFallbackY,
  formatLauncherFooterCount,
  groupLauncherItems,
  launcherItemKey,
  resolveLauncherMode,
} from "../src/surfaces/launcher-model.ts";
import type { LauncherItem } from "../src/topics.ts";

function makeItem(
  overrides: Partial<LauncherItem> & Pick<LauncherItem, "item_id" | "title">,
): LauncherItem {
  return {
    provider_id: "desktop",
    actions: [],
    score: 0,
    ...overrides,
  };
}

describe("resolveLauncherMode", () => {
  test("detects default, command (>), and hotkey (?) prefixes", () => {
    expect(resolveLauncherMode("")).toEqual({
      mode: "all",
      label: null,
      icon: "search",
      placeholder: "Search apps, > commands, ? hotkeys",
    });
    expect(resolveLauncherMode("> window")).toMatchObject({
      mode: "commands",
      label: "Commands",
      icon: "terminal",
    });
    expect(resolveLauncherMode("? super")).toMatchObject({
      mode: "hotkeys",
      label: "Hotkeys",
      icon: "bolt",
    });
  });
});

describe("classifyLauncherItem", () => {
  test("deduplicates identical desktop subtitles and classifies app metadata", () => {
    const app = makeItem({
      item_id: "firefox.desktop",
      title: "Firefox",
      subtitle: "Web Browser",
      pinned: true,
    });
    expect(classifyLauncherItem(app, "")).toMatchObject({
      kind: "application",
      subtitle: "Web Browser",
      accessoryLabel: "Application",
      primaryActionLabel: "Open Application",
      fallbackGlyph: null,
    });

    const dup = makeItem({
      item_id: "alacritty.desktop",
      title: "Alacritty",
      subtitle: "alacritty",
    });
    expect(classifyLauncherItem(dup, "").subtitle).toBeUndefined();
  });

  test("splits bind hotkey chord and summary into shortcut badge and subtitle", () => {
    const hotkey = makeItem({
      provider_id: "provider-1",
      item_id: "bind:0:Super+D",
      title: "Open z-shell Launcher",
      subtitle: "Super+D · z-shell-session msg panel launcher",
    });
    expect(classifyLauncherItem(hotkey, "?")).toMatchObject({
      kind: "hotkey",
      shortcutBadge: "Super+D",
      subtitle: "z-shell-session msg panel launcher",
      primaryActionLabel: "Run Shortcut",
      fallbackGlyph: "bolt",
    });

    const minimalHotkey = makeItem({
      provider_id: "provider-1",
      item_id: "bind:overview",
      title: "Toggle overview hotkey",
    });
    expect(classifyLauncherItem(minimalHotkey, "? overview")).toMatchObject({
      kind: "hotkey",
      shortcutBadge: undefined,
      subtitle: undefined,
      accessoryLabel: "Shortcut",
    });
  });

  test("classifies window, workspace, command, and extension provider items", () => {
    expect(
      classifyLauncherItem(
        makeItem({ provider_id: "provider-1", item_id: "window:42", title: "Terminal" }),
        "> terminal",
      ),
    ).toMatchObject({
      kind: "window",
      accessoryLabel: "Window",
      primaryActionLabel: "Focus Window",
      fallbackGlyph: "layers",
    });

    expect(
      classifyLauncherItem(
        makeItem({ provider_id: "provider-1", item_id: "workspace:2", title: "Workspace 2" }),
        "> 2",
      ),
    ).toMatchObject({
      kind: "workspace",
      accessoryLabel: "Workspace",
      primaryActionLabel: "Switch Workspace",
      fallbackGlyph: "dashboard",
    });

    expect(
      classifyLauncherItem(
        makeItem({ provider_id: "provider-1", item_id: "reload-config", title: "Reload Config" }),
        "> reload",
      ),
    ).toMatchObject({
      kind: "command",
      accessoryLabel: "Command",
      primaryActionLabel: "Run Command",
      fallbackGlyph: "terminal",
    });

    expect(
      classifyLauncherItem(
        makeItem({ provider_id: "provider-2", item_id: "snippet-1", title: "Greeting" }),
        "greet",
      ),
    ).toMatchObject({
      kind: "extension",
      accessoryLabel: "Extension",
      primaryActionLabel: "Run",
      fallbackGlyph: "extension",
    });
  });
});

describe("groupLauncherItems", () => {
  test("groups empty query into Pinned and Applications while preserving pin order", () => {
    const items = [
      makeItem({ item_id: "zen.desktop", title: "Zen", pinned: true }),
      makeItem({ item_id: "alacritty.desktop", title: "Alacritty", pinned: true }),
      makeItem({ item_id: "files.desktop", title: "Files", pinned: false }),
    ];
    const sections = groupLauncherItems(items, "");
    expect(sections.map((s) => [s.id, s.title, s.items.map((i) => i.item_id)])).toEqual([
      ["pinned", "Pinned", ["zen.desktop", "alacritty.desktop"]],
      ["applications", "Applications", ["files.desktop"]],
    ]);
  });

  test("groups command mode into Commands, Windows, and Workspaces", () => {
    const items = [
      makeItem({ provider_id: "p1", item_id: "reload-config", title: "Reload Config" }),
      makeItem({ provider_id: "p1", item_id: "window:42", title: "Terminal" }),
      makeItem({ provider_id: "p1", item_id: "workspace:1", title: "Workspace 1" }),
    ];
    const sections = groupLauncherItems(items, "> ");
    expect(sections.map((s) => [s.id, s.title])).toEqual([
      ["commands", "Commands"],
      ["windows", "Windows"],
      ["workspaces", "Workspaces"],
    ]);
  });

  test("preserves exact daemon ranking order for normal search queries", () => {
    const items = [
      makeItem({ item_id: "browser.desktop", title: "Browser", score: 900, pinned: false }),
      makeItem({ item_id: "pinned.desktop", title: "Pinned Bro", score: 500, pinned: true }),
    ];
    const sections = groupLauncherItems(items, "bro");
    expect(sections).toHaveLength(1);
    expect(sections[0]!.id).toBe("results");
    expect(sections[0]!.items.map((i) => i.item_id)).toEqual(["browser.desktop", "pinned.desktop"]);
  });
});

describe("buildLauncherActions", () => {
  test("builds primary action, item actions with destructive flags, and desktop pin toggle", () => {
    const app = makeItem({
      item_id: "zen.desktop",
      title: "Zen Browser",
      pinned: false,
      actions: [
        { action_id: "new-window", title: "New Window" },
        { action_id: "new-private", title: "New Private Window" },
      ],
    });
    expect(buildLauncherActions(app, "")).toEqual([
      {
        id: "primary",
        title: "Open Application",
        icon: "openInNew",
        shortcut: "Enter",
        kind: "primary",
      },
      {
        id: "action-new-window",
        title: "New Window",
        icon: "bolt",
        destructive: false,
        kind: "item-action",
        actionId: "new-window",
      },
      {
        id: "action-new-private",
        title: "New Private Window",
        icon: "bolt",
        destructive: false,
        kind: "item-action",
        actionId: "new-private",
      },
      {
        id: "toggle-pin",
        title: "Pin to Dock",
        icon: "pin",
        kind: "toggle-pin",
      },
    ]);

    const win = makeItem({
      provider_id: "provider-1",
      item_id: "window:42",
      title: "Terminal",
      actions: [{ action_id: "close", title: "Close window" }],
    });
    expect(buildLauncherActions(win, "> terminal")).toEqual([
      {
        id: "primary",
        title: "Focus Window",
        icon: "arrowRight",
        shortcut: "Enter",
        kind: "primary",
      },
      {
        id: "action-close",
        title: "Close window",
        icon: "close",
        destructive: true,
        kind: "item-action",
        actionId: "close",
      },
    ]);
  });
});

describe("computeHighlightFallbackY and formatLauncherFooterCount", () => {
  test("computes exact pixel Y offsets across multiple sections", () => {
    const sections = groupLauncherItems(
      [
        makeItem({ item_id: "a.desktop", title: "A", pinned: true }),
        makeItem({ item_id: "b.desktop", title: "B", pinned: true }),
        makeItem({ item_id: "c.desktop", title: "C", pinned: false }),
      ],
      "",
    );
    const { paddingTop, headerHeight, rowGap, rowHeight, sectionGap } = LAUNCHER_LIST_METRICS;
    expect(computeHighlightFallbackY(sections, launcherItemKey(sections[0]!.items[0]!))).toBe(
      paddingTop + headerHeight + rowGap,
    );
    expect(computeHighlightFallbackY(sections, launcherItemKey(sections[0]!.items[1]!))).toBe(
      paddingTop + headerHeight + rowGap + rowHeight + rowGap,
    );
    expect(computeHighlightFallbackY(sections, launcherItemKey(sections[1]!.items[0]!))).toBe(
      paddingTop + headerHeight + 2 * (rowGap + rowHeight) + sectionGap + headerHeight + rowGap,
    );
    expect(computeHighlightFallbackY(sections, "missing")).toBeNull();
  });

  test("formats singular and plural counts per mode", () => {
    expect(formatLauncherFooterCount(1, "")).toBe("1 app");
    expect(formatLauncherFooterCount(5, "")).toBe("5 apps");
    expect(formatLauncherFooterCount(1, "bro")).toBe("1 result");
    expect(formatLauncherFooterCount(3, ">")).toBe("3 commands");
    expect(formatLauncherFooterCount(1, "?")).toBe("1 shortcut");
  });
});
