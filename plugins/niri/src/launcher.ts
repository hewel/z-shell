import type { KdlNodeAst, LauncherProviderHandlers } from "@z-shell/plugin-api";
import type { LauncherProviderReplyItem } from "@z-shell/sdk";
import * as Effect from "effect/Effect";
import { arg, block } from "./config.ts";
import type { NiriModel } from "./model.ts";
import type { NiriRequest } from "./socket.ts";

type Action = Extract<NiriRequest, { Action: object }>["Action"];
interface Binding {
  readonly chord: string;
  readonly title: string;
  readonly summary: string;
  readonly command?: string;
  readonly action?: Action;
}
export interface BindConflict {
  readonly chord: string;
  readonly reason: "chord" | "command";
  readonly existingChord: string;
  readonly title: string;
}
const presets = [
  { chord: "Super+D", title: "Open z-shell Launcher", panel: "launcher" },
  { chord: "Super+V", title: "Open z-shell Clipboard", panel: "clipboard" },
  { chord: "Super+W", title: "Toggle z-shell Overview", panel: "overview" },
] as const;
export const presetChords: ReadonlySet<string> = new Set(presets.map((preset) => preset.chord));
const safeHotkeys: Readonly<Record<string, string>> = {
  "focus-column-left": "FocusColumnLeft",
  "focus-column-right": "FocusColumnRight",
  "focus-window-up": "FocusWindowUp",
  "focus-window-down": "FocusWindowDown",
  "focus-workspace-up": "FocusWorkspaceUp",
  "focus-workspace-down": "FocusWorkspaceDown",
  "focus-workspace-previous": "FocusWorkspacePrevious",
  "toggle-overview": "ToggleOverview",
  "show-hotkey-overlay": "ShowHotkeyOverlay",
  "load-config-file": "LoadConfigFile",
};
const actions: readonly (LauncherProviderReplyItem & { action: Action })[] = [
  { item_id: "toggle-overview", title: "Toggle Overview", action: { ToggleOverview: {} } },
  { item_id: "reload-config", title: "Reload Config", action: { LoadConfigFile: {} } },
  {
    item_id: "switch-layout",
    title: "Switch Keyboard Layout",
    action: { SwitchLayout: { layout: "Next" } },
  },
];

function* actionItems(model: NiriModel): Iterable<LauncherProviderReplyItem & { action: Action }> {
  yield* actions;
  const win = model.focusedWindow();
  if (!win) return;
  yield {
    item_id: "close-focused",
    title: "Close window",
    action: { CloseWindow: { id: win.id } },
  };
  if (!win.floating) {
    yield {
      item_id: "move-column-left",
      title: "Move column left",
      action: { MoveColumnLeft: {} },
    };
    yield {
      item_id: "move-column-right",
      title: "Move column right",
      action: { MoveColumnRight: {} },
    };
  }
  const origin = model.windowWorkspace(win);
  if (!origin) return;
  for (const workspace of model.workspaces) {
    if (workspace.id === origin.id || workspace.output !== origin.output) continue;
    const move = { reference: { Id: workspace.id }, focus: false };
    if (!win.floating)
      yield {
        item_id: `move-column:${workspace.id}`,
        title: `Move column to workspace ${workspace.index}`,
        action: { MoveColumnToWorkspace: move },
      };
    yield {
      item_id: `move-window:${workspace.id}`,
      title: `Move window to workspace ${workspace.index}`,
      action: { MoveWindowToWorkspace: { ...move, window_id: win.id } },
    };
  }
}

function chordKey(chord: string, mod: string): string {
  const keys = chord
    .toLowerCase()
    .split("+")
    .map((part) => part.trim());
  const trigger = keys.pop();
  return [
    ...keys.map((key) => ({ ctrl: "control", win: "super", mod })[key] ?? key).sort(),
    trigger,
  ].join("+");
}
function commandKey(args: readonly string[]): string | undefined {
  const exe = args[0]?.split("/").at(-1);
  if ((exe !== "z-shell" && exe !== "z-shell-session") || args[1] !== "msg") return undefined;
  return args.slice(2).join(" ");
}
export function readBindings(nodes: readonly KdlNodeAst[], enabled: boolean) {
  const modConfig = nodes
    .filter((node) => node.name === "input")
    .flatMap((node) => node.children ?? [])
    .filter((node) => node.name === "mod-key" || node.name === "mod-key-nested");
  // A Mod chord can refer to either configured key, depending on how Niri was launched.
  const modifiers = new Set(["super", "alt"]);
  for (const node of modConfig) {
    const configured = arg(node);
    if (typeof configured === "string") modifiers.add(configured.toLowerCase());
  }
  // Upstream Niri merges binds across includes last-wins per key chord.
  const userByChord = new Map<string, Binding>();
  for (const binds of nodes) {
    if (binds.name !== "binds") continue;
    for (const binding of binds.children ?? []) {
      const action = binding.children?.[0];
      if (!action) continue;
      const args = action.entries.flatMap((entry) =>
        entry.name === null && typeof entry.value === "string" ? [entry.value] : [],
      );
      const title = binding.entries.find((entry) => entry.name === "hotkey-overlay-title")?.value;
      const summary = [action.name, ...args].join(" ");
      const command = action.name === "spawn" ? commandKey(args) : undefined;
      let safe: Action | undefined;
      if (Object.hasOwn(safeHotkeys, action.name) && !action.entries.length)
        safe = { [safeHotkeys[action.name]!]: {} };
      if (
        action.name === "switch-layout" &&
        args.length === 1 &&
        (args[0] === "next" || args[0] === "prev")
      ) {
        safe = { SwitchLayout: { layout: args[0] === "next" ? "Next" : "Prev" } };
      }
      const key = chordKey(binding.name, "mod");
      userByChord.delete(key);
      userByChord.set(key, {
        chord: binding.name,
        title: typeof title === "string" ? title : summary,
        summary,
        ...(command === undefined ? {} : { command }),
        ...(safe ? { action: safe } : {}),
      });
    }
  }
  const user = [...userByChord.values()];
  const conflicts: BindConflict[] = [],
    managed: Binding[] = [],
    lines: string[] = [];
  if (enabled)
    for (const preset of presets) {
      const command = `panel ${preset.panel}`;
      const chordMatch = user.find((bind) =>
        [...modifiers].some((mod) => chordKey(bind.chord, mod) === chordKey(preset.chord, mod)),
      );
      const commandMatch = chordMatch ?? user.find((bind) => bind.command === command);
      if (commandMatch) {
        conflicts.push({
          chord: preset.chord,
          existingChord: commandMatch.chord,
          reason: chordMatch ? "chord" : "command",
          title: preset.title,
        });
        continue;
      }
      const spawn = `spawn "z-shell-session" "msg" "panel" "${preset.panel}"`;
      lines.push(
        `${preset.chord} hotkey-overlay-title=${JSON.stringify(preset.title)} { ${spawn}; }`,
      );
      managed.push({
        chord: preset.chord,
        title: preset.title,
        summary: `z-shell-session msg ${command}`,
      });
    }
  return {
    bindings: [...user, ...managed],
    conflicts,
    content: lines.length ? block("binds", lines) + "\n" : null,
  };
}

export function launcherHandlers<E, R = never>(
  getModel: () => NiriModel | undefined,
  getBindings: () => readonly Binding[],
  send: (action: Action) => Effect.Effect<void, E, R>,
): LauncherProviderHandlers<E, R> {
  // IDs include the chord, not just its list offset: a user edit cannot turn a
  // selected result into a different chord before the launcher asks to activate it.
  const bindingItems = () =>
    getBindings().map((binding, index) => ({ binding, id: `bind:${index}:${binding.chord}` }));
  return {
    onQuery({ query, limit }) {
      return Effect.sync(() => {
        const prefix = query[0];
        if (prefix !== "?" && prefix !== ">") return [];
        const terms = query.slice(1).trim().toLowerCase().split(/\s+/).filter(Boolean);
        const items: LauncherProviderReplyItem[] = [];
        const matches = (title: string, subtitle: string) =>
          items.length < limit &&
          terms.every((term) => `${title} ${subtitle}`.toLowerCase().includes(term));
        if (prefix === "?") {
          for (const { binding, id } of bindingItems()) {
            const subtitle = `${binding.chord} · ${binding.summary}`;
            if (matches(binding.title, subtitle))
              items.push({ item_id: id, title: binding.title, subtitle });
          }
          return items;
        }
        const model = getModel();
        if (!model) return items;
        for (const { item_id, title } of actionItems(model))
          if (matches(title, "Niri action"))
            items.push({ item_id, title, subtitle: "Niri action" });
        for (const win of model.windows.values()) {
          const title = win.title || win.appId || "Window";
          const subtitle = win.appId || "Niri window";
          if (matches(title, subtitle))
            items.push({
              item_id: `window:${win.id}`,
              title,
              subtitle,
              actions: [{ action_id: "close", title: "Close window" }],
            });
        }
        for (const workspace of model.workspaces) {
          const title = workspace.name || `Workspace ${workspace.index}`;
          const subtitle = workspace.output || "Niri workspace";
          if (matches(title, subtitle))
            items.push({ item_id: `workspace:${workspace.id}`, title, subtitle });
        }
        return items;
      });
    },
    onActivate({ itemId, actionId }) {
      return Effect.gen(function* () {
        let action: Action | undefined;
        if (itemId.startsWith("bind:")) {
          const item = bindingItems().find((item) => item.id === itemId);
          if (!item || actionId !== null) return false;
          action = item.binding.action;
          if (!action) return true; // Read-only shortcut; never execute user spawn/spawn-sh.
        } else {
          const model = getModel();
          if (!model) return false;
          const [kind, rawId] = itemId.split(":");
          const id = Number(rawId);
          if (kind === "window" && model.windows.has(id)) {
            if (actionId === "close") action = { CloseWindow: { id } };
            else if (actionId === null) action = { FocusWindow: { id } };
          } else if (actionId === null) {
            if (kind === "workspace" && model.workspaces.some((ws) => ws.id === id))
              action = { FocusWorkspace: { reference: { Id: id } } };
            else
              for (const item of actionItems(model)) {
                if (item.item_id === itemId) {
                  action = item.action;
                  break;
                }
              }
          }
        }
        if (!action) return false;
        yield* send(action);
        return true;
      });
    },
  };
}
