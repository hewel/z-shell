import { shellThemeRootAttrs } from "../theme.ts";
import {
  cx,
  Button,
  For,
  Image,
  LayoutGroup,
  Show,
  createMemo,
  focus,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeKeyEvent,
} from "@hewel/zgui";
import { ShellLayerSurface, useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../icons.tsx";
import {
  createRetainedPresence,
  dialogMotionStyle,
  scrimMotionStyle,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  filterWorkspacesForMonitor,
  isSessionLockActive,
  resolveActiveMonitor,
  resolveDesktopApp,
  resolveMonitorLogicalSize,
  resolveMonitorWallpaper,
  type DesktopAppSummary,
  type WaylandWindow,
  type WaylandWorkspace,
} from "../topics.ts";
import styles from "./OverviewOverlay.module.css";

const maxPreviewWindows = 3;

function formatWindowLabel(win: WaylandWindow, app: DesktopAppSummary | undefined): string {
  if (app?.title) return app.title;
  const appId = win.app_id?.trim();
  if (appId) {
    const tail = appId.includes(".") ? appId.slice(appId.lastIndexOf(".") + 1) : appId;
    return tail.length > 0 ? tail[0]!.toUpperCase() + tail.slice(1) : appId;
  }
  return win.title?.trim() || "Window";
}

function MiniWindowTile(props: {
  readonly window: WaylandWindow;
  readonly app: DesktopAppSummary | undefined;
  readonly urgent: boolean;
  readonly onActivate: () => void;
}): NativeChild {
  const focused = () => props.window.activated;
  const label = () => formatWindowLabel(props.window, props.app);
  const barState = () => (props.urgent ? "urgent" : focused() ? "focused" : "idle");

  return (
    <Button
      layout="position"
      testId={`overview-window-${props.window.window_id}`}
      ariaLabel={`Focus ${props.window.title?.trim() || label()}`}
      onClick={(event) => {
        event.stopPropagation();
        props.onActivate();
      }}
      data-focused={focused() ? "true" : "false"}
      data-urgent={props.urgent ? "true" : "false"}
      class={cx("zs-overview-window", styles.miniWindowTile)}
    >
      <row class={styles.miniWindowHeader}>
        <text
          data-active={focused() || props.urgent ? "true" : "false"}
          class={styles.miniWindowTitle}
        >
          {label()}
        </text>
        <Show when={focused()}>
          <box ariaHidden class={styles.miniFocusDot} />
        </Show>
      </row>
      <box ariaHidden data-state={barState()} class={styles.miniBar1} />
      <box ariaHidden class={styles.miniBar2} />
      <box ariaHidden class={styles.miniBar3} />
    </Button>
  );
}

function WorkspacePreviewCard(props: {
  readonly workspace: WaylandWorkspace;
  readonly index: number;
  readonly windows: readonly WaylandWindow[];
  readonly catalog: readonly DesktopAppSummary[] | undefined;
  readonly wallpaperSrc: string | undefined;
  readonly onActivateWorkspace: () => void;
  readonly onActivateWindow: (windowId: number) => void;
}): NativeChild {
  const ws = () => props.workspace;
  const active = () => ws().active;
  const urgent = () => ws().urgent;
  const idxLabel = () => String(ws().coordinates[0] ?? props.index + 1);
  const defaultTitle = () => `Workspace ${idxLabel()}`;
  const workspaceName = () => {
    const name = ws().name?.trim();
    return name === idxLabel() || name === defaultTitle() ? undefined : name;
  };
  // Standard Wayland ext-workspace-v1 + wlr-foreign-toplevel do not expose per-workspace
  // membership for inactive workspaces, so only the active workspace has a window preview.
  const windowCount = () => (active() ? props.windows.length : 0);
  const overflowCount = () => windowCount() - maxPreviewWindows;
  const visibleTiles = () =>
    overflowCount() > 0 ? props.windows.slice(0, maxPreviewWindows) : props.windows;
  const state = () => (urgent() ? "urgent" : active() ? "active" : "idle");
  const statusText = () => {
    const count = windowCount();
    if (count === 0) return urgent() ? "Urgent" : undefined;
    const label = `${count} ${count === 1 ? "window" : "windows"}`;
    return urgent() ? `Urgent · ${label}` : label;
  };

  return (
    <Button
      layout
      layoutId={`workspace:${ws().workspace_id}`}
      testId={`overview-ws-${ws().workspace_id}`}
      selected={active()}
      ariaLabel={`Switch to ${workspaceName() || defaultTitle()}`}
      onClick={props.onActivateWorkspace}
      data-active={active() ? "true" : "false"}
      data-urgent={urgent() ? "true" : "false"}
      class={cx("zs-overview-workspace", styles.workspaceCard)}
    >
      <row class={styles.workspaceHeader}>
        <row class={styles.workspaceTitleGroup}>
          <box data-state={state()} class={styles.workspaceBadge}>
            <text data-tabular="true" class={styles.workspaceBadgeText}>
              {idxLabel()}
            </text>
          </box>
          <Show when={workspaceName()}>
            {(name) => (
              <text
                data-emphasized={active() || urgent() ? "true" : "false"}
                class={styles.workspaceTitle}
              >
                {name()}
              </text>
            )}
          </Show>
        </row>
        <Show when={statusText()}>
          {(status) => (
            <row class={styles.workspaceStatusRow}>
              <Show when={urgent()}>
                <box ariaHidden class={styles.urgentDot} />
              </Show>
              <text data-tabular="true" data-state={state()} class={styles.workspaceStatusText}>
                {status()}
              </text>
            </row>
          )}
        </Show>
      </row>

      <box data-empty={windowCount() === 0 ? "true" : "false"} class={styles.previewCanvas}>
        <Show when={props.wallpaperSrc}>
          {(src) => <Image ariaHidden src={src()} class={styles.previewWallpaper} />}
        </Show>
        <Show
          when={windowCount() > 0}
          fallback={
            <column class={styles.emptyWorkspace}>
              <ShellIcon name="desktop" size={24} color="var(--color-outline)" />
              <text class={styles.emptyWorkspaceText}>
                {active() ? "Empty workspace" : "Window preview unavailable"}
              </text>
            </column>
          }
        >
          <For each={visibleTiles()} keyed={(win) => win.window_id}>
            {(win) => (
              <MiniWindowTile
                window={win()}
                app={resolveDesktopApp(props.catalog, win().app_id)}
                urgent={urgent()}
                onActivate={() => props.onActivateWindow(win().window_id)}
              />
            )}
          </For>
          <Show when={overflowCount() > 0}>
            <box class={styles.overflowBadge}>
              <text data-tabular="true" class={styles.overflowBadgeText}>
                {`+${overflowCount()}`}
              </text>
            </box>
          </Show>
        </Show>
      </box>
    </Button>
  );
}

function OverviewContent(props: {
  readonly monitor: Accessor<Monitor | undefined>;
  readonly inert: boolean;
  readonly spatial: M3Spring;
  readonly opacity: M3Spring;
}): NativeChild {
  const {
    mediaClient,
    workspaces,
    windows,
    outputs,
    apps,
    wallpaper,
    theme,
    backdropBlurEnabled,
    invokePublic,
    closePanels,
  } = useShellStore();
  const scheme = useMotionScheme();
  const monitorName = () => props.monitor()?.name ?? props.monitor()?.id ?? "Display";
  const monitorWorkspaces = createMemo(() =>
    filterWorkspacesForMonitor(workspaces.data(), outputs.data(), monitorName()),
  );
  const monitorWindows = createMemo(() => {
    const all = (windows.data()?.windows ?? []).filter((win) => !win.minimized);
    const output = outputs.data()?.outputs.find((candidate) => candidate.name === monitorName());
    if (!output) return all;
    const local = all.filter(
      (win) =>
        win.output_instance_ids.length === 0 ||
        win.output_instance_ids.includes(output.output_instance_id),
    );
    return local.length > 0 ? local : all;
  });
  const workspaceRows = createMemo(() => {
    const list = monitorWorkspaces();
    const pairs: {
      readonly key: string;
      readonly items: readonly { readonly workspace: WaylandWorkspace; readonly index: number }[];
    }[] = [];
    for (let i = 0; i < list.length; i += 2) {
      const first = list[i]!;
      const second = list[i + 1];
      const items = second
        ? [
            { workspace: first, index: i },
            { workspace: second, index: i + 1 },
          ]
        : [{ workspace: first, index: i }];
      pairs.push({
        key: second ? `${first.workspace_id}:${second.workspace_id}` : `${first.workspace_id}`,
        items,
      });
    }
    return pairs;
  });
  const activeWallpaper = () => resolveMonitorWallpaper(wallpaper.data(), monitorName());
  const { src: wallpaperSrc } = useDaemonMedia(mediaClient, () => activeWallpaper()?.media, {
    fetchCommand: "wallpaper.fetch-blob",
  });

  function activateWorkspace(workspaceId: number): void {
    void invokePublic("wayland.workspace.activate", { workspace_id: workspaceId });
    closePanels();
  }

  function activateWindow(windowId: number): void {
    void invokePublic("wayland.window.activate", { window_id: windowId });
    closePanels();
  }

  function handleKeyDown(event: NativeKeyEvent): void {
    const key = event.key;
    if (!key) return;
    if (key === "Escape" && !event.repeat) {
      event.preventDefault();
      closePanels();
      return;
    }
    if (!event.repeat && key.length === 1 && key >= "1" && key <= "9") {
      const target = monitorWorkspaces()[Number(key) - 1];
      if (target) {
        event.preventDefault();
        activateWorkspace(target.workspace_id);
      }
    }
  }

  const wsCount = () => monitorWorkspaces().length;

  return (
    <box
      testId="overview-backdrop"
      inert={props.inert}
      onClick={closePanels}
      {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
      class={cx("zs-overlay-backdrop", styles.backdrop)}
      style={scrimMotionStyle(props.opacity())}
    >
      <column
        layout
        testId="overview-card"
        role="dialog"
        ariaLabel="Workspace overview"
        ariaModal
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        class={cx("zs-overview", styles.card)}
        style={{
          ...dialogMotionStyle(props.spatial(), {
            opacity: props.opacity(),
            reduced: scheme() === "reduced",
            fromScale: 0.96,
            fromY: 8,
          }),
        }}
      >
        <row class={styles.headerRow}>
          <box ariaHidden class={styles.headerBadge}>
            <ShellIcon name="overview" size={22} color="var(--color-on-primary-container)" />
          </box>
          <column class={styles.headerText}>
            <text role="heading" class={styles.headerTitle}>
              Workspace overview
            </text>
            <text class={styles.headerSubtitle}>
              {`${monitorName()} · ${wsCount()} ${wsCount() === 1 ? "workspace" : "workspaces"}`}
            </text>
          </column>
          <Button
            testId="overview-close"
            ariaLabel="Close overview"
            ref={(node) => focus(node)}
            onClick={closePanels}
            class={styles.closeButton}
          >
            <ShellIcon name="close" size={18} color="var(--color-on-surface)" />
          </Button>
        </row>

        <Show
          when={workspaceRows().length > 0}
          fallback={
            <box class={styles.emptyWorkspaces}>
              <ShellIcon name="overview" size={24} color="var(--color-outline)" />
              <text class={styles.emptyWorkspacesText}>No workspaces reported by compositor</text>
            </box>
          }
        >
          <scroll class={styles.gridScroll}>
            <LayoutGroup>
              <column class={styles.gridRows}>
                <For each={workspaceRows()} keyed={(row) => row.key}>
                  {(row) => (
                    <row layout="position" class={styles.gridRow}>
                      <For each={row().items} keyed={(entry) => entry.workspace.workspace_id}>
                        {(entry) => (
                          <WorkspacePreviewCard
                            workspace={entry().workspace}
                            index={entry().index}
                            windows={monitorWindows()}
                            catalog={apps.data()?.apps}
                            wallpaperSrc={wallpaperSrc()}
                            onActivateWorkspace={() =>
                              activateWorkspace(entry().workspace.workspace_id)
                            }
                            onActivateWindow={activateWindow}
                          />
                        )}
                      </For>
                      <Show when={row().items.length === 1}>
                        <box ariaHidden class={styles.rowSpacer} />
                      </Show>
                    </row>
                  )}
                </For>
              </column>
            </LayoutGroup>
          </scroll>
        </Show>
      </column>
    </box>
  );
}

export function OverviewOverlay(): NativeChild {
  const { activePanel, activePanelTarget, activeMonitor, monitors, outputs, windows, sessionLock } =
    useShellStore();
  const scheme = useMotionScheme();
  const lockActive = () => isSessionLockActive(sessionLock.data());
  const targetOutputId = () => {
    if (lockActive() || activePanel() !== "overview") return null;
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
    enterRole: "slowSpatial",
    enterOpacityRole: "slowEffects",
    exitRole: "slowEffects",
    instantExit: lockActive,
  });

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
        return (
          <ShellLayerSurface
            namespace="z-shell-overlay"
            name="overview-overlay"
            output={output}
            layer="overlay"
            anchor={["top", "bottom", "left", "right"]}
            width={size().width}
            height={size().height}
            exclusiveZone={-1}
            keyboard="exclusive"
          >
            <OverviewContent
              monitor={monitor}
              inert={!presence.present()}
              spatial={presence.progress}
              opacity={presence.opacity}
            />
          </ShellLayerSurface>
        );
      }}
    </Show>
  );
}
