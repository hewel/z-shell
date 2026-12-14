import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  getWindowRect,
  observeGeometry,
  type NativeNode,
} from "@hewel/zgui";
import { createM3Spring, createPhaseLoop, useMotionScheme } from "../motion.ts";
import { MEDIA_WAVE_SPEED_PX_PER_SEC, buildMediaWavePath } from "../shapes.ts";
import styles from "./WavyProgressTrack.module.css";

const vectorInset = 6;
const endClearance = 4;
const waveThumbGap = 7;
const restThumbGap = 10;
const seekStepUs = 10_000_000;

export interface WavyProgressTrackProps {
  readonly fraction: number | null;
  readonly playing: boolean;
  readonly lengthUs: number | null;
  readonly positionUs: number | null;
  readonly seek?:
    | {
        readonly setPosition: (positionUs: number) => void;
        readonly seekBy: (offsetUs: number) => void;
      }
    | undefined;
  readonly testId?: string;
}

/** Media progress in logical pixels; omit seek to render a read-only indicator. */
export function WavyProgressTrack(props: WavyProgressTrackProps) {
  const [width, setWidth] = createSignal(0);
  const [node, setNode] = createSignal<NativeNode>();
  createEffect(node, (element) => {
    if (element) return observeGeometry(element, "borderSize", ({ width }) => setWidth(width));
  });
  const scheme = useMotionScheme();
  const amplitude = createM3Spring(
    () => (props.playing && scheme() !== "reduced" ? 1 : 0),
    "defaultSpatial",
    { scheme },
  );
  const phase = createPhaseLoop(() => props.playing, MEDIA_WAVE_SPEED_PX_PER_SEC, scheme);
  const scrubbable = () => props.seek !== undefined && (props.lengthUs ?? 0) > 0;
  const flat = () => !props.playing || scheme() === "reduced";
  const waveWidth = () => Math.max(0, width() - 2 * vectorInset);
  const thumbX = () =>
    Math.min(
      Math.max(0, width() - 4),
      Math.max(2, width() * Math.max(0.03, Math.min(0.97, props.fraction ?? 0))),
    );
  const restWidth = () => Math.max(0, width() - thumbX() - restThumbGap);
  const waveEnd = () =>
    props.fraction === null ? waveWidth() - endClearance : thumbX() - vectorInset - waveThumbGap;
  const wavePath = createMemo(() => buildMediaWavePath(waveEnd(), amplitude(), phase()));

  return (
    <control
      ref={setNode}
      testId={props.testId ?? null}
      role={scrubbable() ? "slider" : "progressIndicator"}
      ariaLabel="Track position"
      data-slider={scrubbable() ? "true" : null}
      data-progress={scrubbable() ? null : "true"}
      tabIndex={scrubbable() ? 0 : -1}
      ariaValueMin={0}
      ariaValueMax={props.lengthUs}
      ariaValueNow={props.lengthUs !== null ? props.positionUs : null}
      class={cx("zs-wavy-progress", styles.progressControl)}
      onPointerDown={(event) => {
        if (
          !scrubbable() ||
          !event.primary ||
          !(event.button === "primary" || (event.button === null && event.pointerKind !== "mouse"))
        )
          return;
        const rect = getWindowRect(event.currentTarget);
        if (!rect || rect.width <= 0 || props.lengthUs === null) return;
        const target = Math.max(0, Math.min(1, (event.position.x - rect.x) / rect.width));
        props.seek?.setPosition(Math.round(target * props.lengthUs));
      }}
      onKeyDown={(event) => {
        if (!scrubbable() || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        props.seek?.seekBy(event.key === "ArrowLeft" ? -seekStepUs : seekStepUs);
      }}
    >
      <Show when={wavePath().length > 0}>
        <box ariaHidden class={styles.flatFill} style={{ width: `${waveEnd()}px` }} />
        <vector
          ariaHidden
          d={wavePath()}
          viewBox={`0 0 ${waveWidth()} 28`}
          class={cx("zs-wavy-wave", styles.wavyVector)}
          data-flat={flat() ? "true" : "false"}
          style={{ width: `${waveWidth()}px` }}
        />
      </Show>
      <Show when={props.fraction !== null && width() > 0}>
        <box
          ariaHidden
          class={styles.wavyRestTrack}
          data-flat={flat() ? "true" : "false"}
          style={{ width: `${restWidth()}px` }}
        >
          <Show when={restWidth() >= 8}>
            <box ariaHidden data-slider-stop-dot="true" class={styles.wavyStopDot} />
          </Show>
        </box>
        <box
          ariaHidden
          testId={props.testId !== undefined ? `${props.testId}-thumb` : null}
          data-slider-thumb="true"
          class={styles.wavyThumb}
          style={{ left: `${thumbX()}px` }}
        />
      </Show>
    </control>
  );
}
