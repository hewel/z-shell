import {
  Button,
  For,
  Image,
  LayoutGroup,
  MotionConfig,
  Show,
  TextField,
  Transition,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  flush,
  focus,
  onCleanup,
  scrollIntoView,
  type Accessor,
  type NativeKeyEvent,
  type NativeNode,
} from "@hewel/zgui";
import { createVirtualFocus } from "@hewel/zgui/primitives";
import { M3Button, M3Motion } from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../icons.tsx";
import { M3_DURATIONS, createPresence, useMotionScheme } from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  resolveClipboardSelection,
  type ClipboardCopyTransform,
  type ClipboardEntryDetail,
  type ClipboardEntrySummary,
  type ClipboardListResult,
  type ClipboardTag,
} from "../topics.ts";
import { ClipboardActionPanel, TypeFilterDropdown } from "./clipboard/ActionPanel.tsx";
import {
  CLIPBOARD_FILTER_OPTIONS,
  buildClipboardActions,
  contentTypeIcon,
  filterClipboardEntriesClient,
  formatFooterCount,
  groupClipboardSections,
  hasCompleteDetailText,
  resolveContentType,
  resolveSecondaryActionId,
  rowDisplayTitle,
  tagSwatchColor,
  type ClipboardActionId,
  type ClipboardFilterKey,
  type ClipboardMenuAction,
  type ClipboardUiMode,
} from "./clipboard/model.ts";
import { ClipboardPreviewPane } from "./clipboard/PreviewPane.tsx";
import { EditTextSubView, QrCodeSubView, RenameTitleSubView } from "./clipboard/SubViews.tsx";
import styles from "./ClipboardPanel.module.css";

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 70;
const DETAIL_CACHE_LIMIT = 40;

function isClipboardListResult(value: unknown): value is ClipboardListResult {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.total === "number" &&
    typeof candidate.offset === "number" &&
    typeof candidate.limit === "number" &&
    Array.isArray(candidate.entries)
  );
}

function isClipboardDetailResult(value: unknown): value is ClipboardEntryDetail {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.summary === "object" && candidate.summary !== null;
}

interface LatchedSubviewTarget {
  readonly id: number;
  readonly initialText: string;
  readonly initialTitle: string;
}

function ClipboardListRow(props: {
  readonly entry: Accessor<ClipboardEntrySummary>;
  readonly selected: boolean;
  readonly ordinal: number | null;
  readonly registerNode: (node: NativeNode) => () => void;
  readonly onActivate: () => void;
  readonly onContextAction: () => void;
}) {
  const { mediaClient } = useShellStore();
  const thumbRef = createMemo(() => {
    const current = props.entry();
    if (current.kind !== "image") return undefined;
    return current.thumb_media ?? current.media;
  });
  const { src } = useDaemonMedia(mediaClient, thumbRef, {
    fetchCommand: "clipboard.fetch-blob",
  });

  const ct = () => resolveContentType(props.entry());
  const title = () => rowDisplayTitle(props.entry());
  const iconColor = () =>
    props.selected ? "var(--color-on-primary-container)" : "var(--color-on-surface-variant)";
  let unregister: (() => void) | undefined;
  onCleanup(() => unregister?.());

  return (
    <box
      testId={`clip-entry-${props.entry().id}`}
      class={styles.rowFrame}
      ref={(node) => {
        unregister = props.registerNode(node);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onContextAction();
      }}
    >
      <Show when={props.selected}>
        <box
          testId="clipboard-highlight"
          ariaHidden
          layout="position"
          layoutId="selection"
          class={styles.highlight}
        />
      </Show>
      <Button
        testId={`clip-copy-${props.entry().id}`}
        ariaLabel={title()}
        tabIndex={-1}
        selected={props.selected}
        data-selected={props.selected ? "true" : "false"}
        onClick={props.onActivate}
        class={cx("zs-clipboard-row", styles.rowButton)}
      >
        <row data-press-visual="compact" class={styles.rowInner}>
          <Show
            when={props.entry().kind === "image" && src()}
            fallback={
              <Show
                when={ct() === "color" && props.entry().color_hex}
                fallback={
                  <box class={styles.rowIconWell}>
                    <ShellIcon name={contentTypeIcon(ct())} size={15} color={iconColor()} />
                  </box>
                }
              >
                {(hex) => (
                  <box class={styles.rowIconWell}>
                    <box class={styles.rowColorDot} style={{ backgroundColor: hex() }} />
                  </box>
                )}
              </Show>
            }
          >
            <Image testId={`clip-image-${props.entry().id}`} src={src()} class={styles.rowThumb} />
          </Show>
          <text class={styles.rowTitle}>{title()}</text>
          <row class={styles.rowTrailing}>
            <Show when={props.entry().tag}>
              {(tag) => (
                <box class={styles.rowTagDot} style={{ backgroundColor: tagSwatchColor(tag()) }} />
              )}
            </Show>
            <Show when={props.ordinal !== null}>
              <text
                data-tabular="true"
                class={cx(styles.rowOrdinal, props.selected && styles.rowOrdinalSelected)}
              >
                {props.ordinal}
              </text>
            </Show>
          </row>
        </row>
      </Button>
    </box>
  );
}

export function ClipboardPanel() {
  const { clipboard, invokePublic, invokeHostResult, lastError, closePanels, openSettingsWindow } =
    useShellStore();

  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<ClipboardFilterKey>("all");
  const [mode, setMode] = createSignal<ClipboardUiMode>("browse");
  const [searchFocused, setSearchFocused] = createSignal(false);
  const [dropdownIndex, setDropdownIndex] = createSignal(0);
  const [actionIndex, setActionIndex] = createSignal(0);
  const [statusNotice, setStatusNotice] = createSignal<{
    readonly kind: "error" | "info";
    readonly text: string;
  } | null>(null);
  const [subviewError, setSubviewError] = createSignal<string | null>(null);
  const [subviewTarget, setSubviewTarget] = createSignal<LatchedSubviewTarget | null>(null);
  const [deleteInFlight, setDeleteInFlight] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());

  // Server-backed paginated list state (falls back cleanly to topic snapshot entries in preview mocks).
  const [serverList, setServerList] = createSignal<{
    readonly entries: readonly ClipboardEntrySummary[];
    readonly total: number;
  } | null>(null);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [refreshingList, setRefreshingList] = createSignal(false);

  // On-demand detail cache keyed by `${id}:${revision}`.
  const detailCache = new Map<string, ClipboardEntryDetail>();
  const [activeDetail, setActiveDetail] = createSignal<ClipboardEntryDetail | null>(null);

  let rootNode: NativeNode | undefined;
  let searchNode: NativeNode | undefined;
  let listFetchSeq = 0;
  let detailFetchSeq = 0;

  const searchDelay = createDelay();
  const statusDelay = createDelay();
  onCleanup(() => {
    searchDelay.cancel();
    statusDelay.cancel();
  });

  const locked = () => clipboard.data()?.locked === "locked";
  const incognito = () => clipboard.data()?.incognito === true;
  const filtered = () => query().trim().length > 0 || filter() !== "all";
  const listStatus = () => {
    if (clipboard.status() === "error") return "Clipboard history is unavailable";
    if (clipboard.status() === "loading") return "Loading clipboard history…";
    if (refreshingList()) {
      return filtered() ? "Searching clipboard history…" : "Loading clipboard history…";
    }
  };
  const supportsV2 = () => clipboard.data()?.revision !== undefined;
  const revision = () => clipboard.data()?.revision ?? 0;
  const snapshotEntries = () => (locked() ? [] : (clipboard.data()?.entries ?? []));
  const totalEntryCount = () =>
    locked()
      ? 0
      : (serverList()?.total ?? clipboard.data()?.entry_count ?? snapshotEntries().length);
  const pinnedCount = () => {
    if (locked()) return 0;
    const snap = clipboard.data();
    if (snap?.pinned_count !== undefined) return snap.pinned_count;
    return snapshotEntries().filter((e) => e.pinned).length;
  };

  function showNotice(kind: "error" | "info", text: string): void {
    statusDelay.cancel();
    setStatusNotice({ kind, text });
    statusDelay.schedule(3200, () => setStatusNotice(null));
  }

  function buildListPayload(
    offset: number,
    limit: number,
    searchQuery: string,
    activeFilter: ClipboardFilterKey,
  ): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      offset,
      limit,
      query: searchQuery.trim(),
    };
    if (supportsV2()) {
      if (activeFilter === "pinned") payload.pinned_only = true;
      else if (activeFilter === "tagged") payload.tagged_only = true;
      else if (activeFilter !== "all") payload.content_type = activeFilter;
    }
    return payload;
  }

  async function fetchServerList(
    offset: number,
    prevEntries: readonly ClipboardEntrySummary[] | null,
    searchQuery: string,
    activeFilter: ClipboardFilterKey,
  ): Promise<number | null> {
    const seq = ++listFetchSeq;
    const append = prevEntries !== null;
    if (append) setLoadingMore(true);
    try {
      const res = await invokePublic(
        "clipboard.list",
        buildListPayload(offset, PAGE_SIZE, searchQuery, activeFilter),
      );
      if (seq !== listFetchSeq || locked()) return null;
      if (!res || !isClipboardListResult(res.data)) {
        // Preview mocks without clipboard.list fall back transparently to client filtering.
        if (!append) setServerList(null);
        return null;
      }
      if (prevEntries !== null) {
        const seen = new Set(prevEntries.map((e) => e.id));
        const added = res.data.entries.filter((e) => !seen.has(e.id));
        const merged = [...prevEntries, ...added];
        setServerList({ entries: merged, total: res.data.total });
        return added[0]?.id ?? null;
      }
      setServerList({ entries: res.data.entries, total: res.data.total });
      return null;
    } finally {
      if (seq === listFetchSeq) {
        setLoadingMore(false);
        setRefreshingList(false);
      }
    }
  }

  // Re-query daemon list when entries exceed the 50-entry snapshot OR on v2 search queries
  // so full-text search matches beyond the 120-character summary preview consistently.
  createEffect(
    () =>
      [
        locked(),
        supportsV2(),
        query(),
        filter(),
        revision(),
        snapshotEntries().length,
        clipboard.data()?.entry_count ?? 0,
      ] as const,
    ([isLocked, hasV2, q, f, _rev, loadedCount, totalCount]) => {
      setNowMs(Date.now());
      searchDelay.cancel();
      listFetchSeq += 1;
      setLoadingMore(false);
      const trimmedQuery = q.trim();
      const needsRemote =
        !isLocked && (totalCount > loadedCount || (hasV2 && trimmedQuery.length > 0));
      setRefreshingList(needsRemote);
      if (!needsRemote) {
        setServerList(null);
        return;
      }
      if (trimmedQuery.length > 0) {
        searchDelay.schedule(SEARCH_DEBOUNCE_MS, () => {
          void fetchServerList(0, null, q, f);
        });
      } else {
        void fetchServerList(0, null, q, f);
      }
    },
  );

  const visibleEntries = createMemo(() => {
    if (locked()) return [] as readonly ClipboardEntrySummary[];
    const remote = serverList();
    if (remote !== null) return remote.entries;
    return filterClipboardEntriesClient(snapshotEntries(), filter(), null, query());
  });

  const sections = createMemo(() => groupClipboardSections(visibleEntries(), nowMs()));
  const orderedEntries = createMemo(() => sections().flatMap((section) => section.items));
  // Selection moves within the current results, not while query or filter changes replace them.
  const listRevision = createMemo<number>((previous = 0) => {
    orderedEntries();
    query();
    filter();
    return previous + 1;
  });
  const [selectionLayoutFor, setSelectionLayoutFor] = createSignal(0);
  const hasMore = createMemo(() => {
    const remote = serverList();
    if (remote !== null) return remote.entries.length < remote.total;
    return (
      filter() === "all" &&
      query().trim().length === 0 &&
      (clipboard.data()?.entry_count ?? 0) > snapshotEntries().length
    );
  });

  const ordinalById = createMemo(() => {
    const map = new Map<number, number>();
    const list = orderedEntries();
    for (let i = 0; i < Math.min(9, list.length); i++) {
      map.set(list[i]!.id, i + 1);
    }
    return map;
  });

  const virtualFocus = createVirtualFocus({
    items: orderedEntries,
    getId: (entry) => String(entry.id),
    columns: 1,
    wrap: true,
    textValue: query,
    onActivate: (entry) => {
      void copyEntry(entry.id);
    },
    onReveal: () => {
      setSelectionLayoutFor(listRevision());
      const node = virtualFocus.activeNode();
      if (node) scrollIntoView(node, { block: "nearest" });
    },
  });

  let lastSelectedId: number | null = null;
  let lastSelectedIndex = 0;

  const activeEntry = createMemo(() => {
    const activeId = virtualFocus.activeId();
    if (activeId === null) return null;
    return orderedEntries().find((entry) => String(entry.id) === activeId) ?? null;
  });

  createEffect(
    () => [orderedEntries(), virtualFocus.activeId()] as const,
    ([list, currentId]) => {
      const activeIdx =
        currentId === null ? -1 : list.findIndex((entry) => String(entry.id) === currentId);
      if (activeIdx >= 0) {
        lastSelectedId = list[activeIdx]!.id;
        lastSelectedIndex = activeIdx;
        return;
      }
      const next = resolveClipboardSelection(list, lastSelectedId, lastSelectedIndex);
      if (next.entry) {
        const nextId = String(next.entry.id);
        lastSelectedId = next.entry.id;
        lastSelectedIndex = next.index;
        if (currentId !== nextId) {
          virtualFocus.setActive(nextId);
        }
      } else {
        lastSelectedId = null;
        lastSelectedIndex = 0;
        // Guard against re-writing `{ kind: "none" }` when activeId is already null, which would
        // invalidate `virtualFocus.activeId()` and re-trigger this effect in an infinite loop.
        if (currentId !== null) {
          virtualFocus.setActive(null);
        }
      }
    },
  );

  // Fetch on-demand detail for the active entry when the daemon advertises v2 clipboard snapshots.
  createEffect(
    () => [locked(), supportsV2(), activeEntry()?.id ?? null, revision()] as const,
    ([isLocked, hasV2, entryId, rev]) => {
      const seq = ++detailFetchSeq;
      if (isLocked || !hasV2 || entryId === null) {
        setActiveDetail(null);
        return;
      }
      const cacheKey = `${entryId}:${rev}`;
      const cached = detailCache.get(cacheKey);
      if (cached) {
        setActiveDetail(cached);
        return;
      }
      setActiveDetail(null);
      void (async () => {
        const res = await invokePublic("clipboard.get", { id: entryId });
        if (
          seq !== detailFetchSeq ||
          locked() ||
          activeEntry()?.id !== entryId ||
          revision() !== rev
        ) {
          return;
        }
        if (res && isClipboardDetailResult(res.data)) {
          if (detailCache.size >= DETAIL_CACHE_LIMIT) {
            const oldest = detailCache.keys().next().value;
            if (oldest !== undefined) detailCache.delete(oldest);
          }
          detailCache.set(cacheKey, res.data);
          setActiveDetail(res.data);
        } else {
          setActiveDetail(null);
        }
      })();
    },
  );

  const subviewTargetMissing = createMemo(() => {
    const target = subviewTarget();
    if (!target) return false;
    if (locked()) return true;
    if (snapshotEntries().some((e) => e.id === target.id)) return false;
    const remote = serverList();
    if (remote && remote.entries.some((e) => e.id === target.id)) return false;
    return !hasMore();
  });

  createEffect(locked, (isLocked) => {
    if (!isLocked) return;
    setSubviewError(null);
    setSubviewTarget(null);
    setMode("browse");
  });

  const activeFilterOption = createMemo(
    () =>
      CLIPBOARD_FILTER_OPTIONS.find((opt) => opt.key === filter()) ?? CLIPBOARD_FILTER_OPTIONS[0]!,
  );

  const menuActions = createMemo(() =>
    buildClipboardActions(activeEntry(), activeDetail(), incognito(), supportsV2()),
  );

  createEffect(
    () => menuActions().length,
    (len) => {
      setActionIndex((idx) => (len === 0 ? 0 : Math.min(idx, len - 1)));
    },
  );

  const scheme = useMotionScheme();
  const contentMode = () => {
    const current = mode();
    return current === "dropdown" || current === "actions" ? "browse" : current;
  };

  const dropdownPresence = createPresence(() => mode() === "dropdown", {
    scheme,
    enterRole: "fastSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
  });
  const actionsPresence = createPresence(() => mode() === "actions", {
    scheme,
    enterRole: "fastSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
  });

  function returnToBrowse(refocusSearch = true): void {
    setSubviewError(null);
    setSubviewTarget(null);
    setMode("browse");
    if (refocusSearch && searchNode) focus(searchNode);
  }

  function isAtLastLoadedRow(): boolean {
    const list = orderedEntries();
    if (list.length === 0) return false;
    const current = activeEntry();
    return current !== null && list[list.length - 1]?.id === current.id;
  }

  async function loadMoreAndSelectNext(selectNew: boolean): Promise<void> {
    if (!hasMore() || loadingMore()) return;
    const current = visibleEntries();
    const firstNewId = await fetchServerList(current.length, current, query(), filter());
    if (selectNew && firstNewId !== null) {
      flush(() => virtualFocus.setActive(String(firstNewId)));
      const node = virtualFocus.activeNode();
      if (node) scrollIntoView(node, { block: "nearest" });
    }
  }

  function stepSelection(delta: number, options?: { readonly wrap?: boolean }): void {
    const list = orderedEntries();
    if (list.length === 0) return;
    const current = activeEntry();
    const curIdx = current ? list.findIndex((e) => e.id === current.id) : -1;
    const wrap = options?.wrap ?? true;
    const nextIdx =
      curIdx < 0
        ? 0
        : wrap
          ? (((curIdx + delta) % list.length) + list.length) % list.length
          : Math.max(0, Math.min(list.length - 1, curIdx + delta));
    const target = list[nextIdx]!;
    selectEntry(target.id);
    const node = virtualFocus.activeNode();
    if (node) scrollIntoView(node, { block: "nearest" });
  }

  function selectEntry(id: number): void {
    flush(() => {
      setSelectionLayoutFor(listRevision());
      virtualFocus.setActive(String(id));
    });
  }

  async function copyEntry(id: number, transform?: ClipboardCopyTransform): Promise<void> {
    const payload = transform ? { id, transform } : { id };
    const res = await invokePublic("clipboard.copy", payload);
    if (res !== undefined) {
      closePanels();
    } else {
      showNotice("error", lastError() ?? "Failed to copy entry to Wayland clipboard");
    }
  }

  async function openEntryExternal(id: number, reveal = false): Promise<void> {
    const res = await invokeHostResult("clipboard.open", { id, reveal });
    if (res.ok) {
      closePanels();
    } else {
      showNotice("error", res.error);
    }
  }

  async function executeAction(
    actionId: ClipboardActionId,
    transform?: ClipboardCopyTransform,
  ): Promise<void> {
    const entry = activeEntry();
    switch (actionId) {
      case "copy":
        if (entry) await copyEntry(entry.id);
        return;
      case "copy-paths":
      case "copy-hex":
      case "copy-rgb":
      case "copy-hsl":
      case "copy-oklch":
        if (supportsV2() && entry) await copyEntry(entry.id, transform);
        return;
      case "open":
        if (supportsV2() && entry) await openEntryExternal(entry.id, false);
        return;
      case "reveal":
        if (supportsV2() && entry) await openEntryExternal(entry.id, true);
        return;
      case "edit":
      case "qr": {
        if (!supportsV2() || !entry || entry.kind !== "text") return;
        const detail = activeDetail();
        if (!hasCompleteDetailText(entry, detail)) {
          const truncated =
            detail !== null && detail.summary.id === entry.id && detail.text_truncated;
          showNotice(
            "info",
            truncated
              ? actionId === "edit"
                ? "Entry exceeds 64 KiB inline edit limit"
                : "Entry exceeds inline QR code limit"
              : "Loading full entry content…",
          );
          return;
        }
        setSubviewError(null);
        setSubviewTarget({
          id: entry.id,
          initialText: detail!.text!,
          initialTitle: entry.title ?? "",
        });
        setMode(actionId);
        return;
      }
      case "rename":
        if (supportsV2() && entry) {
          setSubviewError(null);
          setSubviewTarget({
            id: entry.id,
            initialText: "",
            initialTitle: entry.title ?? "",
          });
          setMode("rename");
        }
        return;
      case "toggle-pin":
        if (entry) {
          const cmd = entry.pinned ? "clipboard.unpin" : "clipboard.pin";
          const res = await invokePublic(cmd, { id: entry.id });
          if (res === undefined) showNotice("error", lastError() ?? "Failed to update pin");
          else showNotice("info", entry.pinned ? "Unpinned" : "Pinned");
        }
        returnToBrowse(true);
        return;
      case "delete":
        if (entry && !deleteInFlight()) {
          setDeleteInFlight(true);
          try {
            const res = await invokePublic("clipboard.forget", { id: entry.id });
            if (res === undefined) showNotice("error", lastError() ?? "Failed to delete entry");
          } finally {
            setDeleteInFlight(false);
          }
        }
        returnToBrowse(true);
        return;
      case "tag-clear":
        if (supportsV2() && entry) {
          const res = await invokePublic("clipboard.set-tag", { id: entry.id, tag: null });
          if (res === undefined) showNotice("error", lastError() ?? "Failed to clear tag");
        }
        returnToBrowse(true);
        return;
      case "toggle-incognito": {
        if (!supportsV2()) return;
        const next = !incognito();
        const res = await invokePublic("clipboard.set-incognito", { enabled: next });
        if (res === undefined) showNotice("error", lastError() ?? "Failed to update capture pause");
        else showNotice("info", next ? "Capture paused (Incognito)" : "Capture resumed");
        returnToBrowse(true);
        return;
      }
      case "clear-unpinned": {
        const res = await invokePublic("clipboard.clear", { include_pinned: false });
        if (res === undefined) showNotice("error", lastError() ?? "Failed to clear history");
        else showNotice("info", "Cleared unpinned entries");
        returnToBrowse(true);
        return;
      }
      case "open-settings":
        closePanels();
        openSettingsWindow("clipboard");
        return;
      default: {
        if (supportsV2() && actionId.startsWith("tag-") && entry) {
          const tag = actionId.slice(4) as ClipboardTag;
          const res = await invokePublic("clipboard.set-tag", { id: entry.id, tag });
          if (res === undefined) showNotice("error", lastError() ?? "Failed to set tag");
        }
        returnToBrowse(true);
      }
    }
  }

  function openDropdown(): void {
    const idx = CLIPBOARD_FILTER_OPTIONS.findIndex((o) => o.key === filter());
    setDropdownIndex(idx >= 0 ? idx : 0);
    setMode("dropdown");
  }

  function openActions(): void {
    setActionIndex(0);
    setMode("actions");
  }

  function cycleFilter(delta: number): void {
    const idx = CLIPBOARD_FILTER_OPTIONS.findIndex((o) => o.key === filter());
    const nextIdx =
      ((idx < 0 ? 0 : idx) + delta + CLIPBOARD_FILTER_OPTIONS.length) %
      CLIPBOARD_FILTER_OPTIONS.length;
    setFilter(CLIPBOARD_FILTER_OPTIONS[nextIdx]!.key);
  }

  function handleKeyDown(event: NativeKeyEvent): void {
    if (event.isComposing) return;
    const currentMode = mode();

    // Edit & Rename sub-views own their own keyboard events completely (preserving Tab, Cut, Copy, etc.).
    if (currentMode === "edit" || currentMode === "rename") return;

    const key = event.key ?? "";
    const lowerKey = key.toLowerCase();
    const ctrlOnly =
      event.modifiers.control &&
      !event.modifiers.alt &&
      !event.modifiers.meta &&
      !event.modifiers.shift;
    const ctrlShift =
      event.modifiers.control &&
      event.modifiers.shift &&
      !event.modifiers.alt &&
      !event.modifiers.meta;
    const noMod =
      !event.modifiers.control &&
      !event.modifiers.alt &&
      !event.modifiers.meta &&
      !event.modifiers.shift;

    if (currentMode === "qr") {
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        returnToBrowse(true);
      }
      return;
    }

    if (ctrlOnly && lowerKey === "k") {
      event.preventDefault();
      event.stopPropagation();
      if (currentMode === "actions") returnToBrowse(true);
      else openActions();
      return;
    }

    if (currentMode === "dropdown") {
      const len = CLIPBOARD_FILTER_OPTIONS.length;
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        returnToBrowse(true);
        return;
      }
      if ((noMod && key === "ArrowDown") || (ctrlOnly && (lowerKey === "n" || lowerKey === "j"))) {
        event.preventDefault();
        event.stopPropagation();
        setDropdownIndex((i) => (i + 1) % len);
        return;
      }
      if ((noMod && key === "ArrowUp") || (ctrlOnly && lowerKey === "p")) {
        event.preventDefault();
        event.stopPropagation();
        setDropdownIndex((i) => (i - 1 + len) % len);
        return;
      }
      if (noMod && key === "Enter" && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        const chosen = CLIPBOARD_FILTER_OPTIONS[dropdownIndex()];
        if (chosen) setFilter(chosen.key);
        returnToBrowse(true);
        return;
      }
      return;
    }

    if (currentMode === "actions") {
      const actions = menuActions();
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        returnToBrowse(true);
        return;
      }
      if ((noMod && key === "ArrowDown") || (ctrlOnly && (lowerKey === "n" || lowerKey === "j"))) {
        if (actions.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setActionIndex((i) => (i + 1) % actions.length);
        return;
      }
      if ((noMod && key === "ArrowUp") || (ctrlOnly && lowerKey === "p")) {
        if (actions.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setActionIndex((i) => (i - 1 + actions.length) % actions.length);
        return;
      }
      if (noMod && key === "Home" && actions.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setActionIndex(0);
        return;
      }
      if (noMod && key === "End" && actions.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setActionIndex(actions.length - 1);
        return;
      }
      if (noMod && key === "Enter" && !event.repeat) {
        const chosen = actions[actionIndex()];
        if (!chosen || chosen.disabled) return;
        event.preventDefault();
        event.stopPropagation();
        void executeAction(chosen.id, chosen.transform);
        return;
      }
      return;
    }

    // Browse mode
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePanels();
      return;
    }

    if (ctrlShift && lowerKey === "i") {
      if (!supportsV2()) return;
      event.preventDefault();
      event.stopPropagation();
      void executeAction("toggle-incognito");
      return;
    }

    if (ctrlShift && lowerKey === "p") {
      event.preventDefault();
      event.stopPropagation();
      void executeAction("toggle-pin");
      return;
    }

    if (ctrlShift && lowerKey === "t") {
      event.preventDefault();
      event.stopPropagation();
      openDropdown();
      return;
    }

    if (
      key === "Tab" &&
      !event.modifiers.control &&
      !event.modifiers.alt &&
      !event.modifiers.meta
    ) {
      event.preventDefault();
      event.stopPropagation();
      cycleFilter(event.modifiers.shift ? -1 : 1);
      return;
    }

    if (ctrlOnly && (lowerKey === "n" || lowerKey === "j")) {
      event.preventDefault();
      event.stopPropagation();
      if (isAtLastLoadedRow() && hasMore()) {
        void loadMoreAndSelectNext(true);
      } else {
        stepSelection(1);
      }
      return;
    }

    if (ctrlOnly && lowerKey === "p") {
      event.preventDefault();
      event.stopPropagation();
      stepSelection(-1);
      return;
    }

    if (ctrlOnly && lowerKey === "e") {
      if (!supportsV2()) return;
      event.preventDefault();
      event.stopPropagation();
      void executeAction("edit");
      return;
    }

    if (ctrlOnly && lowerKey === "t") {
      if (!supportsV2()) return;
      event.preventDefault();
      event.stopPropagation();
      void executeAction("rename");
      return;
    }

    if (ctrlOnly && lowerKey === "q") {
      if (!supportsV2()) return;
      event.preventDefault();
      event.stopPropagation();
      void executeAction("qr");
      return;
    }

    if (ctrlOnly && lowerKey === "d") {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || deleteInFlight()) return;
      void executeAction("delete");
      return;
    }

    if (ctrlOnly && key >= "1" && key <= "9") {
      const target = orderedEntries()[Number(key) - 1];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      void copyEntry(target.id);
      return;
    }

    if (ctrlOnly && key === "Enter" && !event.repeat) {
      const secondary = resolveSecondaryActionId(activeEntry(), supportsV2());
      if (!secondary) return;
      const action = menuActions().find((a) => a.id === secondary);
      if (action?.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      void executeAction(secondary, action?.transform);
      return;
    }

    const inSearch = searchFocused() || (searchNode !== undefined && event.target === searchNode);
    const onRoot = rootNode !== undefined && event.target === rootNode;

    if (noMod && (key === "PageDown" || key === "PageUp")) {
      event.preventDefault();
      event.stopPropagation();
      if (key === "PageDown" && isAtLastLoadedRow() && hasMore()) {
        void loadMoreAndSelectNext(true);
      } else {
        stepSelection(key === "PageDown" ? 7 : -7, { wrap: false });
      }
      return;
    }

    if (noMod && key === "ArrowDown" && isAtLastLoadedRow() && hasMore()) {
      event.preventDefault();
      event.stopPropagation();
      void loadMoreAndSelectNext(true);
      return;
    }

    if (noMod && (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End")) {
      flush(() => virtualFocus.onKeyDown(event));
      return;
    }

    if (noMod && key === "Enter" && !event.repeat) {
      if (!inSearch && !onRoot) return;
      flush(() => virtualFocus.onKeyDown(event));
      return;
    }

    if (noMod && key === "Delete") {
      if (inSearch) return;
      const target = activeEntry();
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || deleteInFlight()) return;
      void executeAction("delete");
    }
  }

  return (
    <column
      ref={(node) => {
        rootNode = node;
      }}
      testId="panel-clipboard"
      data-active-entry={activeEntry() ? String(activeEntry()!.id) : ""}
      onKeyDown={handleKeyDown}
      class={styles.panel}
    >
      <Show
        when={!locked()}
        fallback={
          <row role="status" class={styles.lockedBanner}>
            <ShellIcon name="lock" size={18} color="var(--color-on-error-container)" />
            <text>Clipboard hidden while session is locked</text>
          </row>
        }
      >
        <row
          testId="clipboard-search-bar"
          data-composite-input="true"
          data-focused={searchFocused() ? "true" : "false"}
          class={styles.searchBar}
        >
          <ShellIcon
            name="search"
            size={18}
            color={searchFocused() ? "var(--color-primary)" : "var(--color-on-surface-variant)"}
          />
          <box class={styles.searchFieldWrap}>
            <Show when={query().length === 0}>
              <text ariaHidden class={styles.searchPlaceholder}>
                Search clipboard history...
              </text>
            </Show>
            <TextField
              testId="clipboard-search"
              placeholder="Search clipboard history..."
              value={query()}
              ariaActiveDescendant={virtualFocus.activeNode()}
              class={cx("zs-input", styles.searchField, "shell-composite-field")}
              onInput={(event) => {
                if (mode() === "dropdown" || mode() === "actions") setMode("browse");
                setQuery(event.value);
              }}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              ref={(node) => {
                searchNode = node;
                focus(node);
              }}
            />
          </box>
          <Show when={query().length > 0}>
            <Button
              testId="clipboard-clear-search"
              ariaLabel="Clear search"
              tabIndex={-1}
              onClick={() => {
                setQuery("");
                if (searchNode) focus(searchNode);
              }}
              class={styles.clearButton}
            >
              <box data-press-visual="compact" class={styles.clearVisual}>
                <ShellIcon name="close" size={14} color="var(--color-on-surface-variant)" />
              </box>
            </Button>
          </Show>
          <Show when={incognito()}>
            <Button
              testId="clipboard-incognito-pill"
              ariaLabel="Capture paused — click to resume"
              tabIndex={-1}
              onClick={() => {
                void executeAction("toggle-incognito");
              }}
              class={styles.incognitoBadge}
            >
              <ShellIcon
                name="visibilityOff"
                size={13}
                color="var(--color-on-tertiary-container)"
              />
              <text class={styles.incognitoBadgeText}>Paused</text>
            </Button>
          </Show>
          <Button
            testId="clipboard-type-trigger"
            ariaLabel={`Filter type: ${activeFilterOption().label}`}
            tabIndex={-1}
            data-active={filter() !== "all" ? "true" : "false"}
            onClick={() => {
              if (mode() === "dropdown") returnToBrowse(true);
              else openDropdown();
            }}
            class={styles.typeTrigger}
          >
            <row data-press-visual="compact" class={styles.typeTriggerInner}>
              <ShellIcon
                name={activeFilterOption().icon}
                size={13}
                color={
                  filter() !== "all"
                    ? "var(--color-on-secondary-container)"
                    : "var(--color-on-surface-variant)"
                }
              />
              <text class={styles.typeTriggerLabel}>{activeFilterOption().shortLabel}</text>
              <ShellIcon
                name="expandMore"
                size={13}
                color={
                  filter() !== "all"
                    ? "var(--color-on-secondary-container)"
                    : "var(--color-on-surface-variant)"
                }
              />
            </row>
          </Button>
          <box testId="clipboard-esc-badge" ariaHidden class={styles.escBadge}>
            <text testId="clipboard-esc-text" class={styles.escText}>
              Esc
            </text>
          </box>
        </row>

        <Transition
          class={styles.content}
          value={contentMode()}
          layout={false}
          mode="fade"
          duration={M3_DURATIONS.short4}
        >
          {(view) => (
            <column class={styles.content}>
              <Show when={view === "edit" ? subviewTarget() : null}>
                {(target) => (
                  <EditTextSubView
                    initialText={target().initialText}
                    targetMissing={subviewTargetMissing()}
                    error={subviewError()}
                    onCancel={() => returnToBrowse(true)}
                    onSave={(text) => {
                      if (subviewTargetMissing()) return;
                      const targetId = target().id;
                      void (async () => {
                        const res = await invokePublic("clipboard.update-text", {
                          id: targetId,
                          text,
                        });
                        if (res === undefined) {
                          setSubviewError(lastError() ?? "Failed to update entry");
                        } else {
                          detailCache.clear();
                          showNotice("info", "Updated entry");
                          returnToBrowse(true);
                        }
                      })();
                    }}
                  />
                )}
              </Show>

              <Show when={view === "rename" ? subviewTarget() : null}>
                {(target) => (
                  <RenameTitleSubView
                    initialTitle={target().initialTitle}
                    targetMissing={subviewTargetMissing()}
                    error={subviewError()}
                    onCancel={() => returnToBrowse(true)}
                    onSave={(title) => {
                      if (subviewTargetMissing()) return;
                      const targetId = target().id;
                      void (async () => {
                        const res = await invokePublic("clipboard.set-title", {
                          id: targetId,
                          title,
                        });
                        if (res === undefined) {
                          setSubviewError(lastError() ?? "Failed to update title");
                        } else {
                          detailCache.clear();
                          showNotice("info", title ? "Title saved" : "Title cleared");
                          returnToBrowse(true);
                        }
                      })();
                    }}
                  />
                )}
              </Show>

              <Show when={view === "qr" ? subviewTarget() : null}>
                {(target) => (
                  <QrCodeSubView text={target().initialText} onBack={() => returnToBrowse(true)} />
                )}
              </Show>

              <Show when={view === "browse"}>
                <Show
                  when={orderedEntries().length > 0}
                  fallback={
                    <column
                      testId={listStatus() ? "clipboard-list-status" : "clipboard-empty"}
                      class={styles.emptyState}
                    >
                      <Show
                        when={listStatus()}
                        fallback={
                          <>
                            <ShellIcon
                              name={filtered() ? "search" : "copy"}
                              size={20}
                              color="var(--color-on-surface-variant)"
                            />
                            <text role="status" class={styles.emptyTitle}>
                              {filtered() ? "No matching entries" : "Clipboard is empty"}
                            </text>
                            <text class={styles.emptyHint}>
                              {filtered()
                                ? "Try a different search or type filter."
                                : "Copy something to start your history."}
                            </text>
                            <Show when={filtered()}>
                              <M3Button
                                testId="clipboard-reset-filters"
                                variant="neutral-tonal"
                                size="sm"
                                onClick={() => {
                                  setQuery("");
                                  setFilter("all");
                                  returnToBrowse();
                                }}
                              >
                                <text>Reset filters</text>
                              </M3Button>
                            </Show>
                          </>
                        }
                      >
                        {(status) => (
                          <text role="status" class={styles.emptyTitle}>
                            {status()}
                          </text>
                        )}
                      </Show>
                    </column>
                  }
                >
                  <row class={styles.splitBody}>
                    <column testId="clipboard-list-pane" class={styles.leftPane}>
                      <scroll testId="clipboard-list-scroll" class={styles.listScroll}>
                        <M3Motion role="fastSpatial">
                          <MotionConfig
                            reducedMotion={
                              selectionLayoutFor() === listRevision() ? undefined : true
                            }
                          >
                            <LayoutGroup>
                              <column class={styles.listCol}>
                                <For each={sections()} keyed={(section) => section.id}>
                                  {(section) => (
                                    <column class={styles.section}>
                                      <row
                                        testId={`clipboard-section-${section().id}`}
                                        class={styles.sectionHeader}
                                      >
                                        <text class={styles.sectionTitle}>{section().title}</text>
                                        <text data-tabular="true" class={styles.sectionCount}>
                                          {section().items.length}
                                        </text>
                                      </row>
                                      <For each={section().items} keyed={(entry) => entry.id}>
                                        {(entry) => (
                                          <ClipboardListRow
                                            entry={entry}
                                            selected={activeEntry()?.id === entry().id}
                                            ordinal={ordinalById().get(entry().id) ?? null}
                                            registerNode={(node) =>
                                              virtualFocus.register(String(entry().id), node)
                                            }
                                            onActivate={() => {
                                              void copyEntry(entry().id);
                                            }}
                                            onContextAction={() => {
                                              selectEntry(entry().id);
                                              openActions();
                                            }}
                                          />
                                        )}
                                      </For>
                                    </column>
                                  )}
                                </For>
                                <Show when={hasMore()}>
                                  <row class={styles.loadMoreRow}>
                                    <M3Button
                                      testId="clipboard-load-more"
                                      variant="neutral-tonal"
                                      size="sm"
                                      disabled={loadingMore()}
                                      onClick={() => {
                                        const current = visibleEntries();
                                        void fetchServerList(
                                          current.length,
                                          current,
                                          query(),
                                          filter(),
                                        );
                                      }}
                                    >
                                      <text>{loadingMore() ? "Loading…" : "Load more"}</text>
                                    </M3Button>
                                  </row>
                                </Show>
                              </column>
                            </LayoutGroup>
                          </MotionConfig>
                        </M3Motion>
                      </scroll>
                    </column>

                    <box ariaHidden class={styles.paneDivider} />

                    <ClipboardPreviewPane
                      entry={activeEntry}
                      detail={activeDetail}
                      nowMs={nowMs}
                      onCopyTransform={(transform) => {
                        const entry = activeEntry();
                        if (entry) void copyEntry(entry.id, transform);
                      }}
                    />
                  </row>
                </Show>
              </Show>
            </column>
          )}
        </Transition>

        <row testId="clipboard-footer" class={styles.footer}>
          <row class={styles.footerLeft}>
            <Show when={statusNotice() || orderedEntries().length > 0 || incognito()}>
              <ShellIcon
                name={incognito() ? "visibilityOff" : "copy"}
                size={14}
                color={
                  statusNotice()?.kind === "error"
                    ? "var(--color-error)"
                    : "var(--color-on-surface-variant)"
                }
              />
              <Show
                when={statusNotice()}
                fallback={
                  <text testId="clipboard-count" data-tabular="true" class={styles.footerCount}>
                    {formatFooterCount(totalEntryCount(), pinnedCount(), query())}
                  </text>
                }
              >
                {(notice) => (
                  <text
                    testId="clipboard-status-notice"
                    class={
                      notice().kind === "error" ? styles.footerStatusError : styles.footerStatusInfo
                    }
                  >
                    {notice().text}
                  </text>
                )}
              </Show>
            </Show>
          </row>
          <row class={styles.footerRight}>
            <Show when={activeEntry()}>
              <Button
                testId="clipboard-primary-action"
                tabIndex={-1}
                disabled={
                  !activeEntry() || mode() === "edit" || mode() === "rename" || mode() === "qr"
                }
                onClick={() => {
                  const current = activeEntry();
                  if (current) void copyEntry(current.id);
                }}
                class={styles.footerAction}
              >
                <row data-press-visual="compact" class={styles.footerActionInner}>
                  <text class={styles.footerActionLabel}>Copy to Clipboard</text>
                  <box ariaHidden class={styles.keycap}>
                    <text class={styles.keycapText}>Enter</text>
                  </box>
                </row>
              </Button>
              <box ariaHidden class={styles.footerDivider} />
            </Show>
            <Button
              testId="clipboard-actions-toggle"
              tabIndex={-1}
              disabled={mode() === "edit" || mode() === "rename" || mode() === "qr"}
              selected={mode() === "actions"}
              data-selected={mode() === "actions" ? "true" : null}
              onClick={() => {
                if (mode() === "actions") returnToBrowse(true);
                else openActions();
              }}
              class={styles.footerAction}
            >
              <row data-press-visual="compact" class={styles.footerActionInner}>
                <text class={styles.footerActionLabel}>Actions</text>
                <row ariaHidden class={styles.keycapGroup}>
                  <box class={styles.keycap}>
                    <text class={styles.keycapText}>Ctrl</text>
                  </box>
                  <box class={styles.keycap}>
                    <text class={styles.keycapText}>K</text>
                  </box>
                </row>
              </row>
            </Button>
          </row>
        </row>

        <Show when={dropdownPresence.mounted()}>
          <TypeFilterDropdown
            open={() => mode() === "dropdown"}
            progress={dropdownPresence.progress}
            opacity={dropdownPresence.opacity}
            activeFilter={filter}
            highlightIndex={dropdownIndex}
            onSelect={(key) => {
              setFilter(key);
              returnToBrowse(true);
            }}
            onClose={() => returnToBrowse(true)}
          />
        </Show>

        <Show when={actionsPresence.mounted()}>
          <ClipboardActionPanel
            open={() => mode() === "actions"}
            progress={actionsPresence.progress}
            opacity={actionsPresence.opacity}
            headerTitle={() => (activeEntry() ? rowDisplayTitle(activeEntry()!) : "Clipboard")}
            actions={menuActions}
            selectedIndex={actionIndex}
            onExecute={(action: ClipboardMenuAction) => {
              void executeAction(action.id, action.transform);
            }}
            onClose={() => returnToBrowse(true)}
          />
        </Show>
      </Show>
    </column>
  );
}
