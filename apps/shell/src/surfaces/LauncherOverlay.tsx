import { shellThemeRootAttrs } from "../theme.ts";
import {
  Button,
  For,
  Image,
  LayoutGroup,
  MotionConfig,
  Show,
  TextField,
  createEffect,
  createMemo,
  createSignal,
  cx,
  flush,
  focus,
  onCleanup,
  scrollIntoView,
  type Accessor,
  type NativeChild,
  type NativeKeyEvent,
  type NativeNode,
} from "@hewel/zgui";
import { createVirtualFocus } from "@hewel/zgui/primitives";
import { M3Button, M3Motion } from "@z-shell/sdk/primitives";
import { ShellLayerSurface, useBackgroundBlurMode, useDaemonMedia } from "@z-shell/sdk/zgui";
import {
  launcherActivationAppId,
  mintActivationToken,
  withActivationToken,
} from "../activation.ts";
import { ShellIcon } from "../icons.tsx";
import {
  createPresence,
  createRetainedPresence,
  dialogMotionStyle,
  scrimMotionStyle,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  isSessionLockActive,
  resolveActiveMonitor,
  resolveMonitorLogicalSize,
  type LauncherItem,
  type LauncherQueryResponse,
} from "../topics.ts";
import {
  LAUNCHER_QUERY_LIMIT,
  buildLauncherActions,
  classifyLauncherItem,
  formatLauncherFooterCount,
  groupLauncherItems,
  launcherItemKey,
  resolveLauncherMode,
  type LauncherMenuAction,
} from "./launcher-model.ts";
import styles from "./LauncherOverlay.module.css";

const iconTints = ["primary", "secondary", "tertiary"] as const;

function LauncherRow(props: {
  item: Accessor<LauncherItem>;
  query: Accessor<string>;
  selected: boolean;
  registerNode: (node: NativeNode) => () => void;
  activate: (item: LauncherItem) => void;
}): NativeChild {
  const { mediaClient } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => props.item().icon, {
    fetchCommand: "launcher.fetch-blob",
  });
  const meta = createMemo(() => classifyLauncherItem(props.item(), props.query()));
  const letter = () => props.item().title.trim().codePointAt(0);
  const initial = () => {
    const code = letter();
    return code === undefined ? "?" : String.fromCodePoint(code).toUpperCase();
  };
  const tint = () => iconTints[(letter() ?? 0) % iconTints.length];
  let unregister: (() => void) | undefined;
  onCleanup(() => unregister?.());

  return (
    <box class={styles.rowFrame}>
      <Show when={props.selected}>
        <box
          testId="launcher-highlight"
          ariaHidden
          layout="position"
          layoutId="selection"
          class={styles.highlight}
        />
      </Show>
      <Button
        ref={(node) => {
          unregister = props.registerNode(node);
        }}
        testId={`launcher-item-${props.item().provider_id}-${props.item().item_id}`}
        tabIndex={-1}
        selected={props.selected}
        data-selected={props.selected ? "true" : null}
        onClick={() => props.activate(props.item())}
        class={cx("zs-launcher-row", styles.row)}
      >
        <row data-press-visual="card" class={styles.rowInner}>
          <Show
            when={src()}
            fallback={
              <Show
                when={meta().fallbackGlyph}
                fallback={
                  <box
                    class={styles.iconFallback}
                    data-tint={props.selected ? null : tint()}
                    data-selected={props.selected ? "true" : "false"}
                  >
                    <text class={styles.iconInitial}>{initial()}</text>
                  </box>
                }
              >
                {(glyph) => (
                  <box class={styles.iconGlyph} data-selected={props.selected ? "true" : "false"}>
                    <ShellIcon
                      name={glyph()}
                      size={15}
                      color={
                        props.selected
                          ? "var(--color-on-surface)"
                          : "var(--color-on-surface-variant)"
                      }
                    />
                  </box>
                )}
              </Show>
            }
          >
            {(image) => <Image src={image()} class={styles.iconImage} />}
          </Show>

          <row class={styles.rowText}>
            <text
              data-selected={props.selected ? "true" : "false"}
              data-has-subtitle={meta().subtitle ? "true" : "false"}
              class={styles.rowTitle}
            >
              {props.item().title}
            </text>
            <Show when={meta().subtitle}>
              {(subtitle) => (
                <text data-selected={props.selected ? "true" : "false"} class={styles.rowSubtitle}>
                  {subtitle()}
                </text>
              )}
            </Show>
          </row>

          <row class={styles.rowAccessoryGroup}>
            <Show when={props.item().pinned}>
              <ShellIcon
                name="pin"
                size={12}
                color={
                  props.selected ? "var(--color-on-primary-container)" : "var(--color-outline)"
                }
              />
            </Show>
            <Show
              when={meta().shortcutBadge}
              fallback={
                <text data-selected={props.selected ? "true" : "false"} class={styles.rowAccessory}>
                  {meta().accessoryLabel}
                </text>
              }
            >
              {(chord) => (
                <box class={styles.shortcutBadge} data-selected={props.selected ? "true" : "false"}>
                  <text class={styles.shortcutBadgeText}>{chord()}</text>
                </box>
              )}
            </Show>
          </row>
        </row>
      </Button>
    </box>
  );
}

function ActionMenuRow(props: {
  action: LauncherMenuAction;
  selected: boolean;
  onSelect: () => void;
}): NativeChild {
  const rowContent = (iconColor: string) => (
    <row data-press-visual="compact" class={styles.actionRowInner}>
      <ShellIcon name={props.action.icon} size={15} color={iconColor} />
      <text class={styles.actionRowTitle}>{props.action.title}</text>
      <Show when={props.action.shortcut}>
        {(shortcut) => (
          <box ariaHidden class={styles.keycap}>
            <text class={styles.keycapText}>{shortcut()}</text>
          </box>
        )}
      </Show>
    </row>
  );

  return (
    <Show
      when={props.action.destructive}
      fallback={
        <Button
          testId={`launcher-action-${props.action.id}`}
          layout="position"
          tabIndex={-1}
          selected={props.selected}
          data-selected={props.selected ? "true" : null}
          onClick={props.onSelect}
          class={props.selected ? cx(styles.actionRow, styles.actionRowSelected) : styles.actionRow}
        >
          {rowContent(
            props.selected
              ? "var(--color-on-primary-container)"
              : "var(--color-on-surface-variant)",
          )}
        </Button>
      }
    >
      <Button
        testId={`launcher-action-${props.action.id}`}
        layout="position"
        tabIndex={-1}
        selected={props.selected}
        data-selected={props.selected ? "true" : null}
        onClick={props.onSelect}
        class={
          props.selected
            ? cx(styles.actionRow, styles.actionRowDestructiveSelected)
            : cx(styles.actionRow, styles.actionRowDestructive)
        }
      >
        {rowContent(props.selected ? "var(--color-on-error-container)" : "var(--color-error)")}
      </Button>
    </Show>
  );
}

function LauncherContent(props: {
  allocateQueryId: () => number;
  inert: boolean;
  spatial: M3Spring;
  opacity: M3Spring;
  cardRef?: (node: NativeNode | null) => void;
}): NativeChild {
  const { publicClient, invokePublic, invokeHost, closePanels, theme, backdropBlurEnabled } =
    useShellStore();
  const blurMode = useBackgroundBlurMode();
  const blurActive = () => backdropBlurEnabled() && blurMode() !== "none";
  const [query, setQuery] = createSignal("");
  const [refreshTick, setRefreshTick] = createSignal(0);
  const [results, setResults] = createSignal<LauncherQueryResponse>();
  const [searchFocused, setSearchFocused] = createSignal(false);
  const [actionsOpen, setActionsOpen] = createSignal(false);
  const [actionIndex, setActionIndex] = createSignal(0);
  let cardNode: NativeNode | undefined;
  let searchNode: NativeNode | undefined;
  let preserveActiveKey: string | null = null;
  let latestQueryId = 0;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    props.cardRef?.(null);
  });

  const mode = createMemo(() => resolveLauncherMode(query()));
  const rawItems = () => results()?.items ?? [];
  const sections = createMemo(() => groupLauncherItems(rawItems(), query()));
  const orderedItems = createMemo(() => sections().flatMap((section) => section.items));
  const [selectionLayoutFor, setSelectionLayoutFor] = createSignal<readonly LauncherItem[]>();
  const resolvedQueryId = () => results()?.query_id;

  function dismiss(): void {
    setActionsOpen(false);
    // Detach the list and its images before retiring the native layer.
    flush(() => setResults(undefined));
    closePanels();
  }

  function closeActions(restoreFocus = true): void {
    setActionsOpen(false);
    if (restoreFocus && searchNode) {
      focus(searchNode);
    }
  }

  function clearSearch(): void {
    setActionsOpen(false);
    setQuery("");
    if (searchNode) {
      focus(searchNode);
    }
  }

  function activateItem(item: LauncherItem, actionId?: string): void {
    const queryId = resolvedQueryId();
    if (queryId !== latestQueryId) return;
    const tokenPromise = mintActivationToken(launcherActivationAppId(item));
    dismiss();
    void tokenPromise.then((token) =>
      invokePublic(
        "launcher.activate",
        withActivationToken(
          {
            query_id: queryId,
            provider_id: item.provider_id,
            item_id: item.item_id,
            ...(actionId !== undefined ? { action_id: actionId } : {}),
          },
          token,
        ),
      ),
    );
  }

  const virtualFocus = createVirtualFocus({
    items: orderedItems,
    getId: launcherItemKey,
    columns: 1,
    wrap: true,
    textValue: query,
    onActivate: (item) => activateItem(item),
    onReveal: () => {
      setSelectionLayoutFor(orderedItems());
      const node = virtualFocus.activeNode();
      if (node) scrollIntoView(node, { block: "nearest" });
    },
  });

  const activeIndex = createMemo(() => {
    const activeId = virtualFocus.activeId();
    if (activeId === null) return -1;
    return orderedItems().findIndex((item) => launcherItemKey(item) === activeId);
  });

  const activeItem = createMemo(() => {
    const idx = activeIndex();
    return idx >= 0 ? (orderedItems()[idx] ?? null) : null;
  });

  const activeMeta = createMemo(() => {
    const current = activeItem();
    return current ? classifyLauncherItem(current, query()) : null;
  });

  const menuActions = createMemo(() => {
    const current = activeItem();
    return current ? buildLauncherActions(current, query()) : [];
  });

  createEffect(
    () => activeItem(),
    (current) => {
      if (!current && actionsOpen()) {
        setActionsOpen(false);
      }
    },
  );

  // A panel opened during bus.hello also needs its initial results once the bus is ready.
  createEffect(
    () => ({ text: query(), client: publicClient(), tick: refreshTick() }),
    ({ text }) => {
      const id = props.allocateQueryId();
      latestQueryId = id;
      const keepKey = preserveActiveKey;
      preserveActiveKey = null;
      // Retain existing rows while the next query resolves so icons do not flash on every keystroke;
      // activateItem checks `resolvedQueryId() === latestQueryId` to preserve daemon query_id validity.
      void invokePublic("launcher.query", {
        query: text,
        query_id: id,
        limit: LAUNCHER_QUERY_LIMIT,
      }).then((result) => {
        if (disposed || id !== latestQueryId) return;
        const data = result?.data as LauncherQueryResponse | undefined;
        if (!data || (data.query_id !== undefined && data.query_id !== id)) return;
        flush(() => setResults({ query_id: id, items: data.items }));
        const next = orderedItems();
        const retained =
          keepKey !== null ? next.find((item) => launcherItemKey(item) === keepKey) : undefined;
        const target = retained ?? next[0];
        flush(() => virtualFocus.setActive(target ? launcherItemKey(target) : null));
      });
    },
  );

  function executeMenuAction(action: LauncherMenuAction): void {
    const item = activeItem();
    if (!item) return;
    if (action.kind === "primary") {
      activateItem(item);
      return;
    }
    if (action.kind === "item-action" && action.actionId !== undefined) {
      activateItem(item, action.actionId);
      return;
    }
    if (action.kind === "toggle-pin") {
      const nextPinned = !item.pinned;
      preserveActiveKey = launcherItemKey(item);
      closeActions(true);
      void invokeHost("apps.pin", { id: item.item_id, pinned: nextPinned }).then(() => {
        if (!disposed) {
          setRefreshTick((tick) => tick + 1);
        }
      });
    }
  }

  function toggleActions(): void {
    if (!activeItem()) return;
    if (actionsOpen()) {
      closeActions(true);
      return;
    }
    setActionIndex(0);
    setActionsOpen(true);
  }

  function stepSelection(delta: 1 | -1): void {
    const list = orderedItems();
    if (list.length === 0) return;
    const current = activeIndex();
    const next =
      current < 0
        ? delta > 0
          ? 0
          : list.length - 1
        : (current + delta + list.length) % list.length;
    const target = list[next];
    if (!target) return;
    flush(() => {
      setSelectionLayoutFor(list);
      virtualFocus.setActive(launcherItemKey(target));
    });
    const node = virtualFocus.activeNode();
    if (node) scrollIntoView(node, { block: "nearest" });
  }

  function handleKeyDown(event: NativeKeyEvent): void {
    if (event.isComposing) return;
    const key = event.key ?? "";
    const lowerKey = key.toLowerCase();
    const ctrlOnly =
      event.modifiers.control &&
      !event.modifiers.alt &&
      !event.modifiers.meta &&
      !event.modifiers.shift;
    const noMod =
      !event.modifiers.control &&
      !event.modifiers.alt &&
      !event.modifiers.meta &&
      !event.modifiers.shift;

    if (ctrlOnly && lowerKey === "k") {
      event.preventDefault();
      event.stopPropagation();
      toggleActions();
      return;
    }

    if (actionsOpen()) {
      const actions = menuActions();
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeActions(true);
        return;
      }
      if ((noMod && key === "ArrowDown") || (ctrlOnly && (lowerKey === "n" || lowerKey === "j"))) {
        if (actions.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setActionIndex((idx) => (idx + 1) % actions.length);
        return;
      }
      if ((noMod && key === "ArrowUp") || (ctrlOnly && lowerKey === "p")) {
        if (actions.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setActionIndex((idx) => (idx - 1 + actions.length) % actions.length);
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
        if (!chosen) return;
        event.preventDefault();
        event.stopPropagation();
        executeMenuAction(chosen);
        return;
      }
      return;
    }

    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }

    if (ctrlOnly && (lowerKey === "n" || lowerKey === "j")) {
      event.preventDefault();
      event.stopPropagation();
      stepSelection(1);
      return;
    }

    if (ctrlOnly && lowerKey === "p") {
      event.preventDefault();
      event.stopPropagation();
      stepSelection(-1);
      return;
    }

    if (key === "Enter") {
      const inSearch = searchFocused() || (searchNode !== undefined && event.target === searchNode);
      const onCard = cardNode !== undefined && event.target === cardNode;
      if (!inSearch && !onCard) return;
    }

    flush(() => virtualFocus.onKeyDown(event));
  }

  const scheme = useMotionScheme();
  const actionsPresence = createPresence(actionsOpen, {
    scheme,
    enterRole: "fastSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
  });

  return (
    <box
      testId="launcher-backdrop"
      inert={props.inert}
      onClick={dismiss}
      {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
      class={cx("zs-overlay-backdrop", styles.backdrop)}
      style={scrimMotionStyle(props.opacity())}
    >
      <box
        ref={(node) => {
          cardNode = node;
          props.cardRef?.(node);
        }}
        testId="launcher-card"
        role="dialog"
        ariaLabel="Launcher"
        ariaModal
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        class={cx("zs-launcher", styles.card)}
        style={{
          ...dialogMotionStyle(props.spatial(), {
            opacity: props.opacity(),
            reduced: scheme() === "reduced",
            fromScale: 0.95,
            fromY: 10,
          }),
        }}
      >
        <row
          testId="launcher-search-bar"
          data-composite-input="true"
          data-focused={searchFocused() ? "true" : "false"}
          class={cx("zs-launcher-search", styles.searchBar)}
        >
          <ShellIcon
            name={mode().icon}
            size={18}
            color={
              searchFocused() || mode().mode !== "all"
                ? "var(--color-primary)"
                : "var(--color-on-surface-variant)"
            }
          />
          <Show when={mode().label}>
            {(label) => (
              <box testId="launcher-mode-badge" class={styles.modeBadge}>
                <text class={styles.modeBadgeText}>{label()}</text>
              </box>
            )}
          </Show>
          <box class={styles.searchFieldWrap}>
            <Show when={query().length === 0}>
              <text ariaHidden class={styles.searchPlaceholder}>
                {mode().placeholder}
              </text>
            </Show>
            <TextField
              testId="launcher-search"
              class={cx("zs-input", styles.searchField, "shell-composite-field")}
              placeholder={mode().placeholder}
              value={query()}
              ariaActiveDescendant={virtualFocus.activeNode()}
              onInput={(event) => {
                if (actionsOpen()) setActionsOpen(false);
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
              testId="launcher-clear"
              ariaLabel="Clear search"
              tabIndex={-1}
              onClick={clearSearch}
              class={styles.clearButton}
            >
              <box data-press-visual="compact" class={styles.clearVisual}>
                <ShellIcon name="close" size={14} color="var(--color-on-surface-variant)" />
              </box>
            </Button>
          </Show>
          <box testId="launcher-esc-badge" ariaHidden class={styles.escBadge}>
            <text testId="launcher-esc-text" class={styles.escText}>
              Esc
            </text>
          </box>
        </row>

        <scroll class={styles.resultsScroll}>
          <Show
            when={orderedItems().length > 0 || results() === undefined}
            fallback={
              <column testId="launcher-empty" class={styles.emptyState}>
                <box class={styles.emptyIconWell}>
                  <ShellIcon name="search" size={20} color="var(--color-on-surface-variant)" />
                </box>
                <text class={styles.emptyTitle}>No matching results</text>
                <text class={styles.emptyHint}>
                  {query().trim().length > 0
                    ? "Try another keyword, or use > for commands and ? for hotkeys"
                    : "No applications found"}
                </text>
                <Show when={query().trim().length > 0}>
                  <box class={styles.emptyActions}>
                    <M3Button
                      testId="launcher-empty-clear"
                      variant="neutral-tonal"
                      size="sm"
                      onClick={clearSearch}
                    >
                      <text>Clear search</text>
                    </M3Button>
                  </box>
                </Show>
              </column>
            }
          >
            <M3Motion role="fastSpatial">
              {/* Preserve selection motion within a result set, not between searches. */}
              <MotionConfig
                reducedMotion={selectionLayoutFor() === orderedItems() ? undefined : true}
              >
                <LayoutGroup>
                  <column class={styles.list}>
                    <For each={sections()} keyed={(section) => section.id}>
                      {(section) => (
                        <column class={styles.section}>
                          <row
                            testId={`launcher-section-${section().id}`}
                            class={styles.sectionHeader}
                          >
                            <text class={styles.sectionTitle}>{section().title}</text>
                            <text data-tabular="true" class={styles.sectionCount}>
                              {section().items.length}
                            </text>
                          </row>
                          <For each={section().items} keyed={launcherItemKey}>
                            {(item) => (
                              <LauncherRow
                                item={item}
                                query={query}
                                selected={virtualFocus.activeId() === launcherItemKey(item())}
                                registerNode={(node) =>
                                  virtualFocus.register(launcherItemKey(item()), node)
                                }
                                activate={(target) => activateItem(target)}
                              />
                            )}
                          </For>
                        </column>
                      )}
                    </For>
                  </column>
                </LayoutGroup>
              </MotionConfig>
            </M3Motion>
          </Show>
        </scroll>

        <row
          testId="launcher-footer"
          data-blur={blurActive() ? "true" : "false"}
          class={styles.footer}
        >
          <row class={styles.footerLeft}>
            <ShellIcon
              name={mode().mode === "all" ? "launcherApps" : mode().icon}
              size={15}
              color="var(--color-on-surface-variant)"
            />
            <text testId="launcher-count" data-tabular="true" class={styles.footerCount}>
              {formatLauncherFooterCount(orderedItems().length, query())}
            </text>
          </row>
          <row class={styles.footerRight}>
            <Button
              testId="launcher-primary-action"
              tabIndex={-1}
              disabled={!activeItem()}
              onClick={() => {
                const current = activeItem();
                if (current) activateItem(current);
              }}
              class={styles.footerAction}
            >
              <row data-press-visual="compact" class={styles.footerActionInner}>
                <text class={styles.footerActionLabel}>
                  {activeMeta()?.primaryActionLabel ?? "Open"}
                </text>
                <box ariaHidden class={styles.keycap}>
                  <text class={styles.keycapText}>Enter</text>
                </box>
              </row>
            </Button>
            <box ariaHidden class={styles.footerDivider} />
            <Button
              testId="launcher-actions-toggle"
              tabIndex={-1}
              disabled={!activeItem()}
              selected={actionsOpen()}
              data-secondary={actionsOpen() ? "false" : "true"}
              data-selected={actionsOpen() ? "true" : null}
              onClick={toggleActions}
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

        <Show when={actionsPresence.mounted() && activeItem()}>
          {(currentItem) => (
            <>
              <box
                testId="launcher-actions-scrim"
                inert={!actionsOpen()}
                onClick={() => closeActions(true)}
                class={styles.actionsDismissLayer}
              />
              <column
                testId="launcher-actions-panel"
                layout
                role="menu"
                ariaLabel={`Actions for ${currentItem().title}`}
                inert={!actionsOpen()}
                onClick={(event) => event.stopPropagation()}
                class={styles.actionsPanel}
                style={{
                  ...dialogMotionStyle(actionsPresence.progress(), {
                    opacity: actionsPresence.opacity(),
                    reduced: scheme() === "reduced",
                    fromScale: 0.96,
                    fromY: 6,
                  }),
                }}
              >
                <box class={styles.actionsHeader}>
                  <text class={styles.actionsHeaderTitle}>{currentItem().title}</text>
                </box>
                <scroll class={styles.actionsScroll}>
                  <column class={styles.actionsList}>
                    <For each={menuActions()} keyed={(action) => action.id}>
                      {(action, idx) => (
                        <ActionMenuRow
                          action={action()}
                          selected={actionIndex() === idx()}
                          onSelect={() => executeMenuAction(action())}
                        />
                      )}
                    </For>
                  </column>
                </scroll>
              </column>
            </>
          )}
        </Show>
      </box>
    </box>
  );
}

export function LauncherOverlay(): NativeChild {
  const {
    activePanel,
    activePanelTarget,
    activeMonitor,
    monitors,
    outputs,
    windows,
    sessionLock,
    backdropBlurEnabled,
  } = useShellStore();
  const scheme = useMotionScheme();
  const lockActive = () => isSessionLockActive(sessionLock.data());
  const targetOutputId = () => {
    if (lockActive() || activePanel() !== "launcher") return null;
    return (
      resolveActiveMonitor(monitors(), {
        preferredMonitorId: activePanelTarget()?.monitorId,
        windows: windows.data(),
        outputs: outputs.data(),
        lastMonitorId: activeMonitor()?.id,
      })?.id ?? null
    );
  };
  const presence = createRetainedPresence(targetOutputId, {
    scheme,
    enterRole: "defaultSpatial",
    enterOpacityRole: "defaultEffects",
    exitRole: "fastEffects",
    instantExit: lockActive,
  });
  // IDs must keep increasing on the same bus connection, including after reopening the overlay.
  let nextQueryId = 1;
  const allocateQueryId = () => nextQueryId++;

  return (
    <Show when={presence.value()} keyed>
      {(output) => {
        const monitor = () => monitors().find((candidate) => candidate.id === output);
        const size = () => {
          const current = monitor();
          return current
            ? resolveMonitorLogicalSize(current, outputs.data())
            : { width: 1280, height: 720 };
        };
        const [cardNode, setCardNode] = createSignal<NativeNode | null>(null);
        let disposed = false;
        onCleanup(() => {
          disposed = true;
        });
        const bindCardRef = (node: NativeNode | null) => {
          if (!disposed) setCardNode(node);
        };
        return (
          <ShellLayerSurface
            namespace="z-shell-overlay"
            name="launcher-overlay"
            output={output}
            layer="overlay"
            anchor={["top", "bottom", "left", "right"]}
            width={size().width}
            height={size().height}
            exclusiveZone={-1}
            keyboard="exclusive"
            blurRegion={
              backdropBlurEnabled() && presence.present() && cardNode() ? [cardNode()!] : "none"
            }
          >
            <LauncherContent
              allocateQueryId={allocateQueryId}
              inert={!presence.present()}
              spatial={presence.progress}
              opacity={presence.opacity}
              cardRef={bindCardRef}
            />
          </ShellLayerSurface>
        );
      }}
    </Show>
  );
}
