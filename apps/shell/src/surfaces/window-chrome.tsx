import {
  Show,
  WindowSurface,
  createEffect,
  createSignal,
  flush,
  onCleanup,
  untrack,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import { M3Motion } from "@z-shell/sdk/primitives";
import styles from "./window-chrome.module.css";

export function WindowNavItem(props: {
  readonly active: boolean;
  readonly children: NativeChild;
}): NativeChild {
  return (
    <column class={styles.navRow}>
      <Show when={props.active}>
        <M3Motion role="fastSpatial">
          <box ariaHidden layout="position" layoutId="active-nav-pill" class={styles.navPill} />
        </M3Motion>
      </Show>
      {props.children}
    </column>
  );
}

/**
 * Single-instance XDG toplevel `WindowSurface` wrapper (`prefer-no-csd`, `decorations="none"`).
 * Preserves the deferred `queueMicrotask + flush()` close/unmount sequence so rapid close-then-reopen
 * never races native Wayland surface teardown and keeps a single toplevel instance.
 */
export function SingleInstanceWindowSurface(props: {
  readonly open: Accessor<boolean>;
  readonly onClose: () => void;
  readonly name: string;
  readonly title: string;
  readonly appId: string;
  readonly width?: number;
  readonly height?: number;
  readonly children: NativeChild;
}): NativeChild {
  const width = () => props.width ?? 820;
  const height = () => props.height ?? 600;
  const [surfaceMounted, setSurfaceMounted] = createSignal(untrack(() => props.open()));
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  createEffect(
    () => props.open(),
    (open) => {
      if (open) {
        setSurfaceMounted(true);
        return;
      }
      if (!surfaceMounted()) return;
      queueMicrotask(() => {
        if (!disposed && !props.open()) {
          setSurfaceMounted(false);
          flush();
        }
      });
    },
  );

  return (
    <Show when={surfaceMounted()}>
      <WindowSurface
        name={props.name}
        title={props.title}
        appId={props.appId}
        width={width()}
        height={height()}
        minWidth={width()}
        minHeight={height()}
        resizable={false}
        decorations="none"
        onClose={props.onClose}
      >
        <Show when={props.open()}>{props.children}</Show>
      </WindowSurface>
    </Show>
  );
}
