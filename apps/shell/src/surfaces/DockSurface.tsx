import {
  Button,
  For,
  Image,
  LayoutGroup,
  Show,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { M3Motion } from "@z-shell/sdk/primitives";
import { ShellLayerSurface, useDaemonMedia } from "@z-shell/sdk/zgui";
import { mintActivationToken, withActivationToken } from "../activation.ts";
import { ShellIcon } from "../icons.tsx";
import { createM3Spring, useMotionScheme } from "../motion.ts";
import { useShellStore } from "../store.ts";
import { shellThemeRootAttrs, useShellTheme } from "../theme.ts";
import {
  buildDockItems,
  formatSurfaceName,
  resolveMonitorLogicalSize,
  type DockEntry,
} from "../topics.ts";
import styles from "./DockSurface.module.css";

const dockHeight = 60;
const dockBottomMargin = 10;
const dockLayerHeight = 112;
const autoHideDelayMs = 500;
const hiddenSlideOffset = dockHeight + dockBottomMargin + 18;
const tints = ["primary", "secondary", "tertiary"] as const;

function DockApp(props: { entry: Accessor<DockEntry>; focused: boolean }) {
  const { mediaClient, invokePublic, invokeHost } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => props.entry().icon, {
    fetchCommand: "launcher.fetch-blob",
  });
  const tint = createMemo(() => {
    let hash = 0;
    for (const char of props.entry().appId)
      hash = (Math.imul(31, hash) + char.codePointAt(0)!) >>> 0;
    return tints[hash % tints.length];
  });
  const initial = createMemo(() => {
    const label = props.entry().title.trim();
    const id = (label || props.entry().appId).replace(/\.desktop$/i, "");
    return String.fromCodePoint(id.codePointAt(id.lastIndexOf(".") + 1) ?? 0x3f).toUpperCase();
  });
  function activate() {
    const { appId, desktopId, windows } = props.entry();
    const window = windows[0];
    if (window) {
      void invokePublic("wayland.window.activate", { window_id: window.window_id });
      return;
    }
    const id = desktopId ?? appId;
    const tokenPromise = mintActivationToken(id);
    void tokenPromise.then((token) =>
      invokePublic("apps.launch", withActivationToken({ id }, token)),
    );
  }
  function togglePin() {
    const { appId, pinned } = props.entry();
    void invokeHost("apps.pin", { id: appId, pinned: !pinned });
  }
  return (
    <column layout="position" class={styles.tileStack}>
      <Button
        testId={`dock-${props.entry().pinned ? "app" : "running"}-${props.entry().appId}`}
        ariaLabel={props.entry().title}
        data-dock-item="true"
        data-active={props.focused ? "true" : "false"}
        onClick={activate}
        onPointerDown={(event) => {
          // Mouse secondary presses are pointer events; long presses emit contextmenu.
          if (event.button !== "secondary") return;
          event.preventDefault();
          togglePin();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          togglePin();
        }}
        class={cx("zs-dock-item", styles.tileButton)}
      >
        <box
          data-dock-visual="true"
          ariaHidden
          class={styles.tileVisual}
          data-tint={src() ? null : tint()}
        >
          <Show
            when={src()}
            fallback={<text class={cx("zs-dock-icon", styles.fallbackInitial)}>{initial()}</text>}
          >
            {(image) => (
              <Image ariaHidden src={image()} class={cx("zs-dock-icon", styles.tileIcon)} />
            )}
          </Show>
        </box>
      </Button>
      <Show when={props.focused}>
        <box
          layoutId="focus"
          testId="dock-focus-indicator"
          ariaHidden
          class={cx("zs-dock-indicator", styles.focusPill)}
        />
      </Show>
      <row ariaHidden class={styles.dotsRow}>
        <Show when={!props.focused}>
          <Show
            when={props.entry().pinned}
            fallback={<box class={cx("zs-dock-indicator", styles.dot, styles.dotUnpinned)} />}
          >
            <For each={props.entry().windows} keyed={(window) => window.window_id}>
              {() => <box class={cx("zs-dock-indicator", styles.dot)} />}
            </For>
          </Show>
        </Show>
      </row>
    </column>
  );
}

function DockCapsule(props: {
  monitorId: string;
  capsuleRef: (node: NativeNode) => void;
  pinned: readonly DockEntry[];
  runningOnly: readonly DockEntry[];
}) {
  const { invokePublic, theme, backdropBlurEnabled, togglePanel, dismissOverlay } = useShellStore();
  useShellTheme(theme.data, backdropBlurEnabled, invokePublic);
  const slots = createMemo<readonly (DockEntry | null)[]>(() =>
    props.pinned.length && props.runningOnly.length
      ? [...props.pinned, null, ...props.runningOnly]
      : props.pinned.length
        ? props.pinned
        : props.runningOnly,
  );
  const focused = createMemo(
    () =>
      props.pinned.find((entry) => entry.focused) ??
      props.runningOnly.find((entry) => entry.focused),
  );

  return (
    <row
      ref={props.capsuleRef}
      layout
      testId={`dock-root-${props.monitorId}`}
      role="toolbar"
      ariaLabel="Dock"
      onClick={() => dismissOverlay()}
      class={cx("zs-dock-capsule", styles.capsule)}
    >
      <column class={styles.tileStack}>
        <Button
          testId="dock-launcher"
          ariaLabel="Open launcher"
          data-dock-trigger="true"
          onClick={(event) => {
            event.stopPropagation();
            togglePanel("launcher", { monitorId: props.monitorId });
          }}
          class={cx("zs-dock-item", "zs-dock-launcher", styles.tileButton)}
        >
          <box data-press-visual="compact" ariaHidden class={styles.launcherVisual}>
            <ShellIcon name="apps" size={20} color="var(--color-primary)" />
          </box>
        </Button>
      </column>
      <scroll class={styles.itemsScroll}>
        <row class={styles.itemsRow}>
          <M3Motion role="fastSpatial">
            <LayoutGroup>
              <For each={slots()} keyed={(slot) => (slot ? `app:${slot.appId}` : "divider")}>
                {(slot) => (
                  <Show
                    when={slot()}
                    fallback={<box layout="position" ariaHidden class={styles.divider} />}
                  >
                    {(entry) => <DockApp entry={entry} focused={entry() === focused()} />}
                  </Show>
                )}
              </For>
            </LayoutGroup>
          </M3Motion>
        </row>
      </scroll>
    </row>
  );
}

function MonitorDock(props: {
  monitor: Accessor<Monitor>;
  pinned: Accessor<readonly DockEntry[]>;
  runningOnly: Accessor<readonly DockEntry[]>;
}): NativeChild {
  const { outputs, theme, backdropBlurEnabled } = useShellStore();
  const [hovered, setHovered] = createSignal(false);
  const [revealed, setRevealed] = createSignal(true);
  const hideDelay = createDelay();

  createEffect(hovered, (isHovered) => {
    hideDelay.cancel();
    if (isHovered) {
      setRevealed(true);
      return;
    }
    hideDelay.schedule(autoHideDelayMs, () => {
      setRevealed(false);
    });
  });

  const size = createMemo(() => resolveMonitorLogicalSize(props.monitor(), outputs.data()));
  const layerWidth = createMemo(() => Math.max(1, Math.round(size().width)));
  const scheme = useMotionScheme();
  const slideProgress = createM3Spring(() => (revealed() ? 0 : 1), "defaultSpatial", { scheme });
  const [capsuleNode, setCapsuleNode] = createSignal<NativeNode | null>(null);
  const [hitArea, setHitArea] = createSignal<NativeNode | null>(null);
  const [edge, setEdge] = createSignal<NativeNode | null>(null);
  const inputRegion = createMemo(() => [hitArea(), edge()].filter((node) => node !== null));

  return (
    <ShellLayerSurface
      namespace="z-shell-dock"
      name={formatSurfaceName("dock", props.monitor().id)}
      output={props.monitor().id}
      layer="top"
      anchor={["bottom", "left", "right"]}
      margin={{ bottom: 0 }}
      width={layerWidth()}
      height={dockLayerHeight}
      exclusiveZone={0}
      keyboard="none"
      inputRegion={inputRegion()}
      blurRegion={backdropBlurEnabled() && capsuleNode() ? [capsuleNode()!] : "none"}
    >
      <box
        testId={`dock-surface-${props.monitor().id}`}
        {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
        class={cx("zs-dock", styles.dockSurface)}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <column
          class={styles.dockFrame}
          style={{
            transform: `translateY(${(slideProgress() * hiddenSlideOffset).toFixed(2)}px)`,
            opacity: Math.max(0, Math.min(1, 1 - slideProgress() * 0.45)),
          }}
        >
          {/* Keep the generous hit margins outside the capsule's rounded projection clip. */}
          <box layout ariaHidden ref={setHitArea} class={styles.hitArea} />
          <DockCapsule
            monitorId={props.monitor().id}
            capsuleRef={setCapsuleNode}
            pinned={props.pinned()}
            runningOnly={props.runningOnly()}
          />
        </column>
        <box ariaHidden ref={setEdge} class={styles.triggerStrip} />
      </box>
    </ShellLayerSurface>
  );
}

export function DockSurface(): NativeChild {
  const { apps, monitors, settings, windows } = useShellStore();
  const dock = createMemo(() =>
    buildDockItems(
      apps.data()?.pinned_apps ?? [],
      windows.data()?.windows ?? [],
      apps.data()?.apps,
    ),
  );
  return (
    <Show
      when={
        settings.data()?.bar.dock_enabled !== false &&
        (dock().pinned.length > 0 || dock().runningOnly.length > 0)
      }
    >
      <For each={monitors()} keyed={(monitor) => monitor.id}>
        {(monitor) => (
          <MonitorDock
            monitor={monitor}
            pinned={() => dock().pinned}
            runningOnly={() => dock().runningOnly}
          />
        )}
      </For>
    </Show>
  );
}
