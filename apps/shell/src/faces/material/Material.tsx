import { Image, Show, createMemo, cx } from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import { ReadoutAction, SeekTrack, TileControls, Transport } from "../Controls.tsx";
import type {
  ClockFacePropsV1,
  FaceAppearanceV1,
  ControlTilePropsV1,
  MediaFacePropsV1,
  ReadoutDataV1,
  ReadoutFacePropsV1,
} from "../contracts.ts";
import styles from "./Material.module.css";

function materialInk({ polarity, appearance }: FaceAppearanceV1) {
  return {
    color: polarity.ink,
    "--_detail": polarity.mutedInk,
    "--_value": polarity === appearance.auto ? "var(--color-primary)" : polarity.ink,
  };
}

export function MaterialClock(props: ClockFacePropsV1) {
  return (
    <column class={styles.center} style={materialInk(props.appearance)}>
      <text
        class={styles.time}
        style={{
          fontSize: `${Math.min((props.box.width - 2 * props.box.safeInset) / (props.time.formattedTime.length * 0.59), props.box.height * 0.48)}px`,
        }}
      >
        {props.time.formattedTime}
      </text>
      <Show when={props.box.cols > 1}>
        <text class={styles.detail}>{props.time.formattedDate}</text>
      </Show>
    </column>
  );
}
export function MaterialTile(props: ControlTilePropsV1) {
  const active = () => props.state === "on";
  return (
    <TileControls face={props} material>
      <box
        data-press-visual="card"
        class={cx(styles.tile, active() && styles.active, props.box.rows > 1 && styles.tall)}
      >
        <ShellIcon
          name={props.icon}
          color={active() ? "var(--color-on-primary-container)" : "var(--color-on-surface-variant)"}
          size={24}
        />
        <Show when={props.box.cols > 1 || props.box.rows > 1}>
          <column class={styles.copy}>
            <text class={styles.title}>{props.label}</text>
            <text class={styles.detail}>
              {props.pending ? "Updating…" : (props.detail ?? props.state)}
            </text>
          </column>
        </Show>
      </box>
    </TileControls>
  );
}
function summary(d: ReadoutDataV1) {
  switch (d.kind) {
    case "battery.v1":
      return [d.stateLabel, `${Math.round(d.percent)}%`, d.timeRemaining] as const;
    case "weather.v1":
      return [
        d.location ?? "Weather",
        d.temperatureC === undefined ? "—" : `${Math.round(d.temperatureC)}°`,
        d.status === "stale" ? "Stale" : d.condition,
      ] as const;
    case "calendar.v1":
      return [d.weekdayLong, `${d.monthLabel} ${d.day}`, d.nextEvent] as const;
    case "telemetry.v1":
      return [
        "CPU",
        `${Math.round(d.cpuPercent)}%`,
        `Memory ${Math.round(d.memPercent)}%`,
      ] as const;
    case "simple.v1":
      return [d.title, d.value, d.subtitle] as const;
    case "sticker.v1":
      return [d.caption ?? "Photo", "No image"] as const;
  }
}
export function MaterialReadout(props: ReadoutFacePropsV1) {
  const copy = createMemo(() => summary(props.data));
  const status = () => {
    const d = props.data;
    return "status" in d && d.status !== "ready" && d.status !== "stale" ? d.status : null;
  };
  return (
    <ReadoutAction face={props}>
      <Show
        when={
          props.data.kind === "sticker.v1" && props.data.status === "ready" && props.data.imageSrc
        }
        fallback={
          <column class={styles.center} style={materialInk(props.appearance)}>
            <text class={styles.detail}>{copy()[0]}</text>
            <text
              class={cx(
                styles.value,
                (status() ||
                  props.box.cols === 1 ||
                  props.box.rows === 1 ||
                  props.box.height < 110) &&
                  styles.small,
              )}
            >
              {status() ?? copy()[1]}
            </text>
            <Show when={!status() && copy()[2]}>
              {(detail) => <text class={styles.detail}>{detail()}</text>}
            </Show>
          </column>
        }
      >
        {(src) => <Image class={styles.cover} src={src()} ariaLabel={copy()[0]} />}
      </Show>
    </ReadoutAction>
  );
}
export function MaterialMedia(props: MediaFacePropsV1) {
  const compact = () => props.box.rows === 1 || props.box.height < 120;
  return (
    <Show when={props.status !== "empty"} fallback={<text class={styles.detail}>No media</text>}>
      <column class={styles.center} style={materialInk(props.appearance)}>
        <row class={styles.song}>
          <Show when={!compact() && props.coverSrc}>
            {(src) => <Image ariaHidden class={styles.art} src={src()} />}
          </Show>
          <column class={styles.copy}>
            <text class={styles.title}>{props.title}</text>
            <Show when={!compact()}>
              <text class={styles.detail}>{props.artist}</text>
            </Show>
          </column>
        </row>
        <Show when={!compact()}>
          <SeekTrack face={props}>
            {(ratio) => (
              <box class={styles.track}>
                <box class={styles.fill} style={{ width: `${ratio() * 100}%` }} />
              </box>
            )}
          </SeekTrack>
        </Show>
        <Transport face={props} material />
      </column>
    </Show>
  );
}
