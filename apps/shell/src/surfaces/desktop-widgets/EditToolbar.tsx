import {
  cx,
  For,
  Show,
  Transition,
  createSignal,
  focus,
  type NativeNode,
  type NativePointerDownEvent,
} from "@hewel/zgui";
import {
  M3Button,
  M3Collapsible,
  M3IconButton,
  M3Motion,
  M3SegmentedControl,
  M3Switch,
} from "@z-shell/sdk/primitives";
import {
  widgetColumnSpan,
  type DesktopWidgetEdit,
  type DesktopWidgetId,
  type DesktopWidgetMaterial,
  type WidgetPlacement,
} from "../../desktop-widget-layout.ts";
import { ShellIcon } from "../../icons.tsx";
import { M3_DURATIONS } from "../../motion.ts";
import { AddWidgetPicker } from "./AddWidgetPicker.tsx";
import { WIDGETS } from "./catalog.ts";
import { nextWidgetSlot, type WidgetMove } from "./geometry.ts";
import styles from "./Editor.module.css";

const materials = [
  { id: "tonal", label: "Tonal", testId: "widget-material-tonal" },
  { id: "frosted", label: "Frosted", testId: "widget-material-frosted" },
  { id: "minimal", label: "Minimal", testId: "widget-material-minimal" },
] as const;

export function EditTile(props: {
  readonly item: WidgetPlacement;
  readonly items: readonly WidgetPlacement[];
  readonly saving: boolean;
  readonly overflow?: boolean;
  readonly onEdit: (edit: DesktopWidgetEdit) => void;
  readonly connector: string;
}) {
  const id = () => props.item.id;
  const name = () => WIDGETS[id()].label;
  const move = (direction: WidgetMove) => {
    const cell = nextWidgetSlot(props.items, props.item, direction);
    if (cell)
      props.onEdit({ kind: "place", connector: props.connector, placement: { ...cell, id: id() } });
  };
  const previous = () => nextWidgetSlot(props.items, props.item, "previous");
  const next = () => nextWidgetSlot(props.items, props.item, "next");
  const cluster = () => nextWidgetSlot(props.items, props.item, "cluster");
  const stopDrag = (event: NativePointerDownEvent) => {
    if (event.button === "primary") event.stopPropagation();
  };
  return (
    <column
      layout={props.overflow ? "position" : false}
      class={props.overflow ? styles.overflowTile : styles.tile}
    >
      <row class={styles.tileHeader}>
        <Show when={!props.overflow}>
          <ShellIcon
            name="gripVertical"
            size={14}
            color="var(--widget-muted, var(--color-on-surface-variant))"
          />
        </Show>
        <ShellIcon
          name={WIDGETS[id()].icon}
          size={16}
          color="var(--widget-accent, var(--color-primary))"
        />
        <text class={styles.tileName}>{name()}</text>
        <box onPointerDown={stopDrag}>
          <M3IconButton
            size="sm"
            variant="standard"
            ariaLabel={`Remove ${name()}`}
            testId={`widget-remove-${id()}`}
            disabled={props.saving}
            onClick={() => props.onEdit({ kind: "remove", connector: props.connector, id: id() })}
          >
            <ShellIcon name="close" size={16} />
          </M3IconButton>
        </box>
      </row>
      <text class={styles.note} data-tabular="true">
        {props.overflow ? "" : "Drag to move · "}
        {props.item.side === "left" ? "Left" : "Right"} · Row {props.item.row + 1}
        {widgetColumnSpan(id()) === 1 ? ` · Col ${props.item.col + 1}` : ""}
      </text>
      <Show when={props.overflow}>
        <text class={styles.warning}>Doesn't fit</text>
      </Show>
      <row class={styles.moveButtons} onPointerDown={stopDrag}>
        <M3IconButton
          size="sm"
          variant="outlined"
          ariaLabel={`Move ${name()} to previous slot`}
          testId={`widget-previous-${id()}`}
          disabled={props.saving || !previous()}
          onClick={() => move("previous")}
        >
          <ShellIcon name="chevronLeft" size={16} />
        </M3IconButton>
        <M3IconButton
          size="sm"
          variant="outlined"
          ariaLabel={`Move ${name()} to next slot`}
          testId={`widget-next-${id()}`}
          disabled={props.saving || !next()}
          onClick={() => move("next")}
        >
          <ShellIcon name="chevronRight" size={16} />
        </M3IconButton>
        <M3IconButton
          size="sm"
          variant="outlined"
          ariaLabel={`Move ${name()} to ${props.item.side === "left" ? "right" : "left"} cluster`}
          testId={`widget-cluster-${id()}`}
          disabled={props.saving || !cluster()}
          onClick={() => move("cluster")}
        >
          <ShellIcon name="swap" size={16} />
        </M3IconButton>
      </row>
    </column>
  );
}

export function EditToolbar(props: {
  readonly items: readonly WidgetPlacement[];
  readonly overflow: readonly WidgetPlacement[];
  readonly material: DesktopWidgetMaterial;
  readonly connector: string;
  readonly enabled: boolean;
  readonly saving: boolean;
  readonly failed: DesktopWidgetEdit | undefined;
  readonly compact: boolean;
  readonly drawerHeight: number;
  readonly trackToolbar: (node: NativeNode) => void;
  readonly trackDrawer: (node: NativeNode) => void;
  readonly onAdd: (id: DesktopWidgetId) => void;
  readonly onEdit: (edit: DesktopWidgetEdit) => void;
  readonly onDismissError: () => void;
  readonly onDone: () => void;
}) {
  const [drawer, setDrawer] = createSignal<"add" | "overflow">("add");
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  let addTrigger: NativeNode | undefined;
  let overflowTrigger: NativeNode | undefined;
  const close = () => {
    const trigger = drawer() === "add" ? addTrigger : overflowTrigger;
    setDrawerOpen(false);
    if (trigger) focus(trigger);
  };
  const toggle = (panel: "add" | "overflow") => {
    if (drawerOpen() && drawer() === panel) close();
    else {
      setDrawer(panel);
      setDrawerOpen(true);
    }
  };
  const material = () => (
    <M3SegmentedControl
      compact
      class={styles.material}
      options={materials}
      value={props.material}
      ariaLabel="Widget material"
      onChange={(value) => {
        if (!props.saving) props.onEdit({ kind: "material", material: value });
      }}
    />
  );
  return (
    <M3Motion role="fastSpatial">
      <column
        class={cx("zs-widget-editor", styles.editor)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !drawerOpen()) return;
          event.stopPropagation();
          close();
        }}
      >
        <column layout="position" ref={props.trackDrawer} class={styles.drawerRegion}>
          <M3Collapsible open={drawerOpen() || props.failed !== undefined}>
            <scroll class={styles.drawer} style={{ maxHeight: `${props.drawerHeight}px` }}>
              <Show when={props.failed}>
                {(failed) => (
                  <column class={styles.drawerContent}>
                    <text role="status" class={styles.warning}>
                      Couldn’t save widget changes.
                    </text>
                    <row class={styles.moveButtons}>
                      <M3Button
                        size="sm"
                        variant="neutral-tonal"
                        onClick={() => props.onEdit(failed())}
                      >
                        <text>Retry</text>
                      </M3Button>
                      <M3Button size="sm" variant="neutral-tonal" onClick={props.onDismissError}>
                        <text>Discard</text>
                      </M3Button>
                    </row>
                  </column>
                )}
              </Show>
              <Transition
                value={drawerOpen() || !props.failed ? drawer() : null}
                mode="fade-through"
                duration={M3_DURATIONS.short4}
                layout="position"
              >
                {(view) =>
                  view === "add" ? (
                    <AddWidgetPicker
                      items={props.items}
                      saving={props.saving}
                      onAdd={(id) => {
                        props.onAdd(id);
                        close();
                      }}
                    />
                  ) : view === "overflow" ? (
                    <column class={styles.drawerContent}>
                      <text class={styles.heading} role="heading">
                        Widgets that don’t fit
                      </text>
                      <Show
                        when={props.overflow.length > 0}
                        fallback={<text class={styles.note}>All widgets now fit.</text>}
                      >
                        <For each={props.overflow} keyed={(item) => item.id}>
                          {(item) => (
                            <EditTile
                              overflow
                              connector={props.connector}
                              items={props.items}
                              item={item()}
                              saving={props.saving}
                              onEdit={props.onEdit}
                            />
                          )}
                        </For>
                      </Show>
                    </column>
                  ) : null
                }
              </Transition>
            </scroll>
          </M3Collapsible>
        </column>
        <column
          layout
          ref={props.trackToolbar}
          class={styles.toolbar}
          testId="widget-edit-toolbar"
          data-compact={props.compact ? "true" : null}
        >
          <row class={styles.toolbarRow}>
            <M3Button
              size="sm"
              variant="accent-tonal"
              testId="widget-editor-add"
              ref={(node) => {
                addTrigger = node;
              }}
              selected={drawerOpen() && drawer() === "add"}
              onClick={() => toggle("add")}
            >
              <ShellIcon name="add" size={15} color="currentColor" />
              <text>Add widget</text>
            </M3Button>
            <Show when={!props.compact}>{material()}</Show>
            <row class={styles.visibilityInline}>
              <text class={styles.snap}>{props.enabled ? "Visible" : "Hidden"}</text>
              <M3Switch
                ariaLabel="Show widgets on desktop"
                testId="widget-editor-enabled"
                checked={props.enabled}
                disabled={props.saving}
                onToggle={() => props.onEdit({ kind: "enabled", enabled: !props.enabled })}
              />
            </row>
            <text class={styles.snap} data-tabular="true">
              16px snap
            </text>
            <Show when={props.overflow.length > 0 || (drawerOpen() && drawer() === "overflow")}>
              <M3IconButton
                size="sm"
                variant="standard"
                ref={(node) => {
                  overflowTrigger = node;
                }}
                ariaLabel={`${props.overflow.length} widgets don’t fit`}
                testId="widget-editor-overflow"
                selected={drawerOpen() && drawer() === "overflow"}
                onClick={() => toggle("overflow")}
              >
                <ShellIcon name="gridView" size={16} />
              </M3IconButton>
            </Show>
            <M3Button
              size="sm"
              variant="filled"
              testId="widget-editor-done"
              disabled={props.saving || props.failed !== undefined}
              onClick={props.onDone}
            >
              <ShellIcon name="check" size={15} color="currentColor" />
              <text>Done</text>
            </M3Button>
          </row>
          <Show when={props.compact}>{material()}</Show>
        </column>
      </column>
    </M3Motion>
  );
}
