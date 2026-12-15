import { Show, cx } from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import { TileControls } from "../Controls.tsx";
import type { ControlTilePropsV1 } from "../contracts.ts";
import styles from "./BentoControl.module.css";

export function BentoControl(props: ControlTilePropsV1) {
  const compact = () => props.box.cols === 1 && props.box.rows === 1;
  const hero = () => props.box.rows > 1;
  const active = () => props.state === "on" || props.state === "mixed";
  const palette = () => props.appearance.polarity;
  return (
    <TileControls face={props}>
      <box
        data-press-visual="card"
        class={cx(
          styles.body,
          hero() && styles.hero,
          props.box.cols === 1 && styles.narrow,
          props.expandable && props.box.cols === 2 && !hero() && styles.split,
        )}
      >
        <box
          class={cx(styles.badge, (hero() || compact()) && styles.large)}
          style={{
            backgroundColor: active()
              ? palette().ink
              : compact()
                ? "transparent"
                : palette().border,
          }}
        >
          <ShellIcon
            name={props.icon}
            size={compact() ? 34 : hero() ? 26 : 20}
            color={active() ? palette().surface : palette().ink}
          />
        </box>
        <Show when={active() || props.pending}>
          <box
            testId={`signal-${props.id}`}
            class={cx(styles.signal, props.state === "mixed" && styles.mixed)}
            style={{ color: props.pending ? palette().mutedInk : palette().accent }}
          />
        </Show>
        <Show when={!compact()}>
          <column class={styles.copy}>
            <text class={styles.label}>{props.label}</text>
            <text class={styles.detail} style={{ color: palette().mutedInk }}>
              {(props.pending
                ? "Updating"
                : props.state === "unavailable"
                  ? props.state
                  : (props.detail ?? props.state)
              ).toUpperCase()}
            </text>
          </column>
        </Show>
      </box>
    </TileControls>
  );
}
