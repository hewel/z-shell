import { Button, Show, cx, getWindowRect, type NativeChild } from "@hewel/zgui";
import { ShellIcon } from "../icons.tsx";
import type { ControlTilePropsV1, MediaFacePropsV1, ReadoutFacePropsV1 } from "./contracts.ts";
import styles from "./Controls.module.css";

export function ReadoutAction(props: { face: ReadoutFacePropsV1; children: NativeChild }) {
  return (
    <Show when={props.face.onAction} fallback={props.children}>
      {(action) => (
        <Button class={styles.action} onClick={() => action()()}>
          {props.children}
        </Button>
      )}
    </Show>
  );
}
export function TileControls(props: {
  face: ControlTilePropsV1;
  children: NativeChild;
  class?: string;
}) {
  const disabled = () => props.face.pending || props.face.state === "unavailable";
  const expandable = () =>
    props.face.expandable &&
    !!props.face.onExpand &&
    (props.face.box.cols > 1 || props.face.box.rows > 1);
  const inset = () => `${props.face.box.safeInset}px`;
  return (
    <box class={cx(styles.controls, props.class)}>
      <Button
        testId={`qs-tile-${props.face.id}`}
        class={styles.toggle}
        style={{ padding: `${inset()} ${expandable() ? "10px" : inset()} ${inset()} ${inset()}` }}
        ariaLabel={props.face.label}
        ariaDescription={props.face.detail ?? props.face.state}
        checked={props.face.state === "mixed" ? "mixed" : props.face.state === "on"}
        ariaBusy={props.face.pending}
        disabled={disabled()}
        onClick={() => props.face.onToggle()}
      >
        {props.children}
      </Button>
      <Show when={expandable()}>
        <box ariaHidden class={styles.divider} />
        <Button
          testId={`qs-open-${props.face.id}`}
          class={styles.expand}
          expanded={props.face.expanded}
          ariaLabel={`${props.face.expanded ? "Collapse" : "Expand"} ${props.face.label}`}
          disabled={disabled()}
          onClick={() => props.face.onExpand?.()}
        >
          <ShellIcon
            name={props.face.expanded ? "chevronLeft" : "chevronRight"}
            color="currentColor"
            size={18}
          />
        </Button>
      </Show>
    </box>
  );
}
export function Transport(props: { face: MediaFacePropsV1; material?: boolean }) {
  const ink = () => (props.material ? "var(--color-primary)" : props.face.appearance.polarity.ink);
  const surface = () =>
    props.material ? "var(--color-on-primary)" : props.face.appearance.polarity.surface;
  const size = () =>
    Math.min(
      40,
      Math.floor((props.face.box.width - 2 * props.face.box.safeInset - 8) / 3),
      props.face.box.rows === 1 ? 28 : 40,
    );
  return (
    <row class={styles.buttons} style={{ "--_control": `${size()}px` }}>
      <Button
        class={styles.skip}
        ariaLabel="Previous track"
        disabled={!props.face.canPrevious}
        onClick={() => props.face.onPrevious()}
      >
        <ShellIcon name="skipPrev" size={18} color={ink()} />
      </Button>
      <Button
        class={cx(styles.skip, props.material && styles.play)}
        style={{ backgroundColor: ink() }}
        ariaLabel={props.face.status === "playing" ? "Pause" : "Play"}
        disabled={!props.face.canPlayPause}
        onClick={() => props.face.onPlayPause()}
      >
        <ShellIcon
          name={props.face.status === "playing" ? "pause" : "play"}
          size={20}
          color={surface()}
        />
      </Button>
      <Button
        class={styles.skip}
        ariaLabel="Next track"
        disabled={!props.face.canNext}
        onClick={() => props.face.onNext()}
      >
        <ShellIcon name="skipNext" size={18} color={ink()} />
      </Button>
    </row>
  );
}
const clamp = (ratio: number) => Math.min(1, Math.max(0, ratio));
export function SeekTrack(props: {
  face: MediaFacePropsV1;
  children: (ratio: () => number) => NativeChild;
}) {
  const ratio = () =>
    props.face.durationSec > 0 ? clamp(props.face.positionSec / props.face.durationSec) : 0;
  const enabled = () => !!props.face.onSeek && props.face.durationSec > 0;
  return (
    <control
      class={styles.track}
      ariaLabel="Track position"
      role={enabled() ? "slider" : "progressIndicator"}
      tabIndex={enabled() ? 0 : -1}
      ariaValueMin={0}
      ariaValueMax={1}
      ariaValueNow={ratio()}
      onPointerDown={(e) => {
        if (!enabled() || !e.primary || (e.button !== "primary" && e.button !== null)) return;
        const rect = getWindowRect(e.currentTarget);
        if (rect && rect.width > 0)
          props.face.onSeek?.(clamp((e.position.x - rect.x) / rect.width));
      }}
      onKeyDown={(e) => {
        if (!enabled() || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
        e.preventDefault();
        props.face.onSeek?.(
          clamp(ratio() + (e.key === "ArrowLeft" ? -10 : 10) / props.face.durationSec),
        );
      }}
    >
      {props.children(ratio)}
    </control>
  );
}
