import { createSignal, type Accessor } from "@hewel/zgui";
import {
  applyBarLayoutEdit,
  createBarLayoutDraft,
  decodeBarLayout,
  encodeBarLayout,
  type BarLayoutDraft,
  type BarLayoutEdit,
  type BarLayoutPatch,
} from "../../bar-items.ts";
import type { ShellStore } from "../../store.ts";
import {
  DEFAULT_BAR_SETTINGS,
  buildPluginBarWidgetRows,
  type BarPluginsSettings,
  type BarSettings,
} from "../../topics.ts";

type Preferences = Pick<
  BarSettings,
  | "position"
  | "style"
  | "gaps"
  | "launcher_enabled"
  | "clock_24h"
  | "clock_seconds"
  | "workspace_numbers"
  | "workspace_style"
  | "workspace_direction"
  | "dock_enabled"
>;
export type BarPatch = Partial<Preferences> & {
  readonly layout?: BarSettings["layout"] | null;
  readonly edge_overrides?: BarSettings["edge_overrides"] | null;
  readonly plugins?: Partial<BarPluginsSettings>;
};

type State = { readonly settings: BarSettings; readonly draft: BarLayoutDraft };
type SaveResult =
  | { readonly ok: true; readonly bar?: BarSettings }
  | { readonly ok: false; readonly error: string };

const EMPTY_PLUGINS: BarPluginsSettings = { left: [], center: [], right: [], hidden: [] };
const RESET_LAYOUT: BarPatch = { layout: null };
const stamps = new WeakMap<BarSettings, string>();

function mergePatch(previous: BarPatch, next: BarPatch): BarPatch {
  return {
    ...previous,
    ...next,
    ...(next.plugins ? { plugins: { ...previous.plugins, ...next.plugins } } : {}),
  };
}

function withPatch(bar: BarSettings, patch: BarPatch): BarSettings {
  const { layout, plugins, edge_overrides, ...preferences } = patch;
  const { layout: originalLayout, ...previous } = bar;
  const nextLayout = layout === undefined ? originalLayout : layout;
  return {
    ...previous,
    ...preferences,
    ...(nextLayout != null ? { layout: nextLayout } : {}),
    ...(edge_overrides !== undefined
      ? { edge_overrides: edge_overrides ?? DEFAULT_BAR_SETTINGS.edge_overrides }
      : {}),
    ...(plugins ? { plugins: { ...EMPTY_PLUGINS, ...bar.plugins, ...plugins } } : {}),
  };
}

function stamp(bar: BarSettings): string {
  const cached = stamps.get(bar);
  if (cached !== undefined) return cached;
  const plugins = bar.plugins ?? EMPTY_PLUGINS;
  const layout = decodeBarLayout(bar.layout);
  const edges = bar.edge_overrides;
  const result = JSON.stringify([
    layout && encodeBarLayout(layout),
    [plugins.left, plugins.center, plugins.right, plugins.hidden].map((zone) =>
      zone.map((rule) =>
        typeof rule === "string"
          ? [rule, "default", null]
          : [rule.entry, rule.instance, rule.output ?? null],
      ),
    ),
    bar.position,
    bar.style ?? DEFAULT_BAR_SETTINGS.style,
    bar.gaps,
    [edges.top, edges.right, edges.bottom, edges.left],
    bar.launcher_enabled,
    bar.dock_enabled,
    bar.clock_24h,
    bar.clock_seconds,
    bar.workspace_numbers !== false,
    bar.workspace_style ?? DEFAULT_BAR_SETTINGS.workspace_style,
    bar.workspace_direction ?? DEFAULT_BAR_SETTINGS.workspace_direction,
  ]);
  stamps.set(bar, result);
  return result;
}

export interface BarEditor {
  state: Accessor<State>;
  error: Accessor<string | null>;
  saving: Accessor<boolean>;
  apply(...edits: readonly BarLayoutEdit[]): boolean;
  reset(): void;
  observe(bar: BarSettings, registrationsChanged?: boolean): void;
  canRetry(): boolean;
  patch(patch: Partial<Preferences>): void;
  retry(): void;
  discard(): void;
}

/** A single optimistic writer shared by Settings views and StatusBar; never includes private plugin data. */
export function createBarEditor(
  initial: BarSettings,
  buildDraft: (bar: BarSettings) => BarLayoutDraft,
  save: (patch: BarPatch) => Promise<SaveResult>,
): BarEditor {
  let committed: State = { settings: initial, draft: buildDraft(initial) };
  let optimistic = committed;
  let observed = initial;
  const awaitingTopic = new Set<string>();
  let pending: BarPatch | undefined;
  let sending = false;
  let rematerialize = false;
  const [state, setState] = createSignal(committed);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  function publish(snapshot: State) {
    optimistic = snapshot;
    setState(snapshot);
  }

  function adopt(bar: BarSettings) {
    awaitingTopic.clear();
    pending = undefined;
    rematerialize = false;
    committed = { settings: bar, draft: buildDraft(bar) };
    publish(committed);
  }

  function observe(bar: BarSettings, registrationsChanged = false) {
    const next = stamp(bar);
    const changed = next !== stamp(observed);
    observed = bar;
    rematerialize ||= registrationsChanged;
    if (sending) return;
    if (changed && next !== stamp(committed.settings) && !awaitingTopic.has(next)) {
      const unsaved = pending !== undefined;
      adopt(bar);
      if (unsaved) setError("Bar settings changed elsewhere. Unsaved edits were discarded.");
    } else {
      if (next === stamp(committed.settings)) awaitingTopic.clear();
      if (rematerialize && !pending) adopt(committed.settings);
    }
  }

  async function flush(retry = false) {
    if (sending || !pending || (!retry && error())) return;
    sending = true;
    setSaving(true);
    while (pending) {
      const patch: BarPatch = pending;
      pending = undefined;
      const sent = optimistic;
      const before = stamp(observed);
      const result = await save(patch);
      const latest = stamp(observed);
      if (result.ok) {
        const bar = result.bar ?? sent.settings;
        const acknowledged = stamp(bar);
        if (latest !== before && latest !== acknowledged && !awaitingTopic.has(latest)) {
          adopt(observed);
          setError(
            "Bar settings changed elsewhere. Review the current layout before editing again.",
          );
          break;
        }
        const previous = stamp(committed.settings);
        if (result.bar && acknowledged !== stamp(sent.settings)) {
          const unsaved = pending !== undefined;
          adopt(bar);
          if (unsaved) setError("Bar settings changed elsewhere. Unsaved edits were discarded.");
          break;
        }
        if (latest === acknowledged) awaitingTopic.clear();
        else awaitingTopic.add(previous);
        committed = { settings: bar, draft: sent.draft };
        publish(pending ? { ...optimistic, settings: withPatch(bar, pending) } : committed);
      } else {
        if (
          latest !== before &&
          latest !== stamp(committed.settings) &&
          !awaitingTopic.has(latest)
        ) {
          adopt(observed);
        } else {
          pending = pending ? mergePatch(patch, pending) : patch;
        }
        setError(result.error);
        break;
      }
    }
    sending = false;
    setSaving(false);
    if (rematerialize && !pending) adopt(committed.settings);
  }

  function enqueue(settings: BarSettings, draft: BarLayoutDraft, patch: BarPatch) {
    publish({ settings, draft });
    pending = pending ? mergePatch(pending, patch) : patch;
    void flush();
  }

  function apply(...edits: readonly BarLayoutEdit[]) {
    const current = optimistic;
    let draft = current.draft;
    let patch: BarLayoutPatch["bar"] | undefined;
    for (const edit of edits) {
      const result = applyBarLayoutEdit(draft, edit);
      if (!result) continue;
      draft = result.draft;
      patch = {
        layout: result.patch.bar.layout,
        ...(patch?.plugins || result.patch.bar.plugins
          ? { plugins: { ...patch?.plugins, ...result.patch.bar.plugins } }
          : {}),
      };
    }
    if (!patch) return false;
    const settings = withPatch(current.settings, patch);
    if (edits.some(({ kind }) => kind === "remove_plugin_rule")) draft = buildDraft(settings);
    enqueue(settings, draft, patch);
    return true;
  }

  function reset() {
    const settings = withPatch(optimistic.settings, RESET_LAYOUT);
    enqueue(settings, buildDraft(settings), RESET_LAYOUT);
  }

  return {
    state,
    error,
    saving,
    apply,
    reset,
    observe,
    canRetry: () => error() !== null && pending !== undefined,
    patch(patch: Partial<Preferences>) {
      const { settings, draft } = optimistic;
      enqueue(withPatch(settings, patch), draft, patch);
    },
    retry() {
      setError(null);
      void flush(true);
    },
    discard() {
      pending = undefined;
      publish(committed);
      setError(null);
    },
  };
}

const editors = new WeakMap<ShellStore, BarEditor>();
export function barEditor(store: ShellStore) {
  const existing = editors.get(store);
  if (existing) return existing;
  const editor = createBarEditor(
    store.settings.data()?.bar ?? DEFAULT_BAR_SETTINGS,
    (bar) =>
      createBarLayoutDraft(
        decodeBarLayout(bar.layout),
        buildPluginBarWidgetRows(store.pluginBarWidgets(), bar.plugins, store.monitors()),
      ),
    async (patch) => {
      const result = await store.invokeHostResult("settings.patch", { bar: patch });
      if (!result.ok) return result;
      // settings.patch returns the same public summary projected on the settings topic.
      const reply = result.result.data as { readonly bar?: BarSettings } | undefined;
      return reply?.bar ? { ok: true, bar: reply.bar } : { ok: true };
    },
  );
  editors.set(store, editor);
  return editor;
}
