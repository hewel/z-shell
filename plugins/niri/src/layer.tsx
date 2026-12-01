import {
  Button,
  For,
  Show,
  createMemo,
  createSignal,
  focus,
  useMonitors,
  type Accessor,
  type Monitor,
  type NativeChild,
} from "@hewel/zgui";
import type { ZShellClient } from "@z-shell/sdk";
import { M3Button, M3CardAction, M3InteractiveCard } from "@z-shell/sdk/primitives";
import {
  createPresence,
  ShellLayerSurface,
  useGlobalMotionScheme,
  useTopic,
  type M3Spring,
} from "@z-shell/sdk/zgui";
import styles from "./layer.module.css";
import {
  commandPrefix,
  stateTopic,
  type NiriSnapshot,
  type WorkspaceViewportLayout,
} from "./service.ts";

type OverviewAction =
  | { kind: "focus-workspace" | "focus-window" | "close-window"; id: number }
  | { kind: "move-window-to-workspace"; windowId: number; workspaceIndex: number }
  | { kind: "move-column-to-workspace"; workspaceIndex: number };

function formatNiriWindowName(appId: string | undefined, title: string | undefined): string {
  const raw = appId?.trim();
  if (raw) {
    const tail = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
    return tail.length > 0 ? tail[0]!.toUpperCase() + tail.slice(1) : raw;
  }
  return title?.trim() || "Window";
}

function WorkspaceCard(props: {
  readonly workspace: WorkspaceViewportLayout;
  readonly workspaces: readonly WorkspaceViewportLayout[];
  readonly action: (action: OverviewAction) => void;
}): NativeChild {
  const ws = () => props.workspace;
  const windows = createMemo(() => ws().windows.filter((win) => win.width > 0 && win.height > 0));
  const percent = (fraction: number) => `${(Math.max(0, Math.min(1, fraction)) * 100).toFixed(2)}%`;
  const active = () => ws().focused || ws().active;

  return (
    <M3InteractiveCard
      actionTestId={`niri-ws-${ws().workspaceId}`}
      ariaLabel={`Focus ${ws().name ?? `workspace ${ws().index}`}`}
      selected={active()}
      onClick={() => props.action({ kind: "focus-workspace", id: ws().workspaceId })}
      class={styles.workspaceCard}
    >
      <row class={styles.wsHeader}>
        <row class={styles.wsTitleGroup}>
          <box class={styles.wsIndexBadge} data-active={active() ? "true" : null}>
            <text data-tabular="true" class={styles.wsIndexText}>
              {ws().index}
            </text>
          </box>
          <text class={styles.wsName} data-active={active() ? "true" : null}>
            {ws().name ?? `Workspace ${ws().index}`}
          </text>
        </row>
        <text
          data-tabular="true"
          class={styles.wsCount}
          data-active={active() ? "true" : null}
          data-empty={windows().length === 0 ? "true" : null}
        >
          {`${windows().length} ${windows().length === 1 ? "window" : "windows"}`}
        </text>
      </row>

      <box class={styles.wsCanvas}>
        <Show
          when={windows().length > 0}
          fallback={
            <column class={styles.wsEmptyCol}>
              <vector
                ariaHidden
                viewBox="0 0 24 24"
                d={"M12 5l0 14\nM5 12l14 0"}
                class={styles.wsEmptyIcon}
              />
              <text class={styles.wsEmptyText}>Empty workspace</text>
            </column>
          }
        >
          <For each={windows()} keyed={(win) => win.id}>
            {(win) => {
              const name = () => win().title || formatNiriWindowName(win().appId, win().title);
              const move = (direction: -1 | 1) => {
                const siblings = props.workspaces.filter(
                  (workspace) => workspace.output === ws().output,
                );
                return siblings[
                  siblings.findIndex((workspace) => workspace.workspaceId === ws().workspaceId) +
                    direction
                ];
              };
              return (
                <M3CardAction
                  class={styles.wsWindowSlot}
                  style={{
                    position: "absolute",
                    left: percent((win().x - ws().x) / ws().width),
                    top: percent((win().y - ws().y) / ws().height),
                    width: percent(win().width / ws().width),
                    height: percent(win().height / ws().height),
                  }}
                >
                  <M3InteractiveCard
                    actionTestId={`niri-win-${win().id}`}
                    class={styles.wsWindow}
                    selected={win().focused}
                    ariaLabel={`Focus ${name()}`}
                    onClick={() => props.action({ kind: "focus-window", id: win().id })}
                  >
                    <row class={styles.wsWindowHeader}>
                      <text
                        class={styles.wsWindowTitle}
                        data-focused={win().focused ? "true" : null}
                      >
                        {name()}
                      </text>
                      <Show when={win().focused || win().urgent}>
                        <box ariaHidden class={styles.wsWindowDot} />
                      </Show>
                    </row>
                    <M3CardAction layout="row" class={styles.wsWindowActions}>
                      <For each={[-1, 1] as const} keyed={(direction) => direction}>
                        {(direction) => (
                          <Show when={move(direction())}>
                            {(target) => (
                              <Button
                                class={styles.wsWindowAction}
                                ariaLabel={`Move ${name()} to workspace ${target().index}`}
                                onClick={() =>
                                  props.action({
                                    kind: "move-window-to-workspace",
                                    windowId: win().id,
                                    workspaceIndex: target().index,
                                  })
                                }
                              >
                                <text>{direction() === -1 ? "Prev" : "Next"}</text>
                              </Button>
                            )}
                          </Show>
                        )}
                      </For>
                      <Button
                        class={styles.wsWindowAction}
                        testId={`niri-win-close-${win().id}`}
                        ariaLabel={`Close ${name()}`}
                        onClick={() => props.action({ kind: "close-window", id: win().id })}
                      >
                        <text>Close</text>
                      </Button>
                    </M3CardAction>
                  </M3InteractiveCard>
                </M3CardAction>
              );
            }}
          </For>
        </Show>
      </box>
    </M3InteractiveCard>
  );
}

function OverviewCard(props: {
  readonly monitor: Monitor;
  readonly snapshot: Accessor<NiriSnapshot | undefined>;
  readonly client: Accessor<ZShellClient | undefined>;
  readonly open: Accessor<boolean>;
  readonly progress: M3Spring;
  readonly opacity: M3Spring;
}): NativeChild {
  const workspaces = createMemo(() => {
    const layouts = props.snapshot()?.layouts;
    const name = props.monitor.name;
    const local = layouts?.filter((ws) => ws.output === name);
    return local?.length ? local : (layouts ?? []);
  });
  const workspaceRows = createMemo(() => {
    const list = workspaces();
    const pairs: { readonly key: string; readonly items: readonly WorkspaceViewportLayout[] }[] =
      [];
    for (let i = 0; i < list.length; i += 2) {
      const first = list[i]!;
      const second = list[i + 1];
      pairs.push({
        key: second ? `${first.workspaceId}:${second.workspaceId}` : `${first.workspaceId}`,
        items: second ? [first, second] : [first],
      });
    }
    return pairs;
  });
  const columnTargets = createMemo(() => {
    const layouts = workspaces();
    const focused = layouts.find(
      (ws) =>
        ws.output === props.monitor.name &&
        ws.focused &&
        ws.windows.some((win) => win.focused && !win.floating),
    );
    if (!focused) return [];
    const local = layouts.filter((ws) => ws.output === focused.output);
    const index = local.indexOf(focused);
    return [local[index - 1], local[index + 1]].filter((target) => target !== undefined);
  });
  const [commandError, setCommandError] = createSignal<string>();

  async function invoke(
    action: "refresh" | "toggle-overview" | "action",
    payload?: { open: false; mode: "custom" } | OverviewAction,
  ): Promise<void> {
    const client = props.client();
    if (!client) return;
    setCommandError(undefined);
    try {
      await client.invokeCommand(commandPrefix + action, [], payload);
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error));
    }
  }

  // Closing must not reopen the overview when two outputs dismiss before receiving the update.
  const close = () => void invoke("toggle-overview", { open: false, mode: "custom" });
  const scheme = useGlobalMotionScheme();
  const reduced = () => scheme() === "reduced";
  const cardScale = () =>
    props.open() ? 1.06 - props.progress() * 0.06 : 1.0 + (1 - props.progress()) * 0.04;

  return (
    <box
      testId="niri-workspace-backdrop"
      onClick={close}
      class={styles.backdrop}
      style={{
        backgroundColor: `color-mix(in srgb, var(--color-scrim) ${(48 * Math.max(0, Math.min(1, props.opacity()))).toFixed(1)}%, transparent)`,
      }}
    >
      <column
        testId="niri-workspace-card"
        role="dialog"
        ariaLabel="Workspace overview"
        ariaModal
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.repeat) {
            event.preventDefault();
            close();
          }
        }}
        class={styles.overviewCard}
        style={{
          opacity: Math.max(0, Math.min(1, props.opacity())),
          transform: reduced() ? "none" : `scale(${cardScale().toFixed(4)})`,
        }}
      >
        <row class={styles.cardHeader}>
          <box ariaHidden class={styles.headerBadge}>
            <vector
              ariaHidden
              viewBox="0 0 24 24"
              d={
                "M5 4h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-6a1 1 0 0 1 1 -1\nM5 16h4a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1\nM15 12h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-6a1 1 0 0 1 1 -1\nM15 4h4a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1"
              }
              class={styles.headerBadgeIcon}
            />
          </box>
          <column class={styles.headerTitles}>
            <text role="heading" class={styles.headerTitle}>
              Workspace overview
            </text>
            <text class={styles.headerSubtitle}>
              {`${props.monitor.name} · ${workspaces().length} ${workspaces().length === 1 ? "workspace" : "workspaces"}`}
            </text>
          </column>
          <row class={styles.headerActions}>
            <For each={columnTargets()} keyed={(target) => target.workspaceId}>
              {(target) => (
                <M3Button
                  size="sm"
                  variant="neutral-tonal"
                  testId={`niri-column-to-${target().index}`}
                  ariaLabel={`Move column to workspace ${target().index}`}
                  onClick={() =>
                    void invoke("action", {
                      kind: "move-column-to-workspace",
                      workspaceIndex: target().index,
                    })
                  }
                >
                  <text data-tabular="true">{`Column to ${target().index}`}</text>
                </M3Button>
              )}
            </For>
            <Button
              testId="niri-workspace-refresh"
              ariaLabel="Refresh overview"
              onClick={() => void invoke("refresh")}
              class={styles.circleBtn}
            >
              <vector
                ariaHidden
                viewBox="0 0 24 24"
                d={
                  "M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4\nM4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"
                }
                class={styles.circleBtnIcon}
              />
            </Button>
            <Button
              testId="niri-workspace-close"
              ariaLabel="Close overview"
              ref={(node) => focus(node)}
              onClick={close}
              class={styles.circleBtn}
            >
              <vector
                ariaHidden
                viewBox="0 0 24 24"
                d={"M18 6l-12 12\nM6 6l12 12"}
                class={styles.circleBtnIcon}
              />
            </Button>
          </row>
        </row>
        <Show when={commandError()} fallback={<box class={styles.hidden} />}>
          {(message) => (
            <text role="alert" class={styles.errorText}>
              {message()}
            </text>
          )}
        </Show>
        <Show
          when={workspaceRows().length > 0}
          fallback={
            <box class={styles.emptyCard}>
              <text class={styles.wsEmptyText}>No workspaces available</text>
            </box>
          }
        >
          <scroll class={styles.wsScroll}>
            <column class={styles.wsGridCol}>
              <For each={workspaceRows()} keyed={(row) => row.key}>
                {(row) => (
                  <row class={styles.wsGridRow}>
                    <For each={row().items} keyed={(ws) => ws.workspaceId}>
                      {(ws) => (
                        <WorkspaceCard
                          workspace={ws()}
                          workspaces={workspaces()}
                          action={(action) => void invoke("action", action)}
                        />
                      )}
                    </For>
                    <Show when={row().items.length === 1}>
                      <box ariaHidden class={styles.wsSpacer} />
                    </Show>
                  </row>
                )}
              </For>
            </column>
          </scroll>
        </Show>
      </column>
    </box>
  );
}

function formatOverviewSurfaceName(id: string): string {
  const normalized = id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `niri-workspaces-${normalized || "default"}`.slice(0, 128);
}

export default function NiriOverviewLayer(props: {
  readonly client: Accessor<ZShellClient | undefined>;
}): NativeChild {
  const { data: snapshot } = useTopic<NiriSnapshot>(() => props.client(), stateTopic);
  const monitors = useMonitors();
  const scheme = useGlobalMotionScheme();
  const open = () => snapshot()?.open === true;
  const presence = createPresence(open, {
    scheme,
    enterRole: "slowSpatial",
    enterOpacityRole: "slowEffects",
    exitRole: "slowEffects",
  });

  return (
    <Show when={presence.mounted()}>
      <For each={monitors()} keyed={(m) => m.id}>
        {(monitor) => {
          const size = createMemo(() => {
            const current = monitor();
            const logical = snapshot()?.outputs.find(
              (output) => output.name === current.name || output.name === current.id,
            );
            if (logical?.logical && logical.logical.width > 0 && logical.logical.height > 0) {
              return { width: logical.logical.width, height: logical.logical.height };
            }
            if (current.logicalWidth > 0 && current.logicalHeight > 0) {
              return { width: current.logicalWidth, height: current.logicalHeight };
            }
            return { width: current.width, height: current.height };
          });
          return (
            <ShellLayerSurface
              namespace="z-shell-overlay"
              name={formatOverviewSurfaceName(monitor().id)}
              output={monitor().id}
              layer="overlay"
              anchor={["top", "bottom", "left", "right"]}
              width={size().width}
              height={size().height}
              exclusiveZone={-1}
              keyboard="exclusive"
            >
              <OverviewCard
                monitor={monitor()}
                snapshot={snapshot}
                client={props.client}
                open={open}
                progress={presence.progress}
                opacity={presence.opacity}
              />
            </ShellLayerSurface>
          );
        }}
      </For>
    </Show>
  );
}
