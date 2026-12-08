import {
  Button,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  getWindowRect,
  onCleanup,
  type Monitor,
  type NativeChild,
  type NativeNode,
  type NativePointerDownEvent,
  type NativePointerEvent,
} from "@hewel/zgui";
import { M3Button, M3IconButton, M3SegmentedControl, M3Switch } from "@z-shell/sdk/primitives";
import { ShellLayerSurface } from "@z-shell/sdk/zgui";
import { BAR_BUILTINS, BAR_ZONES, type BarLayoutItem } from "../bar-items.ts";
import { ShellIcon } from "../icons.tsx";
import { POPOVER_SHADOW_INSETS } from "../panels/ShellPanels.tsx";
import { useShellStore } from "../store.ts";
import { useShellTheme } from "../theme.ts";
import {
  BAR_PLUGIN_ZONES,
  barPluginOutputMatches,
  formatSurfaceName,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  type BarPosition,
  type BarStyle,
} from "../topics.ts";
import { BAR_DRAG_THRESHOLD_PX, barDragBridge } from "./bar-customize/drag.ts";
import { barEditor } from "./bar-customize/editor.ts";
import {
  BUILTIN_DESCRIPTORS,
  SPACERS,
  findOccurrence,
  itemIcon,
  itemIdentity,
  itemLabel,
  placedItem,
  zoneLabel,
} from "./bar-customize/model.ts";
import styles from "./BarCustomizeOverlay.module.css";

const BAR_STYLES = [
  { id: "floating", label: "Floating", testId: "bar-customize-floating" },
  { id: "docked", label: "Docked", testId: "bar-customize-docked" },
] as const satisfies readonly { id: BarStyle; label: string; testId: string }[];
const EDGES = [
  { id: "top", label: "Top", testId: "bar-customize-top" },
  { id: "left", label: "Left", testId: "bar-customize-left" },
  { id: "right", label: "Right", testId: "bar-customize-right" },
] as const satisfies readonly { id: BarPosition; label: string; testId: string }[];

function PaletteTile(props: {
  readonly monitorId: string;
  readonly testId: string;
  readonly item: BarLayoutItem;
  readonly label: string;
  readonly detail: string;
  readonly disabled?: boolean;
}) {
  const store = useShellStore();
  const editor = barEditor(store);
  const dragBridge = barDragBridge(store);
  const draft = () => editor.state().draft;
  const placed = createMemo(() => placedItem(draft(), props.item));
  const selected = () => {
    const selection = editor.selection();
    return (
      !!selection &&
      ("key" in selection
        ? placed()?.key === selection.key
        : itemIdentity(selection.item) === itemIdentity(props.item))
    );
  };
  let pointer: {
    readonly pointerId: string;
    readonly startX: number;
    readonly startY: number;
    dragging: boolean;
  } | null = null;
  let suppressClick = false;
  onCleanup(() => {
    if (pointer?.dragging) dragBridge.cancelDrag();
    pointer = null;
  });

  const selectTile = () => {
    const occurrence = placed();
    editor.setSelection(occurrence ? { key: occurrence.key } : { item: props.item });
  };
  const suppressNextClick = () => {
    suppressClick = true;
    void Promise.resolve().then(() => {
      suppressClick = false;
    });
  };

  const handlePointerDown = (event: NativePointerDownEvent) => {
    if (props.disabled || event.button !== "primary") return;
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
    if (!pointer.dragging) {
      const dx = event.position.x - pointer.startX;
      const dy = event.position.y - pointer.startY;
      if (Math.hypot(dx, dy) < BAR_DRAG_THRESHOLD_PX) return;
      pointer.dragging = true;
      suppressNextClick();
      const occurrence = placed();
      const selection = occurrence ? { key: occurrence.key } : { item: props.item };
      editor.setSelection(selection);
      dragBridge.beginDrag({
        monitorId: props.monitorId,
        source: "palette",
        selection,
        label: props.label,
        icon: itemIcon(props.item, false),
        pointer: event.position,
      });
      return;
    }
    dragBridge.updateDrag(event.position);
  };

  const finishPointer = (event: NativePointerEvent, commit: boolean) => {
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    const wasDragging = pointer.dragging;
    pointer = null;
    event.releasePointer();
    if (!wasDragging) {
      if (commit) {
        suppressNextClick();
        selectTile();
      }
      return;
    }
    suppressNextClick();
    if (!commit) {
      dragBridge.cancelDrag();
      return;
    }
    const completed = dragBridge.finishDrag();
    if (completed?.target?.kind === "slot") {
      editor.place(completed.target.slot, completed.selection);
    }
  };

  return (
    <Button
      testId={props.testId}
      ariaLabel={`${props.label}, ${props.detail}`}
      selected={selected()}
      disabled={props.disabled ?? false}
      data-selected={selected() ? "true" : null}
      class={styles.paletteTile}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishPointer(event, true)}
      onPointerCancel={(event) => finishPointer(event, false)}
      onClick={() => {
        if (suppressClick) {
          suppressClick = false;
          return;
        }
        selectTile();
      }}
    >
      <row
        data-press-visual="compact"
        class={styles.sample}
        data-spacer={
          props.item.kind === "blank_spacer" || props.item.kind === "flex_spacer" ? "true" : null
        }
      >
        <Show
          when={props.item.kind === "separator"}
          fallback={<ShellIcon name={itemIcon(props.item, false)} size={15} />}
        >
          <box ariaHidden class={styles.separatorSample} />
        </Show>
        <Show when={props.item.kind === "blank_spacer"}>
          <text data-tabular="true">24px</text>
        </Show>
      </row>
      <text class={styles.tileLabel}>{props.label}</text>
      <text class={styles.detail}>{props.detail}</text>
    </Button>
  );
}

function PlacementControls() {
  const editor = barEditor(useShellStore());
  const draft = () => editor.state().draft;
  const vertical = () => editor.state().settings.position !== "top";
  const selected = createMemo(() => {
    const selection = editor.selection();
    if (!selection) return undefined;
    return "key" in selection
      ? findOccurrence(draft(), selection.key)?.occurrence.item
      : selection.item;
  });
  const range = createMemo(() => {
    const target = editor.slot();
    const items = draft().zones[target.zone];
    const index =
      target.before === null ? items.length : items.findIndex(({ key }) => key === target.before);
    return { items, index: index === -1 ? items.length : index };
  });
  const origin = createMemo(() => {
    const selected = editor.selection();
    return selected && "key" in selected ? findOccurrence(draft(), selected.key) : undefined;
  });
  function stepSlot(by: -1 | 1) {
    const { items, index } = range();
    const next = index + by;
    if (next >= 0 && next <= items.length)
      editor.setSlot({ zone: editor.slot().zone, before: items[next]?.key ?? null });
  }
  function shift(by: -1 | 1) {
    const from = origin();
    if (!from) return;
    editor.apply({
      kind: "move",
      key: from.occurrence.key,
      zone: from.zone,
      index: from.index + by,
    });
  }
  return (
    <column class={styles.placement}>
      <row class={styles.placementRow}>
        <text class={styles.tileLabel}>
          {selected() ? itemLabel(selected()!, draft()) : "Select an item to place or move"}
        </text>
        <M3SegmentedControl
          compact
          ariaLabel="Placement zone"
          options={BAR_ZONES.map((zone) => ({
            id: zone,
            label: zoneLabel(zone, vertical()),
            testId: `bar-customize-zone-${zone}`,
          }))}
          value={editor.slot().zone}
          onChange={(zone) => {
            if (zone !== editor.slot().zone) editor.setSlot({ zone, before: null });
          }}
        />
      </row>
      <row class={styles.placementRow}>
        <row class={styles.actions}>
          <M3IconButton
            size="sm"
            ariaLabel="Previous insertion point"
            testId="bar-customize-slot-previous"
            disabled={range().index === 0}
            onClick={() => stepSlot(-1)}
          >
            <ShellIcon name="chevronLeft" size={15} />
          </M3IconButton>
          <text class={styles.detail}>
            {range().index === range().items.length
              ? "At end"
              : `Before ${itemLabel(range().items[range().index]!.item, draft())}`}
          </text>
          <M3IconButton
            size="sm"
            ariaLabel="Next insertion point"
            testId="bar-customize-slot-next"
            disabled={range().index === range().items.length}
            onClick={() => stepSlot(1)}
          >
            <ShellIcon name="chevronRight" size={15} />
          </M3IconButton>
        </row>
        <M3Button
          size="sm"
          variant="filled"
          testId="bar-customize-place"
          disabled={!selected()}
          onClick={() => editor.place(editor.slot())}
        >
          <text>{origin() ? "Move here" : "Place here"}</text>
        </M3Button>
      </row>
      <row class={styles.placedList}>
        <For each={draft().zones[editor.slot().zone]} keyed={(occurrence) => occurrence.key}>
          {(occurrence) => (
            <Button
              ariaLabel={`Select ${itemLabel(occurrence().item, draft())}`}
              testId={`bar-customize-pick-${occurrence().key}`}
              selected={origin()?.occurrence.key === occurrence().key}
              data-selected={origin()?.occurrence.key === occurrence().key ? "true" : null}
              class={styles.occurrence}
              onClick={() => editor.setSelection({ key: occurrence().key })}
            >
              <text>{itemLabel(occurrence().item, draft())}</text>
            </Button>
          )}
        </For>
      </row>
      <Show when={origin()}>
        {(from) => (
          <row class={styles.actions}>
            <M3Button
              size="sm"
              variant="text"
              testId="bar-customize-earlier"
              disabled={from().index === 0}
              onClick={() => shift(-1)}
            >
              <text>Move earlier</text>
            </M3Button>
            <M3Button
              size="sm"
              variant="text"
              testId="bar-customize-later"
              disabled={from().index === draft().zones[from().zone].length - 1}
              onClick={() => shift(1)}
            >
              <text>Move later</text>
            </M3Button>
            <Show when={from().occurrence.item.kind === "blank_spacer"}>
              <M3Button
                size="sm"
                variant="text"
                testId="bar-customize-cycle"
                onClick={() => editor.apply({ kind: "cycle_width", key: from().occurrence.key })}
              >
                <text>Cycle width</text>
              </M3Button>
            </Show>
            <M3Button
              size="sm"
              variant="text"
              testId="bar-customize-remove"
              onClick={() => editor.apply({ kind: "remove", key: from().occurrence.key })}
            >
              <text>Remove</text>
            </M3Button>
          </row>
        )}
      </Show>
    </column>
  );
}

function CustomizePalette(props: { readonly monitor: Monitor }): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
  const dragBridge = barDragBridge(store);
  useShellTheme(store.theme.data, store.backdropBlurEnabled);
  const [card, setCard] = createSignal<NativeNode | undefined>(undefined);
  const settings = () => editor.state().settings;
  const draft = () => editor.state().draft;
  const monitorSize = createMemo(() => {
    const logical = resolveMonitorLogicalSize(props.monitor, store.outputs.data());
    return { width: Math.round(logical.width), height: Math.round(logical.height) };
  });
  const geometry = createMemo(() => {
    const size = monitorSize();
    const layout = resolveBarLayout(settings(), props.monitor, store.outputs.data());
    const insets = POPOVER_SHADOW_INSETS;
    const top = layout.isVertical ? 0 : layout.exclusiveZone;
    const rail = layout.isVertical ? layout.exclusiveZone : 0;
    const width = Math.min(1040, Math.max(1, size.width - rail - insets.left - insets.right));
    const height = Math.min(726, Math.max(1, size.height - top - insets.top - insets.bottom));
    const left = layout.position === "left" ? rail : 0;
    return {
      width: width + insets.left + insets.right,
      height: height + insets.top + insets.bottom,
      top: Math.max(0, top + Math.floor((size.height - top - height) / 2) - insets.top),
      left: Math.max(0, left + Math.floor((size.width - rail - width) / 2) - insets.left),
    };
  });
  createEffect(card, (node) => {
    if (!node) return;
    return dragBridge.registerPalette(props.monitor.id, () => getWindowRect(node));
  });
  onCleanup(() => {
    if (dragBridge.activeDrag()?.monitorId === props.monitor.id) dragBridge.cancelDrag();
  });
  const activeDrag = () => {
    const current = dragBridge.activeDrag();
    return current?.monitorId === props.monitor.id ? current : null;
  };
  const vertical = () => settings().position !== "top";
  const plugins = createMemo(() => BAR_PLUGIN_ZONES.flatMap((zone) => draft().plugins[zone]));
  const blocked = () => editor.saving() || editor.error() !== null;
  const done = () => {
    if (!blocked()) store.finishLayoutEdit();
  };
  return (
    <ShellLayerSurface
      namespace="z-shell-overlay"
      name={formatSurfaceName("bar-customize", props.monitor.id)}
      output={props.monitor.id}
      layer="overlay"
      anchor={["top", "bottom", "left", "right"]}
      width={monitorSize().width}
      height={monitorSize().height}
      margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
      exclusiveZone={-1}
      keyboard="on-demand"
      inputRegion={card() ? [card()!] : []}
      blurRegion="none"
    >
      <box class={styles.canvas}>
        <box
          class={styles.bleed}
          style={{
            left: `${geometry().left}px`,
            top: `${geometry().top}px`,
            width: `${geometry().width}px`,
            height: `${geometry().height}px`,
            padding: `${POPOVER_SHADOW_INSETS.top}px ${POPOVER_SHADOW_INSETS.right}px ${POPOVER_SHADOW_INSETS.bottom}px ${POPOVER_SHADOW_INSETS.left}px`,
          }}
        >
          <column
            ref={setCard}
            testId="bar-customize-card"
            data-drop-remove={activeDrag()?.target?.kind === "remove" ? "true" : null}
            class={styles.panel}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              if (dragBridge.activeDrag()) dragBridge.cancelDrag();
              else if (editor.selection()) editor.clearSelection();
              else done();
            }}
          >
            <row class={styles.header}>
              <column class={styles.headingBlock}>
                <text role="heading" class={styles.heading}>
                  Customize bar
                </text>
                <text class={styles.detail}>
                  Drag items directly onto the bar to place or reorder, or drag off onto this panel
                  to remove.
                </text>
              </column>
              <M3SegmentedControl
                compact
                ariaLabel="Bar style"
                style={{ width: "174px" }}
                options={BAR_STYLES}
                value={settings().style ?? "docked"}
                onChange={(style) => editor.patch({ style })}
              />
              <M3SegmentedControl
                compact
                ariaLabel="Bar edge"
                style={{ width: "208px" }}
                options={EDGES}
                value={settings().position}
                onChange={(position) => editor.patch({ position })}
              />
            </row>
            <scroll class={styles.scroll}>
              <column class={styles.body}>
                <text role="heading" class={styles.section}>
                  Spacers &amp; built-in modules
                </text>
                <box class={styles.grid}>
                  <For each={SPACERS} keyed={({ item }) => item.kind}>
                    {(spacer) => (
                      <PaletteTile
                        monitorId={props.monitor.id}
                        testId={`bar-customize-add-${spacer().item.kind}`}
                        item={spacer().item}
                        label={
                          spacer().item.kind === "blank_spacer"
                            ? "Blank space"
                            : itemLabel(spacer().item, draft())
                        }
                        detail={spacer().detail}
                      />
                    )}
                  </For>
                </box>
                <box class={styles.grid}>
                  <For each={BAR_BUILTINS} keyed={(id) => id}>
                    {(id) => {
                      const item = () => ({ kind: "builtin", id: id() }) as const;
                      return (
                        <PaletteTile
                          monitorId={props.monitor.id}
                          testId={`bar-customize-add-${id()}`}
                          item={item()}
                          label={BUILTIN_DESCRIPTORS[id()][0]}
                          detail={placedItem(draft(), item()) ? "In use" : "Available"}
                        />
                      );
                    }}
                  </For>
                </box>
                <column class={styles.pluginSection}>
                  <text role="heading" class={styles.section}>
                    Plugin bar widgets
                  </text>
                  <Show
                    when={plugins().length > 0}
                    fallback={<text class={styles.detail}>No plugin widgets or saved rules.</text>}
                  >
                    <box class={styles.grid}>
                      <For each={plugins()} keyed={(row) => row.key}>
                        {(row) => {
                          const item = (): BarLayoutItem => {
                            const { entry, output, instance } = row();
                            return {
                              kind: "plugin",
                              entry,
                              instance,
                              ...(output === undefined ? {} : { output }),
                            };
                          };
                          return (
                            <PaletteTile
                              monitorId={props.monitor.id}
                              testId={`bar-customize-plugin-${row().key}`}
                              item={item()}
                              label={row().title ?? row().entry}
                              detail={
                                row().zone === "hidden"
                                  ? "Hidden"
                                  : row().mounted
                                    ? `In use · ${row().entry}`
                                    : "Not mounted"
                              }
                              disabled={
                                !row().mounted ||
                                !barPluginOutputMatches(row().output, props.monitor)
                              }
                            />
                          );
                        }}
                      </For>
                    </box>
                  </Show>
                </column>
              </column>
            </scroll>
            <PlacementControls />
            <Show when={editor.error()}>
              {(message) => (
                <row class={styles.error}>
                  <text role="alert">Could not save bar changes: {message()}</text>
                  <Show when={editor.canRetry()}>
                    <M3Button
                      size="sm"
                      variant="neutral-tonal"
                      testId="bar-customize-retry"
                      onClick={editor.retry}
                    >
                      <text>Retry</text>
                    </M3Button>
                  </Show>
                  <M3Button
                    size="sm"
                    variant="text"
                    testId="bar-customize-discard"
                    onClick={editor.discard}
                  >
                    <text>{editor.canRetry() ? "Discard unsaved changes" : "Dismiss"}</text>
                  </M3Button>
                </row>
              )}
            </Show>
            <row class={styles.footer}>
              <row class={styles.actions}>
                <M3Switch
                  ariaLabel="Workspace numbers"
                  checked={settings().workspace_numbers !== false}
                  onToggle={() =>
                    editor.patch({ workspace_numbers: settings().workspace_numbers === false })
                  }
                />
                <text class={styles.detail}>Workspace numbers</text>
              </row>
              <row class={styles.actions}>
                <M3Switch
                  ariaLabel="24-hour clock"
                  checked={settings().clock_24h}
                  onToggle={() => editor.patch({ clock_24h: !settings().clock_24h })}
                />
                <text class={styles.detail}>24-hour clock</text>
              </row>
              <row class={styles.actions}>
                <M3Switch
                  ariaLabel="Bottom dock"
                  checked={settings().dock_enabled}
                  onToggle={() => editor.patch({ dock_enabled: !settings().dock_enabled })}
                />
                <text class={styles.detail}>Bottom dock</text>
              </row>
              <text class={styles.detail} data-tabular="true">
                Gaps {settings().gaps}px
              </text>
            </row>
            <row class={styles.footerActions}>
              <text class={styles.detail}>
                {editor.saving() ? "Saving…" : "Restore defaults keeps plugin and tray rules."}
              </text>
              <M3Button
                size="sm"
                variant="neutral-tonal"
                testId="bar-customize-restore"
                onClick={editor.reset}
              >
                <ShellIcon name="restore" size={14} />
                <text>Restore defaults</text>
              </M3Button>
              <M3Button
                size="sm"
                variant="filled"
                testId="bar-customize-done"
                disabled={blocked()}
                onClick={done}
              >
                <ShellIcon name="check" size={14} color="currentColor" />
                <text>Done</text>
              </M3Button>
            </row>
          </column>
        </box>
        <Show when={activeDrag()}>
          {(drag) => {
            const target = () => drag().target;
            const hint = () => {
              const current = target();
              if (!current) return "Drag to bar";
              if (current.kind === "remove") return "Drop to remove";
              return `Drop in ${zoneLabel(current.slot.zone, vertical())}`;
            };
            const ghostLeft = () =>
              Math.max(8, Math.min(monitorSize().width - 210, Math.round(drag().pointer.x + 16)));
            const ghostTop = () =>
              Math.max(8, Math.min(monitorSize().height - 46, Math.round(drag().pointer.y - 18)));
            return (
              <row
                ariaHidden
                testId="bar-drag-ghost"
                data-mode={
                  target()?.kind === "remove"
                    ? "remove"
                    : target()?.kind === "slot"
                      ? "place"
                      : "idle"
                }
                class={styles.dragGhost}
                style={{ left: `${ghostLeft()}px`, top: `${ghostTop()}px` }}
              >
                <ShellIcon name={drag().icon} size={15} color="currentColor" />
                <text class={styles.dragGhostLabel}>{drag().label}</text>
                <text class={styles.dragGhostHint}>{hint()}</text>
              </row>
            );
          }}
        </Show>
      </box>
    </ShellLayerSurface>
  );
}

export function BarCustomizeOverlay(): NativeChild {
  const store = useShellStore();
  const monitorId = () => {
    const session = store.editSession();
    return session?.kind === "bar" ? session.monitorId : undefined;
  };
  return (
    <Show when={monitorId()} keyed>
      {(id) => (
        <Show when={store.monitors().find((monitor) => monitor.id === id)}>
          {(monitor) => <CustomizePalette monitor={monitor()} />}
        </Show>
      )}
    </Show>
  );
}
