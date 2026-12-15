import { shellThemeRootAttrs } from "../theme.ts";
import { desktopBentoColumns, migrateLegacyDesktopWidgets } from "../bento/grid.ts";
import { DesktopBento } from "./desktop-widgets/DesktopBento.tsx";
import {
  cx,
  For,
  Match,
  MotionConfig,
  Show,
  Switch,
  createMemo,
  createSignal,
  getBackgroundBlurSupported,
  getWindowRect,
  onCleanup,
  untrack,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeNode,
  type NativePointerDownEvent,
  type NativePointerEvent,
} from "@hewel/zgui";
import { ShellLayerSurface } from "@z-shell/sdk/zgui";
import {
  effectiveWidgetLayout,
  findWidgetCell,
  widgetColumnSpan,
  type DesktopWidgetId,
  type DesktopWidgetsSettings,
  type WidgetPlacement,
} from "../desktop-widget-layout.ts";
import { useShellStore } from "../store.ts";
import {
  buildDockItems,
  formatSurfaceName,
  isSessionLockActive,
  resolveBarLayout,
  resolveMonitorLogicalSize,
  type BarAnchorBox,
  type BentoTilePlacement,
  type ResolvedBarLayout,
} from "../topics.ts";
import { AiQuota, useDesktopQuota, type DesktopQuota } from "./desktop-widgets/AiQuota.tsx";
import { CalendarAgenda } from "./desktop-widgets/CalendarAgenda.tsx";
import { ClockWeather } from "./desktop-widgets/ClockWeather.tsx";
import { EditTile, EditToolbar } from "./desktop-widgets/EditToolbar.tsx";
import { KeepAwake } from "./desktop-widgets/KeepAwake.tsx";
import { NowPlaying } from "./desktop-widgets/NowPlaying.tsx";
import { QuickTasks } from "./desktop-widgets/QuickTasks.tsx";
import { SystemTelemetry } from "./desktop-widgets/SystemTelemetry.tsx";
import { WIDGETS } from "./desktop-widgets/catalog.ts";
import { createWidgetEditor } from "./desktop-widgets/editor.ts";
import {
  resolveWidgetDropTarget,
  resolveWidgetGrid,
  widgetGuideRects,
  type WidgetDropTarget,
  type WidgetGrid,
} from "./desktop-widgets/geometry.ts";
import { createQuickTasks, type QuickTasksModel } from "./desktop-widgets/quick-tasks.ts";
import styles from "./DesktopWidgetsLayer.module.css";

interface OutputView {
  readonly monitor: Monitor;
  readonly size: { readonly width: number; readonly height: number };
  readonly bar: ResolvedBarLayout;
  readonly dock: boolean;
  readonly editing: boolean;
  readonly grid: WidgetGrid;
  readonly bento?: readonly BentoTilePlacement[];
}

interface ActiveWidgetDrag {
  readonly id: DesktopWidgetId;
  readonly span: 1 | 2;
  readonly target: WidgetDropTarget | null;
  readonly cancel: () => void;
}

const WIDGET_DRAG_THRESHOLD_PX = 4;

function sameDropTarget(a: WidgetDropTarget | null, b: WidgetDropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return (
    a.cell.side === b.cell.side &&
    a.cell.row === b.cell.row &&
    a.cell.col === b.cell.col &&
    (a.kind !== "swap" || (b.kind === "swap" && a.otherId === b.otherId))
  );
}

function useTileRegions() {
  const [nodes, setNodes] = createSignal<readonly NativeNode[]>([]);
  return {
    nodes,
    track(node: NativeNode) {
      setNodes((previous) => [...previous, node]);
      return () => setNodes((previous) => previous.filter((other) => other !== node));
    },
  };
}

function WidgetTile(props: {
  readonly placement: WidgetPlacement;
  readonly rect: BarAnchorBox;
  readonly material: DesktopWidgetsSettings["material"];
  readonly active: boolean;
  readonly editing: boolean;
  readonly dragging: boolean;
  readonly dragDisabled?: boolean;
  readonly onDragMove?:
    | ((
        placement: WidgetPlacement,
        center: { readonly x: number; readonly y: number },
        cancel: () => void,
      ) => void)
    | undefined;
  readonly onDragEnd?: ((commit: boolean) => void) | undefined;
  readonly track: (node: NativeNode) => () => void;
  readonly children: NativeChild;
}) {
  const [dragRect, setDragRect] = createSignal<BarAnchorBox>();
  const rect = () => dragRect() ?? props.rect;
  let tileNode: NativeNode | undefined;
  let untrackRegion: (() => void) | undefined;
  let pointer: {
    readonly pointerId: string;
    readonly startX: number;
    readonly startY: number;
    readonly originRect: BarAnchorBox;
    dragging: boolean;
  } | null = null;

  const cancelDrag = () => {
    pointer = null;
    setDragRect(undefined);
  };

  onCleanup(() => {
    if (pointer?.dragging) props.onDragEnd?.(false);
    untrackRegion?.();
  });

  const handlePointerDown = (event: NativePointerDownEvent) => {
    if (!props.editing || props.dragDisabled || event.button !== "primary") return;
    pointer = {
      pointerId: event.pointerId,
      startX: event.position.x,
      startY: event.position.y,
      originRect: (tileNode && getWindowRect(tileNode)) || props.rect,
      dragging: false,
    };
    event.capturePointer();
  };

  const handlePointerMove = (event: NativePointerEvent) => {
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    const dx = event.position.x - pointer.startX;
    const dy = event.position.y - pointer.startY;
    if (!pointer.dragging) {
      if (Math.hypot(dx, dy) < WIDGET_DRAG_THRESHOLD_PX) return;
      pointer.dragging = true;
    }
    const { x, y, width, height } = pointer.originRect;
    setDragRect({ x: x + dx, y: y + dy, width, height });
    props.onDragMove?.(
      props.placement,
      { x: x + dx + width / 2, y: y + dy + height / 2 },
      cancelDrag,
    );
  };

  const finishPointer = (event: NativePointerEvent, commit: boolean) => {
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    const wasDragging = pointer.dragging;
    event.releasePointer();
    cancelDrag();
    if (wasDragging) props.onDragEnd?.(commit);
  };

  return (
    // Keep recording the placed frame during drag, but do not spring until release.
    <MotionConfig reducedMotion={dragRect() ? true : undefined}>
      <box
        ref={(node) => {
          tileNode = node;
          untrackRegion = props.track(node);
        }}
        layout="position"
        role="group"
        ariaLabel={WIDGETS[props.placement.id].label}
        testId={`widget-${props.placement.id}`}
        class={cx("zs-widget-tile", styles.tile)}
        data-widget-id={props.placement.id}
        data-material={props.material}
        data-active={props.active ? "true" : null}
        data-editing={props.editing ? "true" : null}
        data-dragging={props.dragging ? "true" : null}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => finishPointer(event, true)}
        onPointerCancel={(event) => finishPointer(event, false)}
        style={{
          left: `${rect().x}px`,
          top: `${rect().y}px`,
          width: `${rect().width}px`,
          height: `${rect().height}px`,
        }}
      >
        {props.children}
      </box>
    </MotionConfig>
  );
}

function OutputWidgets(props: {
  readonly view: Accessor<OutputView>;
  readonly quota: DesktopQuota;
  readonly tasks: QuickTasksModel;
  readonly editing: boolean;
}) {
  const store = useShellStore();
  // The two layer roles have separate owners; changing roles unmounts this surface.
  const editor = untrack(() => props.editing) ? createWidgetEditor(store) : undefined;
  const settings = editor?.settings ?? store.desktopWidgetSettings;
  const connector = () => props.view().monitor.name;
  const items = createMemo(() => effectiveWidgetLayout(settings(), connector()));
  const geometry = createMemo(() => {
    const { size, bar, dock, grid } = props.view();
    return editor ? resolveWidgetGrid(items(), size, bar, dock, true) : grid;
  });
  const fitted = createMemo(() => geometry().tiles.filter((tile) => tile.rect !== undefined));
  const overflow = createMemo(() =>
    geometry()
      .tiles.filter((tile) => !tile.rect)
      .map((tile) => tile.placement),
  );
  const locked = () => isSessionLockActive(store.sessionLock.data());
  const frosted = () =>
    settings().material === "frosted" &&
    store.backdropBlurEnabled() &&
    getBackgroundBlurSupported();
  const material = () =>
    settings().material === "minimal" ? "minimal" : frosted() ? "frosted" : "tonal";
  const [taskFocus, setTaskFocus] = createSignal(false);
  const [toolbar, setToolbar] = createSignal<NativeNode>();
  const [drawer, setDrawer] = createSignal<NativeNode>();
  const [activeDrag, setActiveDrag] = createSignal<ActiveWidgetDrag | null>(null);
  const tileRegions = useTileRegions();
  const guideRects = createMemo(() => {
    const drag = activeDrag();
    return drag ? widgetGuideRects(geometry().metrics, drag.span) : [];
  });
  const inputRegion = createMemo(() => {
    if (locked()) return [];
    const nodes = tileRegions.nodes();
    const controls = toolbar();
    const panel = drawer();
    if (!controls && !panel) return nodes;
    const region = [...nodes];
    if (controls) region.push(controls);
    if (panel) region.push(panel);
    return region;
  });
  const done = () => {
    if (editor && !editor.saving() && !editor.failed()) store.finishLayoutEdit();
  };

  const handleDragMove = (
    placement: WidgetPlacement,
    center: { readonly x: number; readonly y: number },
    cancel: () => void,
  ) => {
    const target = resolveWidgetDropTarget(items(), placement, center, geometry().metrics);
    setActiveDrag((previous) => {
      if (previous && previous.id === placement.id && sameDropTarget(previous.target, target)) {
        return previous;
      }
      return {
        id: placement.id,
        span: widgetColumnSpan(placement.id),
        target,
        cancel,
      };
    });
  };

  const handleDragEnd = (commit: boolean) => {
    const current = activeDrag();
    setActiveDrag(null);
    if (!commit || !editor || !current?.target) return;
    const { target, id } = current;
    if (target.kind === "place") {
      void editor.apply({
        kind: "place",
        connector: connector(),
        placement: { ...target.cell, id },
      });
    } else if (target.kind === "swap") {
      void editor.apply({
        kind: "swap",
        connector: connector(),
        first: { ...target.cell, id },
        second: { ...target.otherCell, id: target.otherId },
      });
    }
  };

  return (
    <ShellLayerSurface
      namespace="z-shell-widgets"
      name={formatSurfaceName(props.editing ? "widgets-edit" : "widgets", props.view().monitor.id)}
      output={props.view().monitor.id}
      layer={props.editing ? "top" : "bottom"}
      anchor={["top", "bottom", "left", "right"]}
      width={props.view().size.width}
      height={props.view().size.height}
      exclusiveZone={-1}
      keyboard={props.editing || (!locked() && taskFocus()) ? "on-demand" : "none"}
      inputRegion={inputRegion()}
      blurRegion={!props.view().bento && frosted() ? tileRegions.nodes() : "none"}
    >
      <box
        {...shellThemeRootAttrs(store.theme.data(), store.backdropBlurEnabled())}
        class={cx("zs-widgets-layer", styles.root)}
        onKeyDown={(event) => {
          if (!props.editing || event.key !== "Escape") return;
          const current = activeDrag();
          if (current) {
            event.stopPropagation();
            current.cancel();
            setActiveDrag(null);
            return;
          }
          done();
        }}
      >
        <Show when={editor && activeDrag()}>
          <For each={guideRects()}>
            {(rect) => (
              <box
                ariaHidden
                class={styles.gridGuide}
                style={{
                  left: `${rect.x}px`,
                  top: `${rect.y}px`,
                  width: `${rect.width}px`,
                  height: `${rect.height}px`,
                }}
              />
            )}
          </For>
          <Show when={activeDrag()?.target}>
            {(target) => {
              const label = () => {
                const current = target();
                if (current.kind === "swap") return `Swap with ${WIDGETS[current.otherId].label}`;
                if (current.kind === "blocked") return "Slot occupied";
                if (current.kind === "place") return "Drop here";
                return "";
              };
              return (
                <box
                  ariaHidden
                  testId="widget-drop-preview"
                  data-mode={target().kind}
                  class={styles.dropPreview}
                  style={{
                    left: `${target().rect.x}px`,
                    top: `${target().rect.y}px`,
                    width: `${target().rect.width}px`,
                    height: `${target().rect.height}px`,
                  }}
                >
                  <Show when={label().length > 0}>
                    <text class={styles.dropLabel}>{label()}</text>
                  </Show>
                </box>
              );
            }}
          </Show>
        </Show>
        <Show when={props.view().bento}>
          {(tiles) => (
            <DesktopBento
              tiles={tiles()}
              metrics={geometry().metrics}
              quota={props.quota}
              tasks={props.tasks}
              track={tileRegions.track}
            />
          )}
        </Show>
        <For each={fitted()} keyed={(tile) => tile.placement.id}>
          {(tile) => {
            const id = untrack(tile).placement.id;
            return (
              <WidgetTile
                placement={tile().placement}
                rect={tile().rect!}
                material={material()}
                active={
                  !props.editing && id === "keep-awake" && store.idle.data()?.caffeine === true
                }
                editing={props.editing}
                dragging={activeDrag()?.id === id}
                dragDisabled={editor?.saving() ?? false}
                onDragMove={editor ? handleDragMove : undefined}
                onDragEnd={editor ? handleDragEnd : undefined}
                track={tileRegions.track}
              >
                {editor ? (
                  <EditTile
                    connector={connector()}
                    item={tile().placement}
                    items={items()}
                    saving={editor.saving()}
                    onEdit={(edit) => void editor.apply(edit)}
                  />
                ) : (
                  <Switch>
                    <Match when={id === "clock-weather"}>
                      <ClockWeather />
                    </Match>
                    <Match when={id === "now-playing"}>
                      <NowPlaying />
                    </Match>
                    <Match when={id === "system-telemetry"}>
                      <SystemTelemetry />
                    </Match>
                    <Match when={id === "ai-quota"}>
                      <AiQuota quota={props.quota} />
                    </Match>
                    <Match when={id === "keep-awake"}>
                      <KeepAwake />
                    </Match>
                    <Match when={id === "calendar-agenda"}>
                      <CalendarAgenda />
                    </Match>
                    <Match when={id === "quick-tasks"}>
                      <QuickTasks
                        model={props.tasks}
                        locked={locked()}
                        onFocusChange={setTaskFocus}
                      />
                    </Match>
                  </Switch>
                )}
              </WidgetTile>
            );
          }}
        </For>
        {editor && (
          <box
            class={styles.footer}
            style={{
              left: `${geometry().footer.x}px`,
              width: `${geometry().footer.width}px`,
              bottom: `${geometry().footer.bottom}px`,
            }}
          >
            <EditToolbar
              items={items()}
              overflow={overflow()}
              material={settings().material}
              connector={connector()}
              enabled={settings().enabled}
              saving={editor.saving()}
              failed={editor.failed()}
              compact={geometry().footer.compact}
              drawerHeight={geometry().footer.drawerHeight}
              trackToolbar={setToolbar}
              trackDrawer={setDrawer}
              onAdd={(id) => {
                const preferred =
                  id === "system-telemetry" || id === "calendar-agenda" || id === "quick-tasks"
                    ? "right"
                    : "left";
                const cell = findWidgetCell(items(), id, preferred);
                if (cell)
                  void editor.apply({
                    kind: "place",
                    connector: connector(),
                    placement: { ...cell, id },
                  });
              }}
              onEdit={(edit) => void editor.apply(edit)}
              onDismissError={editor.dismiss}
              onDone={done}
            />
          </box>
        )}
      </box>
    </ShellLayerSurface>
  );
}

export function DesktopWidgetsLayer() {
  const store = useShellStore();
  const dock = createMemo(() => {
    if (store.settings.data()?.bar.dock_enabled === false) return false;
    const apps = store.apps.data();
    const entries = buildDockItems(
      apps?.pinned_apps ?? [],
      store.windows.data()?.windows ?? [],
      apps?.apps,
    );
    return entries.pinned.length + entries.runningOnly.length > 0;
  });
  const views = createMemo<readonly OutputView[]>(() => {
    const settings = store.desktopWidgetSettings();
    const edit = store.editSession();
    const target =
      edit?.kind === "widgets" && !isSessionLockActive(store.sessionLock.data())
        ? edit.monitorId
        : undefined;
    if (!settings.enabled && target === undefined) return [];
    const bar = store.settings.data()?.bar;
    const widgets = store.settings.data()?.desktop_widgets;
    const outputs = store.outputs.data();
    return store
      .monitors()
      .filter((monitor) => settings.enabled || monitor.id === target)
      .map((monitor) => {
        const logical = resolveMonitorLogicalSize(monitor, outputs);
        const size = { width: Math.round(logical.width), height: Math.round(logical.height) };
        const rail = resolveBarLayout(bar, monitor, outputs);
        const editing = monitor.id === target;
        const hasDock = dock();
        const items = effectiveWidgetLayout(settings, monitor.name);
        const useBento = !editing && widgets?.layout_mode === "bento";
        const grid = resolveWidgetGrid(useBento ? [] : items, size, rail, hasDock, editing);
        const bento = useBento
          ? (widgets.outputs?.[monitor.name]?.bento_items ??
            (widgets.bento_items?.length
              ? widgets.bento_items
              : migrateLegacyDesktopWidgets(
                  items,
                  desktopBentoColumns(grid.metrics.right - grid.metrics.left),
                )))
          : undefined;
        return {
          monitor,
          size,
          bar: rail,
          dock: hasDock,
          editing,
          ...(bento ? { bento } : {}),
          grid,
        };
      });
  });
  const needed = createMemo(() => {
    let quota = false;
    let tasks = false;
    for (const view of views()) {
      if (view.editing) continue;
      for (const tile of view.bento ?? []) {
        if (tile.content === "ai-quota") quota = true;
        if (tile.content === "quick-tasks") tasks = true;
      }
      for (const { placement, rect } of view.grid.tiles) {
        if (!rect) continue;
        if (placement.id === "ai-quota") quota = true;
        if (placement.id === "quick-tasks") tasks = true;
      }
      if (quota && tasks) break;
    }
    return { quota, tasks };
  });
  const quota = useDesktopQuota(store, () => needed().quota);
  const tasks = createQuickTasks(store, () => needed().tasks);
  return (
    <For each={views()} keyed={(view) => view.monitor.id}>
      {(view) => (
        <Show
          when={view().editing}
          fallback={<OutputWidgets view={view} quota={quota} tasks={tasks} editing={false} />}
        >
          <OutputWidgets view={view} quota={quota} tasks={tasks} editing />
        </Show>
      )}
    </For>
  );
}
