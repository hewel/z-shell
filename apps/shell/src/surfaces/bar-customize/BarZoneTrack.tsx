import {
  Button,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  getWindowRect,
  onCleanup,
  untrack,
  type ButtonProps,
  type NativeChild,
  type NativeContextMenuEvent,
  type NativeNode,
  type NativePointerDownEvent,
  type NativePointerEvent,
  type NativeWindowRect,
} from "@hewel/zgui";
import type { BarItemOccurrence, BarLayoutItem, BarZone } from "../../bar-items.ts";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import { BAR_DRAG_THRESHOLD_PX, barDragBridge, type MonitorPoint } from "./drag.ts";
import { barEditor } from "./editor.ts";
import { itemIcon, itemIdentity, itemLabel, zoneLabel, type Slot } from "./model.ts";
import styles from "../StatusBar.module.css";

export interface SecondaryBarAction {
  readonly label: string;
  readonly run: (anchorRect: NativeWindowRect) => void;
}
export type OpenContext = (
  event: NativePointerDownEvent | NativeContextMenuEvent,
  action?: SecondaryBarAction,
) => void;

export function contextHandlers(
  open: OpenContext,
): Pick<ButtonProps, "onPointerDown" | "onContextMenu"> {
  const handle: OpenContext = (event) => {
    event.preventDefault();
    event.stopPropagation();
    open(event);
  };
  return {
    onPointerDown: (event) => {
      if (event.button === "secondary") handle(event);
    },
    onContextMenu: handle,
  };
}

export interface BarTrackGroup {
  readonly key: string;
  readonly kind: "system" | "legacy-divider" | "item";
  readonly items: readonly BarItemOccurrence[];
  readonly spaced: boolean;
}

function occurrenceMountKey(occurrence: BarItemOccurrence): string {
  const { item } = occurrence;
  // Builtins and plugins are unique per bar; keep their mounted instances alive across draft renumbering.
  return item.kind === "builtin" || item.kind === "plugin"
    ? `${item.kind}:${itemIdentity(item)}`
    : `${occurrence.key}:${item.kind}`;
}

function groupMountKey(group: BarTrackGroup): string {
  return group.kind === "item" && group.items[0]
    ? `item:${occurrenceMountKey(group.items[0])}`
    : group.key;
}

interface PendingBarPointer {
  readonly pointerId: string;
  readonly startX: number;
  readonly startY: number;
  dragging: boolean;
}

export function BarZoneTrack(props: {
  readonly monitorId: string;
  readonly zone: BarZone;
  readonly vertical: boolean;
  readonly editing: boolean;
  readonly barOrigin: () => MonitorPoint;
  readonly groups: readonly BarTrackGroup[];
  readonly centerFills: boolean;
  readonly isLive: (occurrence: BarItemOccurrence) => boolean;
  readonly open: (
    event: NativePointerDownEvent | NativeContextMenuEvent,
    zone: BarZone,
    key: string | null,
    action?: SecondaryBarAction,
  ) => void;
  readonly render: (
    item: BarLayoutItem,
    open: OpenContext,
    joinedAfter: () => boolean,
  ) => NativeChild;
  readonly renderSystem: (items: NativeChild, hasIme: () => boolean) => NativeChild;
  readonly renderLegacyDivider: () => NativeChild;
  readonly hover: Slot | null;
  readonly draggingKey: string | null;
  readonly registerZone: (zone: BarZone, node: NativeNode) => () => void;
  readonly registerItem: (zone: BarZone, key: string, node: NativeNode) => () => void;
}): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
  const dragBridge = barDragBridge(store);
  const vertical = () => (props.vertical ? "true" : "false");
  const label = () => zoneLabel(props.zone, props.vertical);

  let cleanupZone: (() => void) | undefined;
  onCleanup(() => cleanupZone?.());

  function InsertionSlot(slotProps: { readonly before: string | null }) {
    const target = (): Slot => ({ zone: props.zone, before: slotProps.before });
    const active = () => {
      const current = props.hover ?? (editor.selection() ? editor.slot() : null);
      return current?.zone === props.zone && current.before === slotProps.before;
    };
    return (
      <box
        testId={`bar-edit-slot-${props.zone}-${slotProps.before ?? "end"}`}
        data-vertical={vertical()}
        data-active={active() ? "true" : null}
        data-dragging={props.hover ? "true" : null}
        class={styles.insertionSlot}
        onClick={(event) => {
          event.stopPropagation();
          editor.place(target());
        }}
      >
        <box ariaHidden class={styles.insertionCaret} />
      </box>
    );
  }

  function Item(itemProps: {
    readonly occurrence: BarItemOccurrence;
    readonly spaced: boolean;
    readonly joinedAfter: boolean;
  }) {
    const occurrence = () => itemProps.occurrence;
    const item = () => occurrence().item;
    const key = () => occurrence().key;
    const name = () => itemLabel(item(), editor.state().draft);
    const blankWidth = () => {
      const current = item();
      return current.kind === "blank_spacer" ? current.width : 0;
    };

    const live = createMemo(() => props.isLive(occurrence()));
    const isPrimitive = () => item().kind !== "builtin" && item().kind !== "plugin";
    const shrinkable = () => {
      const current = item();
      return (
        !props.vertical &&
        current.kind === "builtin" &&
        (current.id === "active_window" || current.id === "media")
      );
    };
    const selected = () => {
      const current = editor.selection();
      return props.editing && current !== null && "key" in current && current.key === key();
    };
    const dragging = () => props.draggingKey === key();
    const open: OpenContext = (event, action) => props.open(event, props.zone, key(), action);
    const joinedAfter = () => itemProps.joinedAfter;
    const pick = () => editor.setSelection({ key: key() });

    const [itemNode, setItemNode] = createSignal<NativeNode>();
    let pointer: PendingBarPointer | null = null;
    let suppressClick = false;
    createEffect(
      () => ({ zone: props.zone, key: key(), editing: props.editing, node: itemNode() }),
      ({ zone, key, editing, node }) => {
        if (!editing || !node) return;
        return props.registerItem(zone, key, node);
      },
    );
    onCleanup(() => {
      if (pointer?.dragging) dragBridge.cancelDrag();
      pointer = null;
    });

    const toMonitorPoint = (event: NativePointerEvent): MonitorPoint => {
      const origin = props.barOrigin();
      return { x: event.position.x + origin.x, y: event.position.y + origin.y };
    };

    const suppressNextClick = () => {
      suppressClick = true;
      void Promise.resolve().then(() => {
        suppressClick = false;
      });
    };

    const handlePointerDown = (event: NativePointerDownEvent) => {
      if (!props.editing || event.button !== "primary") return;
      event.stopPropagation();
      suppressClick = false;
      pointer = {
        pointerId: event.pointerId,
        startX: event.position.x,
        startY: event.position.y,
        dragging: false,
      };
      event.capturePointer();
    };

    const handlePointerMove = (event: NativePointerEvent) => {
      if (!pointer || pointer.pointerId !== event.pointerId) return;
      if (!props.editing) {
        if (pointer.dragging) dragBridge.cancelDrag();
        pointer = null;
        event.releasePointer();
        return;
      }
      if (!pointer.dragging) {
        const dx = event.position.x - pointer.startX;
        const dy = event.position.y - pointer.startY;
        if (Math.hypot(dx, dy) < BAR_DRAG_THRESHOLD_PX) return;
        pointer.dragging = true;
        suppressNextClick();
        pick();
        dragBridge.beginDrag({
          monitorId: props.monitorId,
          source: "bar",
          selection: { key: key() },
          label: name(),
          icon: itemIcon(item(), props.vertical),
          pointer: toMonitorPoint(event),
        });
        return;
      }
      dragBridge.updateDrag(toMonitorPoint(event));
    };

    const finishPointer = (event: NativePointerEvent, commit: boolean) => {
      if (!pointer || pointer.pointerId !== event.pointerId) return;
      const wasDragging = pointer.dragging;
      pointer = null;
      event.releasePointer();
      if (!wasDragging) {
        if (commit) {
          suppressNextClick();
          pick();
        }
        return;
      }
      suppressNextClick();
      if (!commit) {
        dragBridge.cancelDrag();
        return;
      }
      const completed = dragBridge.finishDrag();
      if (!completed?.target) return;
      if (completed.target.kind === "remove") {
        editor.apply({ kind: "remove", key: key() });
      } else {
        editor.place(completed.target.slot, { key: key() });
      }
    };

    const context = untrack(() => {
      const handlers = contextHandlers(open);
      return item().kind === "plugin"
        ? {
            onPointerDownCapture: handlers.onPointerDown ?? null,
            onContextMenuCapture: handlers.onContextMenu ?? null,
          }
        : handlers;
    });

    const stopEditControlPointerDown = (event: NativePointerDownEvent) => {
      if (event.button === "primary") event.stopPropagation();
    };

    return (
      <box
        ref={setItemNode}
        testId={`bar-item-${key()}-${item().kind}`}
        data-vertical={vertical()}
        data-spaced={itemProps.spaced && !props.editing ? "true" : null}
        data-kind={item().kind}
        data-shrink={shrinkable() ? "true" : null}
        data-editing={props.editing ? "true" : null}
        data-live={live() && !isPrimitive() ? "true" : null}
        data-selected={selected() ? "true" : null}
        data-dragging={dragging() ? "true" : null}
        class={styles.trackItem}
        {...context}
        onPointerDown={(event) => {
          if (event.button === "secondary") {
            if ("onPointerDown" in context && context.onPointerDown) context.onPointerDown(event);
            return;
          }
          handlePointerDown(event);
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => finishPointer(event, true)}
        onPointerCancel={(event) => finishPointer(event, false)}
        onClick={(event) => {
          if (!props.editing) return;
          event.stopPropagation();
          if (suppressClick) {
            suppressClick = false;
            return;
          }
          pick();
        }}
      >
        <Show when={props.editing}>
          <row class={styles.editChrome} data-vertical={vertical()}>
            <Button
              tabIndex={-1}
              ariaLabel={`Move ${name()}`}
              testId={`bar-edit-grip-${key()}`}
              class={styles.editButton}
              onClick={(event) => {
                event.stopPropagation();
                if (suppressClick) {
                  suppressClick = false;
                  return;
                }
                pick();
              }}
            >
              <ShellIcon name={props.vertical ? "gripHorizontal" : "gripVertical"} size={10} />
            </Button>
            <Show when={blankWidth() > 0}>
              <Button
                tabIndex={-1}
                testId={`bar-edit-width-${key()}`}
                ariaLabel={`${name()}; cycle width`}
                class={styles.editBlank}
                onPointerDown={stopEditControlPointerDown}
                onClick={(event) => {
                  event.stopPropagation();
                  editor.apply({ kind: "cycle_width", key: key() });
                }}
              >
                <Show when={!props.vertical}>
                  <ShellIcon name="arrowsHorizontal" size={11} />
                </Show>
                <text data-tabular="true">
                  {blankWidth()}
                  {props.vertical ? "" : "px"}
                </text>
              </Button>
            </Show>
            <Show when={blankWidth() === 0 && (!live() || isPrimitive())}>
              <Button
                tabIndex={-1}
                ariaLabel={`Select ${name()}`}
                class={styles.editPlaceholder}
                onClick={(event) => {
                  event.stopPropagation();
                  if (suppressClick) {
                    suppressClick = false;
                    return;
                  }
                  pick();
                }}
              >
                <ShellIcon name={itemIcon(item(), props.vertical)} size={14} />
                <Show when={!props.vertical}>
                  <text>{name()}</text>
                </Show>
              </Button>
            </Show>
            <Button
              tabIndex={-1}
              ariaLabel={`Remove ${name()}`}
              testId={`bar-edit-remove-${key()}`}
              class={styles.editButton}
              onPointerDown={stopEditControlPointerDown}
              onClick={(event) => {
                event.stopPropagation();
                editor.apply({ kind: "remove", key: key() });
              }}
            >
              <ShellIcon name="close" size={11} />
            </Button>
          </row>
        </Show>
        <Show when={!props.editing && blankWidth() > 0}>
          <box
            ariaHidden
            testId={`bar-blank-${key()}`}
            class={styles.blankSpacer}
            style={
              props.vertical ? { height: `${blankWidth()}px` } : { width: `${blankWidth()}px` }
            }
          />
        </Show>
        <Show when={!props.editing && item().kind === "separator"}>
          <box
            ariaHidden
            testId={`bar-separator-${key()}`}
            data-vertical={vertical()}
            class={styles.layoutSeparator}
          />
        </Show>
        <Show when={live() && !isPrimitive()}>
          <box
            inert={props.editing}
            data-editing={props.editing ? "true" : null}
            class={styles.liveModule}
          >
            {untrack(() => props.render(item(), open, joinedAfter))}
          </box>
        </Show>
      </box>
    );
  }

  return (
    <box
      ref={(node) => {
        cleanupZone?.();
        cleanupZone = props.registerZone(props.zone, node);
      }}
      testId={`bar-zone-${props.zone}`}
      data-vertical={vertical()}
      data-align={props.zone === "right" ? "end" : props.zone === "center" ? "center" : "start"}
      data-fill={props.zone !== "center" || props.centerFills ? "true" : null}
      data-editing={props.editing ? "true" : null}
      data-active={
        props.editing && (props.hover ?? editor.slot()).zone === props.zone ? "true" : null
      }
      class={styles.group}
      {...contextHandlers((event) => props.open(event, props.zone, null))}
      onClick={() => {
        if (props.editing) editor.place({ zone: props.zone, before: null });
      }}
    >
      <Show when={props.editing}>
        <text ariaHidden class={styles.zoneTag}>
          {label()[0]}
        </text>
      </Show>
      <For each={props.groups} keyed={groupMountKey}>
        {(group) => {
          const kind = untrack(() => group().kind);
          if (kind === "legacy-divider") {
            return (
              <box data-spaced="true" data-vertical={vertical()} class={styles.trackItem}>
                {props.renderLegacyDivider()}
              </box>
            );
          }
          const members = () => (
            <For each={group().items} keyed={occurrenceMountKey}>
              {(occurrence, index) => (
                <Item
                  occurrence={occurrence()}
                  spaced={group().kind === "item" && group().spaced}
                  joinedAfter={group().kind === "system" && index() < group().items.length - 1}
                />
              )}
            </For>
          );
          if (kind === "system") {
            return (
              <box
                data-spaced={group().spaced ? "true" : null}
                data-vertical={vertical()}
                class={styles.trackItem}
              >
                {props.renderSystem(members(), () => {
                  const item = group().items[0]?.item;
                  return item?.kind === "builtin" && item.id === "ime";
                })}
              </box>
            );
          }
          return (
            <>
              <Show when={props.editing}>
                <InsertionSlot before={group().key} />
              </Show>
              {members()}
            </>
          );
        }}
      </For>
      <Show when={props.editing}>
        <InsertionSlot before={null} />
      </Show>
    </box>
  );
}

/** Empty-zone menus anchor at the press rather than at the far edge of a growing zone. */
export function contextRect(
  event: NativePointerDownEvent | NativeContextMenuEvent,
  empty: boolean,
): NativeWindowRect {
  if (!empty) {
    const rect = getWindowRect(event.currentTarget);
    if (rect) return rect;
  }
  return { x: event.position.x, y: event.position.y, width: 1, height: 1 };
}
