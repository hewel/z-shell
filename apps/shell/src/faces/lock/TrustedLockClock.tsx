import { Show, createMemo, cx } from "@hewel/zgui";
import type { LockClockFace } from "../../topics.ts";
import type { ClockFacePropsV1 } from "../contracts.ts";
import { AnalogClock, clockDigits } from "../nothing/Clocks.tsx";
import styles from "./TrustedLockClock.module.css";

export interface TrustedLockClockProps extends ClockFacePropsV1 {
  readonly face: LockClockFace;
}
export function TrustedLockClock(props: TrustedLockClockProps) {
  const digits = createMemo(() => clockDigits(props));
  const display = () =>
    props.face === "modular" ? digits().hh + digits().mm : props.time.formattedTime;
  const size = () => {
    const width = props.box.width - 2 * props.box.safeInset,
      height = props.box.height - 2 * props.box.safeInset;
    if (props.face === "stacked") return Math.min(height / 2, width * 0.78);
    return Math.min(
      props.face === "minimal" ? 144 : height,
      height,
      width / (display().length * 0.6),
    );
  };
  return (
    <column
      class={cx(
        styles.clock,
        props.align === "left" && styles.left,
        props.align === "right" && styles.right,
      )}
      style={{ color: props.appearance.polarity.ink }}
    >
      <Show when={props.face !== "analog"} fallback={<AnalogClock {...props} />}>
        <column
          class={cx(
            styles.numerals,
            props.face !== "analog" && styles[props.face],
            props.weight && styles[props.weight],
          )}
          style={{ "--_size": `${size()}px` }}
          ariaLabel={props.time.formattedTime}
        >
          <Show when={props.face === "stacked"} fallback={<text>{display()}</text>}>
            <text>{digits().hh}</text>
            <text>{digits().mm}</text>
          </Show>
        </column>
      </Show>
    </column>
  );
}
