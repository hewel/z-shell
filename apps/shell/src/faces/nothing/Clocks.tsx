import { createMemo, cx, Show } from "@hewel/zgui";
import type { ClockFacePropsV1 } from "../contracts.ts";
import { analogAngles, createDrawing, drawDial, drawHand, drawHub } from "./canvas.ts";
import styles from "./Clocks.module.css";

export function clockDigits({ time, format }: ClockFacePropsV1) {
  const hours = format.use24Hour ? time.hours : time.hours % 12 || 12;
  return { hh: String(hours).padStart(2, "0"), mm: String(time.minutes).padStart(2, "0") };
}
export function AnalogClock(props: ClockFacePropsV1) {
  const size = createMemo(
    () => Math.min(props.box.width, props.box.height) - 2 * props.box.safeInset,
  );
  const ink = () => props.appearance.polarity.canvas;
  const angles = createMemo(() => analogAngles(props.time));
  const hour = createMemo(() => angles().hour),
    minute = createMemo(() => angles().minute);
  const weight = () => (props.weight === "regular" ? 0.82 : props.weight === "bold" ? 1.2 : 1);
  const dial = createDrawing((buf) => drawDial(buf, size(), ink()));
  const short = createDrawing((buf) => drawHand(buf, size(), ink(), hour(), true, weight()));
  const long = createDrawing((buf) => drawHand(buf, size(), ink(), minute(), false, weight()));
  const hub = createDrawing((buf) => drawHub(buf, size(), ink(), angles().second));
  return (
    <box
      role="image"
      ariaLabel={props.time.formattedTime}
      class={styles.dial}
      style={{ width: `${size()}px`, height: `${size()}px` }}
    >
      <vector ariaHidden class={styles.layer} canvas={dial} />
      <vector ariaHidden class={styles.layer} canvas={short} />
      <vector ariaHidden class={styles.layer} canvas={long} />
      <vector ariaHidden class={styles.layer} canvas={hub} />
    </box>
  );
}
export function DotStack(props: ClockFacePropsV1) {
  const digits = createMemo(() => clockDigits(props));
  const size = () =>
    Math.min(
      (props.box.width - 2 * props.box.safeInset) * 0.72,
      (props.box.height - 2 * props.box.safeInset - 20) * 0.48,
    );
  return (
    <column
      class={styles.center}
      ariaLabel={props.time.formattedTime}
      style={{ color: props.appearance.polarity.ink, "--_digits": `${size()}px` }}
    >
      <text class={styles.dots}>{digits().hh}</text>
      <text class={styles.dots}>{digits().mm}</text>
      <row class={styles.strip}>
        <box
          class={cx(styles.signal, props.time.seconds % 2 === 0 && styles.dim)}
          style={{
            backgroundColor: props.appearance.appearance.polarities.paper.accent,
          }}
        />
        <text
          class={styles.meta}
        >{`${props.time.weekdayShort.toUpperCase()} ${props.time.day}`}</text>
      </row>
    </column>
  );
}
export function ModularClock(props: ClockFacePropsV1) {
  const digits = createMemo(() => clockDigits(props));
  return (
    <column
      class={styles.center}
      style={{
        color: props.appearance.polarity.ink,
        "--_digits": `${Math.min((props.box.width - 2 * props.box.safeInset) * 0.39, (props.box.height - 2 * props.box.safeInset - 18) * 0.9)}px`,
      }}
    >
      <text
        class={styles.block}
      >{`${digits().hh}${props.box.cols > 2 ? ":" : ""}${digits().mm}`}</text>
      <row class={styles.strip}>
        <text class={styles.meta}>
          {`${props.time.weekdayShort} ${props.time.day} ${props.time.monthShort}`.toUpperCase()}
        </text>
        <Show when={props.format.showSeconds}>
          <text
            class={cx(styles.meta, styles.seconds)}
            style={{ color: props.appearance.polarity.accent }}
          >{`:${String(props.time.seconds).padStart(2, "0")}`}</text>
        </Show>
        <Show when={props.box.cols > 2}>
          <text class={styles.meta}>{props.time.timezoneLabel}</text>
        </Show>
      </row>
    </column>
  );
}
