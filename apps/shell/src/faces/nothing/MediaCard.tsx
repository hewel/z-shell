import { Image, Show, cx } from "@hewel/zgui";
import type { MediaFacePropsV1 } from "../contracts.ts";
import { SeekTrack, Transport } from "../Controls.tsx";
import { createDrawing, drawProgress, drawVinyl } from "./canvas.ts";
import styles from "./MediaCard.module.css";

export function MediaCard(props: MediaFacePropsV1) {
  const compact = () => props.box.rows === 1 || props.box.height < 120;
  const wide = () => !compact() && props.box.cols > 2;
  const width = () => props.box.width - 2 * props.box.safeInset - 2;
  const size = () =>
    Math.min(
      (props.box.height - 2 * props.box.safeInset - 26) * (wide() ? 1 : 0.48),
      width() * 0.41,
    );
  return (
    <column class={styles.card} style={{ color: props.appearance.polarity.ink }}>
      <Show when={props.status !== "empty"} fallback={<text class={styles.artist}>NO MEDIA</text>}>
        <Show when={!compact()} fallback={<text class={styles.title}>{props.title}</text>}>
          <row class={styles.top}>
            <box class={styles.art} style={{ width: `${size()}px`, height: `${size()}px` }}>
              <Show when={props.coverSrc} fallback={<Disc size={size()} face={props} />}>
                {(src) => <Image ariaHidden src={src()} class={styles.cover} />}
              </Show>
            </box>
            <column class={styles.info}>
              <text class={cx(styles.title, wide() && styles.large)}>{props.title}</text>
              <text class={styles.artist} style={{ color: props.appearance.polarity.mutedInk }}>
                {props.artist.toUpperCase()}
              </text>
              <Show when={wide()}>
                <Transport face={props} />
              </Show>
            </column>
          </row>
          <SeekTrack face={props}>
            {(ratio) => <Progress width={width()} face={props} ratio={ratio()} />}
          </SeekTrack>
        </Show>
        <Show when={!wide()}>
          <Transport face={props} />
        </Show>
      </Show>
    </column>
  );
}
function Disc(props: { size: number; face: MediaFacePropsV1 }) {
  const scene = createDrawing((buf) =>
    drawVinyl(buf, props.size, props.face.appearance.polarity.canvas),
  );
  return <vector ariaHidden canvas={scene} class={styles.cover} />;
}
function Progress(props: { width: number; face: MediaFacePropsV1; ratio: number }) {
  const scene = createDrawing((buf) =>
    drawProgress(buf, props.width, props.face.appearance.polarity.canvas, props.ratio),
  );
  return <vector ariaHidden canvas={scene} class={styles.cover} />;
}
