import {
  Button,
  For,
  Image,
  PopupSurface,
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  flush,
  onCleanup,
  untrack,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { MenuItemPrimitive, MenuListPrimitive, MenuRootPrimitive } from "@hewel/zgui/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import {
  activateTrayItemWithFallback,
  mintActivationToken,
  withActivationToken,
} from "../activation.ts";
import { BAR_ZONES, type BarLayoutEdit } from "../bar-items.ts";
import { ShellIcon, type ShellIconName } from "../icons.tsx";
import {
  createRetainedPresence,
  panelMotionStyle,
  popoverContentMotionStyle,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import {
  POPOVER_SHADOW_INSETS,
  resolvePopoverGeometry,
  shellPanelsStyles,
} from "../panels/ShellPanels.tsx";
import {
  useShellStore,
  type BarContextTarget,
  type ImeMenuTarget,
  type TrayMenuTarget,
  type TrayOverflowTarget,
} from "../store.ts";
import { useShellTheme } from "../theme.ts";
import {
  hasTrayMenu,
  isImeTrayItem,
  isSessionLockActive,
  isTraySubmenuNode,
  partitionTrayItems,
  type BarPosition,
  type BarStyle,
  type TrayItem,
  type TrayMenuNode,
} from "../topics.ts";
import { barContextAction, barEditor } from "./bar-customize/editor.ts";
import { editForSlot, findOccurrence, itemLabel, zoneLabel } from "./bar-customize/model.ts";
import styles from "./BarPopups.module.css";

const MENU_MIN_WIDTH = 220;
const MENU_MAX_WIDTH = 360;
const MENU_MAX_HEIGHT = 520;
const TRAY_OVERFLOW_TILE_SIZE = 36;
const TRAY_OVERFLOW_GAP = 4;
const TRAY_OVERFLOW_PAD = 6;
const TRAY_OVERFLOW_MAX_COLS = 4;
const TRAY_OVERFLOW_MAX_HEIGHT = 240;

function resolveTrayOverflowWidth(count: number): number {
  const cols = Math.max(1, Math.min(TRAY_OVERFLOW_MAX_COLS, count));
  return (
    2 + TRAY_OVERFLOW_PAD * 2 + cols * TRAY_OVERFLOW_TILE_SIZE + (cols - 1) * TRAY_OVERFLOW_GAP
  );
}

interface TrayMenuRow {
  readonly node: TrayMenuNode;
  readonly depth: number;
  readonly enabled: boolean;
  readonly submenu: boolean;
  readonly expanded: boolean;
}

function visibleTrayRows(
  nodes: readonly TrayMenuNode[],
  collapsedSubmenuIds: ReadonlySet<number> = new Set(),
): TrayMenuRow[] {
  const rows: TrayMenuRow[] = [];
  function append(children: readonly TrayMenuNode[], depth: number, parentEnabled: boolean) {
    for (const node of children) {
      if (!node.visible) continue;
      const enabled = parentEnabled && node.enabled;
      const submenu = isTraySubmenuNode(node);
      const hasVisibleChildren = node.children.some((child) => child.visible);
      const expanded = submenu && hasVisibleChildren && !collapsedSubmenuIds.has(node.id);
      rows.push({ node, depth, enabled, submenu, expanded });
      if (expanded) append(node.children, depth + 1, enabled);
    }
  }
  append(nodes, 0, true);
  return rows;
}

function estimateLabelPx(label: string): number {
  let width = 0;
  for (const ch of label) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x2e7f ? 13.5 : 7.8;
  }
  return width;
}

function resolveMenuWidth(
  rows: readonly { readonly label: string; readonly depth?: number; readonly submenu?: boolean }[],
): number {
  let needed = MENU_MIN_WIDTH;
  for (const row of rows) {
    const leftPad = 8 + Math.min(row.depth ?? 0, 6) * 12;
    const rowWidth =
      18 + // outer padding (8*2) + border (2)
      leftPad +
      14 + // check/radio indicator
      8 + // gap
      estimateLabelPx(row.label) +
      (row.submenu ? 20 : 0) + // submenu chevron + gap
      12; // right padding + safety margin
    if (rowWidth > needed) needed = rowWidth;
  }
  return Math.max(MENU_MIN_WIDTH, Math.min(MENU_MAX_WIDTH, Math.ceil(needed)));
}

function PopupContent(props: {
  label: string;
  header?: string;
  cardTestId?: string;
  position: BarPosition;
  inert: boolean;
  spatial: M3Spring;
  opacity: M3Spring;
  cardRef?: (node: NativeNode) => void;
  onDismiss: () => void;
  children: NativeChild;
}) {
  const { theme, backdropBlurEnabled } = useShellStore();
  useShellTheme(theme.data, backdropBlurEnabled);
  const scheme = useMotionScheme();
  return (
    <MenuRootPrimitive open onDismiss={props.onDismiss}>
      <box inert={props.inert} class={shellPanelsStyles.popoverBleed}>
        <box
          ref={props.cardRef}
          testId={props.cardTestId ?? null}
          data-theme-rev={String(theme.revision())}
          data-radius="card"
          class={cx(shellPanelsStyles.popoverFrame, styles.menuCard)}
          style={{
            ...panelMotionStyle(props.spatial(), props.position, false, {
              opacity: props.opacity(),
              reduced: scheme() === "reduced",
            }),
          }}
        >
          <scroll
            class={styles.menuScroll}
            style={popoverContentMotionStyle(
              props.spatial(),
              props.opacity(),
              scheme() === "reduced",
            )}
          >
            <MenuListPrimitive
              label={props.label}
              autoFocus
              dismissOnEscape
              dismissOnOutsidePress={false}
              dismissLayer={false}
              onDismiss={props.onDismiss}
              class={styles.menuList}
            >
              <Show when={props.header}>
                {(title) => (
                  <box ariaHidden class={styles.menuHeader}>
                    <text class={styles.menuHeaderText}>{title().toUpperCase()}</text>
                  </box>
                )}
              </Show>
              {props.children}
            </MenuListPrimitive>
          </scroll>
        </box>
      </box>
    </MenuRootPrimitive>
  );
}

function MenuButton(props: {
  testId: string;
  label: string;
  disabled?: boolean;
  depth?: number;
  toggle?: "checkmark" | "radio" | null;
  checked?: boolean;
  active?: boolean;
  submenu?: boolean;
  expanded?: boolean;
  icon?: ShellIconName;
  destructive?: boolean;
  activate: () => void;
}) {
  const depthAttr = () => {
    const clamped = Math.min(props.depth ?? 0, 6);
    return clamped > 0 ? String(clamped) : null;
  };
  return (
    <MenuItemPrimitive
      ariaLabel={props.label}
      testId={props.testId}
      role={
        props.toggle === "radio"
          ? "menuItemRadio"
          : props.toggle === "checkmark"
            ? "menuItemCheckBox"
            : "menuItem"
      }
      checked={props.toggle ? (props.checked ?? false) : null}
      disabled={props.disabled ?? false}
      data-active={props.active ? "true" : null}
      data-destructive={props.destructive ? "true" : null}
      data-depth={depthAttr()}
      data-expanded={props.submenu ? (props.expanded ? "true" : "false") : null}
      closeOnSelect={false}
      onSelect={() => {
        if (!props.disabled) props.activate();
      }}
      class={styles.menuItem}
    >
      <box ariaHidden class={styles.menuIndicator}>
        <Show when={props.checked}>
          <Show
            when={props.toggle === "radio" || props.active}
            fallback={
              <ShellIcon
                name="check"
                size={14}
                color={props.active ? "var(--color-on-primary-container)" : "var(--color-primary)"}
              />
            }
          >
            <box class={styles.menuRadioDot} data-active={props.active ? "true" : null} />
          </Show>
        </Show>
        <Show when={!props.checked && props.icon}>
          {(icon) => <ShellIcon name={icon()} size={14} />}
        </Show>
      </box>
      <text class={styles.menuItemLabel}>{props.label}</text>
      <Show when={props.submenu}>
        <ShellIcon
          name={props.expanded ? "expandMore" : "chevronRight"}
          size={12}
          color={
            props.active ? "var(--color-on-primary-container)" : "var(--color-on-surface-variant)"
          }
        />
      </Show>
    </MenuItemPrimitive>
  );
}

function TrayOverflowTile(props: {
  readonly item: TrayItem;
  readonly overflowTarget: TrayOverflowTarget;
  readonly onExternalContextMenu: (itemId: string) => void;
}): NativeChild {
  const { mediaClient, invokePublic, openTrayMenu } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => props.item.icon, {
    fetchCommand: "tray.fetch-blob",
  });
  const label = () =>
    props.item.title?.trim() ||
    props.item.app_id?.trim() ||
    props.item.icon_name?.trim() ||
    props.item.id;
  const fallbackLetter = () => {
    const first = Array.from(label())[0];
    return first && /^[\p{L}\p{N}]$/u.test(first) ? first.toUpperCase() : null;
  };
  let lastSecondaryMs = -1;
  const openMenuOnBar = () => {
    const { item } = props;
    const target = props.overflowTarget;
    if (hasTrayMenu(item)) {
      // Bar-anchored handoff so tray-menu never anchors to the closing tray-overflow popup.
      openTrayMenu({
        itemId: item.id,
        ...(target.monitorId ? { monitorId: target.monitorId } : {}),
        parentSurface: target.parentSurface,
        anchorRect: target.anchorRect,
      });
    } else {
      props.onExternalContextMenu(item.id);
    }
  };
  const handleSecondary = (
    event: { preventDefault(): void; stopPropagation(): void },
    source: "pointer" | "context",
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    if (source === "context" && lastSecondaryMs >= 0 && now - lastSecondaryMs < 150) {
      lastSecondaryMs = -1;
      return;
    }
    if (source === "pointer") {
      lastSecondaryMs = now;
    }
    openMenuOnBar();
  };
  return (
    <Button
      testId={`tray-overflow-item-${props.item.id}`}
      ariaLabel={label()}
      onClick={() => {
        if (props.item.item_is_menu && hasTrayMenu(props.item)) {
          openMenuOnBar();
        } else {
          activateTrayItemWithFallback(invokePublic, props.item.id, openMenuOnBar);
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== "secondary") return;
        handleSecondary(event, "pointer");
      }}
      onContextMenu={(event) => {
        handleSecondary(event, "context");
      }}
      class={styles.trayOverflowTile}
    >
      <box data-press-visual="compact" ariaHidden class={styles.trayOverflowVisual}>
        <Show
          when={src()}
          fallback={
            <Show
              when={fallbackLetter()}
              fallback={
                <box class={styles.trayFallbackIconBox}>
                  <ShellIcon name="apps" size={14} color="var(--color-on-surface-variant)" />
                </box>
              }
            >
              {(letter) => (
                <box class={styles.trayFallbackLetterBox}>
                  <text class={styles.trayFallbackLetterText}>{letter()}</text>
                </box>
              )}
            </Show>
          }
        >
          {(image) => <Image src={image()} class={styles.trayOverflowImage} />}
        </Show>
      </box>
    </Button>
  );
}

function TrayOverflowCard(props: {
  readonly overflowTarget: TrayOverflowTarget;
  readonly rows: readonly (readonly TrayItem[])[];
  readonly position: BarPosition;
  readonly inert: boolean;
  readonly spatial: M3Spring;
  readonly opacity: M3Spring;
  readonly cardRef: (node: NativeNode) => void;
  readonly onExternalContextMenu: (itemId: string) => void;
}): NativeChild {
  const { theme, backdropBlurEnabled } = useShellStore();
  useShellTheme(theme.data, backdropBlurEnabled);
  const scheme = useMotionScheme();
  return (
    <box inert={props.inert} class={shellPanelsStyles.popoverBleed}>
      <box
        ref={props.cardRef}
        testId="tray-overflow-card"
        data-theme-rev={String(theme.revision())}
        data-radius="card"
        class={cx(shellPanelsStyles.popoverFrame, styles.trayOverflowCard)}
        style={{
          ...panelMotionStyle(props.spatial(), props.position, false, {
            opacity: props.opacity(),
            reduced: scheme() === "reduced",
          }),
        }}
      >
        <box
          class={styles.trayOverflowContent}
          style={popoverContentMotionStyle(
            props.spatial(),
            props.opacity(),
            scheme() === "reduced",
          )}
        >
          <scroll class={styles.trayOverflowScroll}>
            <column class={styles.trayOverflowGrid}>
              <For each={props.rows} keyed={(row) => row.map((i) => i.id).join("|")}>
                {(row) => (
                  <row class={styles.trayOverflowRow}>
                    <For each={row()} keyed={(item) => item.id}>
                      {(item) => (
                        <TrayOverflowTile
                          item={item()}
                          overflowTarget={props.overflowTarget}
                          onExternalContextMenu={props.onExternalContextMenu}
                        />
                      )}
                    </For>
                  </row>
                )}
              </For>
            </column>
          </scroll>
        </box>
      </box>
    </box>
  );
}

function BarContextMenu(props: {
  readonly target: BarContextTarget;
  readonly vertical: boolean;
  readonly runFromMenu: (run: () => void) => void;
  readonly onSave: (monitorId: string) => void;
}) {
  const store = useShellStore();
  const editor = barEditor(store);
  const target = () => props.target;
  const item = createMemo(() => {
    const key = target().occurrenceKey;
    return key === null ? undefined : findOccurrence(editor.state().draft, key);
  });
  const action = () => barContextAction(target());
  function activate(run: () => void) {
    if (store.activeBarContext() !== target()) return;
    props.runFromMenu(run);
  }
  function saveEdit(edit: BarLayoutEdit) {
    const { monitorId } = target();
    const onSave = props.onSave;
    activate(() => {
      if (editor.apply(edit)) onSave(monitorId);
    });
  }
  return (
    <>
      <MenuButton
        testId="bar-context-customize"
        label="Customize bar…"
        icon="gridView"
        activate={() => {
          const { monitorId } = target();
          activate(() => {
            store.openLayoutEditor({ kind: "bar", monitorId });
          });
        }}
      />
      <MenuButton
        testId="bar-context-widgets-toggle"
        label="Show desktop widgets"
        toggle="checkmark"
        checked={store.desktopWidgetSettings().enabled}
        activate={() => {
          const next = !store.desktopWidgetSettings().enabled;
          activate(() => {
            void store.invokeHost("settings.patch", { desktop_widgets: { enabled: next } });
          });
        }}
      />
      <MenuButton
        testId="bar-context-widgets-customize"
        label="Customize desktop widgets…"
        icon="desktop"
        activate={() => {
          const { monitorId } = target();
          activate(() => {
            store.openLayoutEditor({ kind: "widgets", monitorId });
          });
        }}
      />
      <MenuButton
        testId="bar-context-insert-blank"
        label="Insert blank space after"
        icon={props.vertical ? "arrowsVertical" : "arrowsHorizontal"}
        activate={() => {
          const { zone } = target();
          const index = item()?.index;
          const insertion =
            index === undefined ? editor.state().draft.zones[zone].length : index + 1;
          saveEdit({
            kind: "place",
            item: { kind: "blank_spacer", width: 24 },
            zone,
            index: insertion,
          });
        }}
      />
      <Show when={item()}>
        {(selected) => (
          <>
            <box ariaHidden class={styles.separator} />
            <For each={BAR_ZONES} keyed={(zone) => zone}>
              {(zone) => (
                <MenuButton
                  testId={`bar-context-zone-${zone()}`}
                  label={zoneLabel(zone(), props.vertical)}
                  toggle="checkmark"
                  checked={selected().zone === zone()}
                  activate={() => {
                    const destination = zone();
                    const current = selected();
                    const edit =
                      current.zone === destination
                        ? undefined
                        : editForSlot(
                            editor.state().draft,
                            { key: current.occurrence.key },
                            { zone: destination, before: null },
                          );
                    if (edit) saveEdit(edit);
                  }}
                />
              )}
            </For>
          </>
        )}
      </Show>
      <Show when={action()}>
        {(secondary) => (
          <MenuButton
            testId="bar-context-secondary"
            label={secondary().label}
            activate={() => {
              const { run } = secondary();
              const { anchorRect } = target();
              activate(() => run(anchorRect));
            }}
          />
        )}
      </Show>
      <Show when={item()}>
        {(selected) => (
          <>
            <box ariaHidden class={styles.separator} />
            <MenuButton
              testId="bar-context-remove"
              label="Remove from bar"
              icon="trash"
              destructive
              activate={() => saveEdit({ kind: "remove", key: selected().occurrence.key })}
            />
          </>
        )}
      </Show>
    </>
  );
}

type ActiveBarPopup =
  | { readonly kind: "bar-context"; readonly key: string; readonly target: BarContextTarget }
  | {
      readonly kind: "tray-menu";
      readonly key: string;
      readonly target: TrayMenuTarget;
      readonly label: string;
      readonly menu: NonNullable<TrayItem["menu"]>;
    }
  | {
      readonly kind: "ime-menu";
      readonly key: string;
      readonly target: ImeMenuTarget;
    }
  | {
      readonly kind: "tray-overflow";
      readonly key: string;
      readonly target: TrayOverflowTarget;
    };

export function BarPopups(): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
  const [contextSaveMonitor, setContextSaveMonitor] = createSignal<string | null>(null);
  createEffect(
    () => ({ monitorId: contextSaveMonitor(), saving: editor.saving(), error: editor.error() }),
    ({ monitorId, saving, error }) => {
      if (monitorId === null || saving) return;
      setContextSaveMonitor(null);
      if (error) store.openLayoutEditor({ kind: "bar", monitorId });
    },
  );
  const {
    overlayKind,
    barPopupGrab,
    dismissBarPopupFromCompositor,
    activeBarContext,
    closeBarContext,
    activeTrayMenu,
    closeTrayMenu,
    activeTrayOverflow,
    closeTrayOverflow,
    tray,
    ime,
    activeImeMenu,
    closeImeMenu,
    settings,
    backdropBlurEnabled,
    sessionLock,
    invokePublic,
  } = store;
  const scheme = useMotionScheme();
  const lockActive = () => isSessionLockActive(sessionLock.data());
  const [instantExitNext, setInstantExitNext] = createSignal(false);
  const [collapsedSubmenuIds, setCollapsedSubmenuIds] = createSignal<ReadonlySet<number>>(
    new Set<number>(),
  );
  let preparedTrayItemId: string | null = null;
  let pendingMenuItemDispatch: Promise<void> | null = null;
  onCleanup(() => {
    preparedTrayItemId = null;
    pendingMenuItemDispatch = null;
  });
  createEffect(
    () => {
      if (lockActive()) return null;
      const target = activeTrayMenu();
      return target ? `${target.itemId}\0${target.parentSurface}` : null;
    },
    (key) => {
      setCollapsedSubmenuIds(new Set<number>());
      const nextTarget = untrack(() => (lockActive() ? null : activeTrayMenu()));
      const nextItemId = nextTarget?.itemId ?? null;
      if (preparedTrayItemId !== null && preparedTrayItemId !== nextItemId) {
        const closingId = preparedTrayItemId;
        preparedTrayItemId = null;
        const waitForMenuItem = pendingMenuItemDispatch;
        pendingMenuItemDispatch = null;
        const stillHasMenu = untrack(
          () =>
            tray
              .data()
              ?.items.some((candidate) => candidate.id === closingId && candidate.has_menu) ??
            false,
        );
        if (stillHasMenu) {
          if (waitForMenuItem) {
            void waitForMenuItem.finally(() => {
              if (preparedTrayItemId === closingId) return;
              void invokePublic("tray.close-menu", { id: closingId });
            });
          } else {
            void invokePublic("tray.close-menu", { id: closingId });
          }
        }
      }
      if (key === null || !nextTarget) return;
      const item = untrack(() =>
        tray.data()?.items.find((candidate) => candidate.id === nextTarget.itemId),
      );
      if (!item?.has_menu) return;
      preparedTrayItemId = item.id;
      const requestedId = item.id;
      void invokePublic("tray.prepare-menu", { id: requestedId }).finally(() => {
        queueMicrotask(() => {
          const currentTarget = untrack(activeTrayMenu);
          if (currentTarget?.itemId !== requestedId) return;
          const latest = untrack(() =>
            tray.data()?.items.find((candidate) => candidate.id === requestedId),
          );
          const rows = latest?.menu ? visibleTrayRows(latest.menu.root.children) : [];
          if (rows.length === 0) closeTrayMenu();
        });
      });
    },
  );
  const position = (): BarPosition => settings.data()?.bar.position ?? "top";
  const barStyle = (): BarStyle => settings.data()?.bar.style ?? "docked";
  const geometry = createMemo(() => resolvePopoverGeometry(position(), barStyle(), false));
  const showImeIndicator = createMemo(() =>
    Boolean(ime.data()?.available && ime.data()?.mode !== "disabled"),
  );
  const collapsedTrayItems = createMemo(() => {
    const deduped = (tray.data()?.items ?? []).filter(
      (item) => !(showImeIndicator() && isImeTrayItem(item)),
    );
    return partitionTrayItems(deduped, settings.data()?.bar.tray).collapsed;
  });
  createEffect(
    () => Boolean(activeTrayOverflow() && collapsedTrayItems().length === 0),
    (shouldClose) => {
      if (shouldClose) closeTrayOverflow();
    },
  );
  const overflowRows = createMemo(() => {
    const items = collapsedTrayItems();
    const rows: (readonly TrayItem[])[] = [];
    for (let i = 0; i < items.length; i += TRAY_OVERFLOW_MAX_COLS) {
      rows.push(items.slice(i, i + TRAY_OVERFLOW_MAX_COLS));
    }
    return rows;
  });
  const overflowWidth = createMemo(() => resolveTrayOverflowWidth(collapsedTrayItems().length));
  const activePopup = createMemo((): ActiveBarPopup | null => {
    if (lockActive()) return null;
    const context = activeBarContext();
    if (context)
      return {
        kind: "bar-context",
        target: context,
        key: JSON.stringify([
          "bar-context",
          context.monitorId,
          context.zone,
          context.occurrenceKey,
          context.anchorRect,
        ]),
      };
    const trayMenuTarget = activeTrayMenu();
    if (trayMenuTarget) {
      const item = tray.data()?.items.find((candidate) => candidate.id === trayMenuTarget.itemId);
      if (item?.menu && visibleTrayRows(item.menu.root.children).length > 0) {
        return {
          kind: "tray-menu",
          key: `tray-menu:${trayMenuTarget.itemId}:${trayMenuTarget.parentSurface}`,
          target: trayMenuTarget,
          label: item.title || item.id,
          menu: item.menu,
        };
      }
      return null;
    }
    const imeTarget = activeImeMenu();
    if (imeTarget) {
      return {
        kind: "ime-menu",
        key: `ime-menu:${imeTarget.parentSurface}`,
        target: imeTarget,
      };
    }
    const overflowTarget = activeTrayOverflow();
    if (overflowTarget && collapsedTrayItems().length > 0) {
      return {
        kind: "tray-overflow",
        key: `tray-overflow:${overflowTarget.parentSurface}`,
        target: overflowTarget,
      };
    }
    return null;
  });
  createEffect(
    () => activePopup() !== null,
    (isOpen) => {
      if (isOpen && instantExitNext()) setInstantExitNext(false);
    },
  );
  const presence = createRetainedPresence(activePopup, {
    scheme,
    enterRole: "defaultSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
    instantExit: () =>
      lockActive() || instantExitNext() || (overlayKind() !== null && activePopup() === null),
  });
  const mountedKey = createMemo(() => presence.value()?.key ?? null);
  const trayRows = createMemo(() => {
    const current = presence.value();
    return current?.kind === "tray-menu"
      ? visibleTrayRows(current.menu.root.children, collapsedSubmenuIds())
      : [];
  });
  const toggleTraySubmenu = (itemId: string, row: TrayMenuRow) => {
    const hasMenu =
      tray.data()?.items.some((candidate) => candidate.id === itemId && candidate.has_menu) ??
      false;
    if (row.expanded) {
      setCollapsedSubmenuIds((prev) => {
        const next = new Set(prev);
        next.add(row.node.id);
        return next;
      });
      if (hasMenu) {
        void invokePublic("tray.close-menu", { id: itemId, menu_id: row.node.id });
      }
      return;
    }
    setCollapsedSubmenuIds((prev) => {
      if (!prev.has(row.node.id)) return prev;
      const next = new Set(prev);
      next.delete(row.node.id);
      return next;
    });
    if (hasMenu) {
      void invokePublic("tray.prepare-menu", { id: itemId, menu_id: row.node.id });
    }
  };
  const trayWidth = createMemo(() =>
    resolveMenuWidth(
      trayRows().map((row) => ({
        label: row.node.label ?? "",
        depth: row.depth,
        submenu: row.submenu,
      })),
    ),
  );
  const imeWidth = createMemo(() => {
    const snapshot = ime.data();
    const labels = [
      ...(snapshot?.group_ims.map((im) => ({ label: im.label })) ?? []),
      ...(snapshot?.properties.map((prop) => ({ label: prop.label })) ?? []),
    ];
    return resolveMenuWidth(labels);
  });
  const handleExternalContextMenu = (itemId: string) => {
    setInstantExitNext(true);
    closeTrayOverflow();
    void invokePublic("tray.context-menu", { id: itemId });
  };

  return (
    <Show when={mountedKey()} keyed>
      {(_key) => {
        const entry = untrack(() => presence.value()!);
        const initialGrab = untrack(barPopupGrab);
        const [cardNode, setCardNode] = createSignal<NativeNode | null>(null);

        if (entry.kind === "bar-context") {
          const target = () => activeBarContext() ?? entry.target;
          const draft = () => editor.state().draft;
          const title = () => {
            const key = target().occurrenceKey;
            const occurrence = key === null ? undefined : findOccurrence(draft(), key)?.occurrence;
            return occurrence ? itemLabel(occurrence.item, draft()) : "Bar";
          };
          return (
            <PopupSurface
              name="bar-context"
              parent={entry.target.parentSurface}
              anchorRect={entry.target.anchorRect}
              width={Math.max(
                244,
                resolveMenuWidth([{ label: barContextAction(entry.target)?.label ?? "" }]),
              )}
              height="auto"
              minHeight={48}
              maxHeight={MENU_MAX_HEIGHT}
              geometryInsets={POPOVER_SHADOW_INSETS}
              inputRegion={cardNode() ? [cardNode()!] : []}
              placement={geometry().placement}
              offset={geometry().offset}
              grab={initialGrab}
              blurRegion={backdropBlurEnabled() && cardNode() ? [cardNode()!] : "none"}
              onDismiss={() => {
                presence.dismissInstant();
                dismissBarPopupFromCompositor("bar-context");
              }}
            >
              <PopupContent
                label="Bar context menu"
                header={title()}
                cardTestId="bar-context-card"
                position={position()}
                inert={!presence.present()}
                spatial={presence.progress}
                opacity={presence.opacity}
                cardRef={setCardNode}
                onDismiss={closeBarContext}
              >
                <BarContextMenu
                  target={target()}
                  vertical={position() !== "top"}
                  onSave={setContextSaveMonitor}
                  runFromMenu={(run) => {
                    // Flush so a replacement bar overlay (tray/IME menu) is committed before closing bar-context.
                    flush(run);
                    closeBarContext();
                  }}
                />
              </PopupContent>
            </PopupSurface>
          );
        }

        if (entry.kind === "tray-menu") {
          const currentLabel = () => {
            const current = presence.value();
            return current?.kind === "tray-menu" ? current.label : entry.label;
          };
          return (
            <PopupSurface
              name="tray-menu"
              parent={entry.target.parentSurface}
              anchorRect={entry.target.anchorRect}
              width={trayWidth()}
              height="auto"
              minHeight={48}
              maxHeight={MENU_MAX_HEIGHT}
              geometryInsets={POPOVER_SHADOW_INSETS}
              inputRegion={cardNode() ? [cardNode()!] : []}
              placement={geometry().placement}
              offset={geometry().offset}
              grab={initialGrab}
              blurRegion={backdropBlurEnabled() && cardNode() ? [cardNode()!] : "none"}
              onDismiss={() => {
                presence.dismissInstant();
                dismissBarPopupFromCompositor("tray");
              }}
            >
              <PopupContent
                label={currentLabel()}
                header={currentLabel()}
                cardTestId="tray-menu-card"
                position={position()}
                inert={!presence.present()}
                spatial={presence.progress}
                opacity={presence.opacity}
                cardRef={setCardNode}
                onDismiss={closeTrayMenu}
              >
                <For each={trayRows()} keyed={(row) => row.node.id}>
                  {(row) => (
                    <Show
                      when={!row().node.separator}
                      fallback={<box ariaHidden class={styles.separator} />}
                    >
                      <MenuButton
                        testId={`tray-menu-item-${row().node.id}`}
                        label={row().node.label ?? ""}
                        depth={row().depth}
                        disabled={!row().enabled}
                        toggle={row().node.toggle_type}
                        checked={row().node.toggle_state === 1}
                        submenu={row().submenu}
                        expanded={row().expanded}
                        activate={() => {
                          if (row().submenu) {
                            toggleTraySubmenu(entry.target.itemId, row());
                            return;
                          }
                          const itemId = entry.target.itemId;
                          const menuId = row().node.id;
                          const tokenPromise = mintActivationToken();
                          pendingMenuItemDispatch = tokenPromise.then((token) =>
                            invokePublic(
                              "tray.menu-item",
                              withActivationToken({ id: itemId, menu_id: menuId }, token),
                            ).then(() => {}),
                          );
                          closeTrayMenu();
                        }}
                      />
                    </Show>
                  )}
                </For>
              </PopupContent>
            </PopupSurface>
          );
        }

        if (entry.kind === "ime-menu") {
          return (
            <PopupSurface
              name="ime-menu"
              parent={entry.target.parentSurface}
              anchorRect={entry.target.anchorRect}
              width={imeWidth()}
              height="auto"
              minHeight={48}
              maxHeight={MENU_MAX_HEIGHT}
              geometryInsets={POPOVER_SHADOW_INSETS}
              inputRegion={cardNode() ? [cardNode()!] : []}
              placement={geometry().placement}
              offset={geometry().offset}
              grab={initialGrab}
              blurRegion={backdropBlurEnabled() && cardNode() ? [cardNode()!] : "none"}
              onDismiss={() => {
                presence.dismissInstant();
                dismissBarPopupFromCompositor("ime");
              }}
            >
              <PopupContent
                label="Input method"
                header="Input method"
                cardTestId="ime-menu-card"
                position={position()}
                inert={!presence.present()}
                spatial={presence.progress}
                opacity={presence.opacity}
                cardRef={setCardNode}
                onDismiss={closeImeMenu}
              >
                <For each={ime.data()?.group_ims} keyed={(im) => im.unique_name}>
                  {(im) => {
                    const isActive = () => im().unique_name === ime.data()?.active_im?.unique_name;
                    return (
                      <MenuButton
                        testId={`ime-im-${im().unique_name}`}
                        label={im().label}
                        toggle="radio"
                        checked={isActive()}
                        active={isActive()}
                        activate={() => {
                          void invokePublic("ime.set-im", { unique_name: im().unique_name });
                          closeImeMenu();
                        }}
                      />
                    );
                  }}
                </For>
                <Show
                  when={
                    (ime.data()?.group_ims.length ?? 0) > 0 &&
                    (ime.data()?.properties.length ?? 0) > 0
                  }
                >
                  <box ariaHidden class={styles.separator} />
                </Show>
                <For each={ime.data()?.properties} keyed={(prop) => prop.key}>
                  {(prop) => (
                    <MenuButton
                      testId={`ime-prop-${prop().key}`}
                      label={prop().label}
                      activate={() => {
                        void invokePublic("ime.trigger-property", { key: prop().key });
                        closeImeMenu();
                      }}
                    />
                  )}
                </For>
              </PopupContent>
            </PopupSurface>
          );
        }

        return (
          <PopupSurface
            name="tray-overflow"
            parent={entry.target.parentSurface}
            anchorRect={entry.target.anchorRect}
            width={overflowWidth()}
            height="auto"
            minHeight={50}
            maxHeight={TRAY_OVERFLOW_MAX_HEIGHT}
            geometryInsets={POPOVER_SHADOW_INSETS}
            inputRegion={cardNode() ? [cardNode()!] : []}
            placement={geometry().placement}
            offset={geometry().offset}
            grab={initialGrab}
            blurRegion={backdropBlurEnabled() && cardNode() ? [cardNode()!] : "none"}
            onDismiss={() => {
              presence.dismissInstant();
              dismissBarPopupFromCompositor("tray-overflow");
            }}
          >
            <TrayOverflowCard
              overflowTarget={entry.target}
              rows={overflowRows()}
              position={position()}
              inert={!presence.present()}
              spatial={presence.progress}
              opacity={presence.opacity}
              cardRef={setCardNode}
              onExternalContextMenu={handleExternalContextMenu}
            />
          </PopupSurface>
        );
      }}
    </Show>
  );
}
