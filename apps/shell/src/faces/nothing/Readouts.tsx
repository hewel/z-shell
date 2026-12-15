import { For, Image, Show, createMemo, cx } from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import { ReadoutAction } from "../Controls.tsx";
import type { Readout, ReadoutFacePropsV1 } from "../contracts.ts";
import { MaterialReadout } from "../material/Material.tsx";
import { createDrawing, drawBattery, drawTelemetry } from "./canvas.ts";
import styles from "./Readouts.module.css";

export function SerifDate(props: ReadoutFacePropsV1) {
  const matrix = () => props.box.rows > 1 && props.box.cols >= 2;
  const wide = () => matrix() && props.box.cols > 2 && props.box.width > props.box.height * 1.4;
  const height = () => props.box.height - 2 * props.box.safeInset - 2;
  return (
    <Show
      when={props.data.kind === "calendar.v1" && props.data}
      fallback={<MaterialReadout {...props} />}
    >
      {(data) => {
        const cell = () =>
          Math.floor(
            Math.min(
              (props.box.width - 2 * props.box.safeInset - 2 - (wide() ? height() : 0)) / 7 - 3,
              (height() * (wide() ? 0.92 : 0.52)) / Math.max(1, Math.ceil(data().days.length / 7)),
            ),
          );
        const days = createMemo(() => {
          const days = data().days;
          return Array.from({ length: Math.ceil(days.length / 7) }, (_, i) =>
            days.slice(i * 7, i * 7 + 7),
          );
        });
        return (
          <ReadoutAction face={props}>
            <box
              class={cx(styles.date, wide() && styles.wide)}
              style={{ color: props.appearance.polarity.ink }}
            >
              <column class={styles.center}>
                <text class={styles.meta}>
                  {`${data().weekdayShort} · ${data().monthLabel.slice(0, 3)}`.toUpperCase()}
                </text>
                <text
                  class={styles.day}
                  style={{
                    "--_day": `${Math.floor(Math.min(height() * (matrix() && !wide() ? 0.33 : 0.72), height() - (data().nextEvent && props.box.cols > 1 ? 32 : 16)))}px`,
                  }}
                >
                  {data().day}
                </text>
                <Show when={props.box.cols > 1 && (!matrix() || wide()) && data().nextEvent}>
                  {(event) => <text class={styles.caption}>{event()}</text>}
                </Show>
              </column>
              <Show when={matrix()}>
                <column
                  style={{
                    "--_cell": `${cell()}px`,
                    "--_number": `${Math.min(13, cell() * 0.7)}px`,
                  }}
                >
                  <For each={days()}>
                    {(week) => (
                      <row>
                        <For each={week}>
                          {(d) => (
                            <box
                              class={cx(styles.cell, d.outside && styles.outside)}
                              style={{
                                backgroundColor: d.isToday
                                  ? props.appearance.appearance.polarities.paper.accent
                                  : "transparent",
                                color: d.isToday
                                  ? props.appearance.appearance.polarities.paper.accentInk
                                  : props.appearance.polarity.ink,
                              }}
                            >
                              <text class={styles.number}>{d.day}</text>
                            </box>
                          )}
                        </For>
                      </row>
                    )}
                  </For>
                </column>
              </Show>
            </box>
          </ReadoutAction>
        );
      }}
    </Show>
  );
}
function History(props: { face: ReadoutFacePropsV1; data: Readout<"telemetry.v1"> }) {
  const width = () => props.face.box.width - 2 * props.face.box.safeInset - 2;
  const height = () => props.face.box.height - 2 * props.face.box.safeInset - 36;
  const chart = createDrawing((buf) =>
    drawTelemetry(
      buf,
      width(),
      height(),
      props.face.appearance.polarity.canvas,
      props.data.history,
    ),
  );
  return (
    <column class={styles.center}>
      <vector
        ariaHidden
        canvas={chart}
        style={{ width: `${width()}px`, height: `${height()}px` }}
      />
      <row class={styles.stats}>
        <text class={styles.stat}>{`CPU ${Math.round(props.data.cpuPercent)}%`}</text>
        <text
          class={styles.stat}
          style={{ color: props.face.appearance.polarity.mutedInk }}
        >{`RAM ${Math.round(props.data.memPercent)}%`}</text>
        <Show when={props.data.tempC !== undefined && width() >= 180}>
          <text class={styles.stat}>{`${props.data.tempC}°`}</text>
        </Show>
      </row>
    </column>
  );
}
function Battery(props: { face: ReadoutFacePropsV1; data: Readout<"battery.v1"> }) {
  const size = () =>
    Math.min(props.face.box.width, props.face.box.height) - 2 * props.face.box.safeInset - 2;
  const gauge = createDrawing((buf) =>
    drawBattery(
      buf,
      size(),
      props.face.appearance.polarity.canvas,
      props.data.percent,
      props.data.charging,
    ),
  );
  return (
    <row class={styles.stats}>
      <box class={styles.gauge} style={{ width: `${size()}px`, height: `${size()}px` }}>
        <vector ariaHidden class={styles.absolute} canvas={gauge} />
        <text
          class={styles.dots}
          style={{ fontSize: `${size() * 0.23}px` }}
        >{`${Math.round(props.data.percent)}%`}</text>
      </box>
      <Show when={props.face.box.cols > props.face.box.rows}>
        <column>
          <text class={styles.meta}>{props.data.stateLabel.toUpperCase()}</text>
          <text class={styles.caption}>{props.data.timeRemaining}</text>
        </column>
      </Show>
    </row>
  );
}
export function DotTelemetry(props: ReadoutFacePropsV1) {
  return (
    <Show
      when={
        props.data.kind === "battery.v1" ||
        props.data.kind === "telemetry.v1" ||
        props.data.kind === "weather.v1"
      }
      fallback={<MaterialReadout {...props} />}
    >
      <ReadoutAction face={props}>
        <column class={styles.center} style={{ color: props.appearance.polarity.ink }}>
          <Show
            when={
              "status" in props.data &&
              (props.data.status === "loading" || props.data.status === "unavailable") &&
              props.data.status
            }
          >
            {(status) => <text class={styles.meta}>{status().toUpperCase()}</text>}
          </Show>
          <Show
            when={props.data.kind === "telemetry.v1" && props.data.status === "ready" && props.data}
          >
            {(data) => <History face={props} data={data()} />}
          </Show>
          <Show
            when={props.data.kind === "battery.v1" && props.data.status === "ready" && props.data}
          >
            {(data) => <Battery face={props} data={data()} />}
          </Show>
          <Show
            when={
              props.data.kind === "weather.v1" && props.data.status !== "unavailable" && props.data
            }
          >
            {(d) => (
              <>
                <row class={styles.stats}>
                  <Show when={d().icon}>
                    {(icon) => (
                      <ShellIcon name={icon()} color={props.appearance.polarity.ink} size={28} />
                    )}
                  </Show>
                  <text
                    class={styles.dots}
                    style={{ fontSize: `${Math.min(74, props.box.height * 0.42)}px` }}
                  >
                    {d().temperatureC === undefined ? "—" : `${Math.round(d().temperatureC!)}°`}
                  </text>
                </row>
                <text class={styles.meta}>
                  {`${d().status === "stale" ? "STALE · " : ""}${d().condition ?? d().location ?? "Weather"}`.toUpperCase()}
                </text>
                <Show when={props.box.rows > 1 && d().condition}>
                  <text class={styles.caption}>{d().location}</text>
                </Show>
              </>
            )}
          </Show>
        </column>
      </ReadoutAction>
    </Show>
  );
}
export function PhotoSticker(props: ReadoutFacePropsV1) {
  return (
    <Show
      when={props.data.kind === "sticker.v1" && props.data}
      fallback={<MaterialReadout {...props} />}
    >
      {(data) => (
        <ReadoutAction face={props}>
          <Show
            when={data().status === "ready" && data().imageSrc}
            fallback={
              <text class={styles.meta}>
                {data().status === "ready" ? "NO IMAGE" : data().status.toUpperCase()}
              </text>
            }
          >
            {(src) => (
              <box
                class={styles.photo}
                style={{ width: `${props.box.width}px`, height: `${props.box.height}px` }}
              >
                <Image
                  class={cx(styles.absolute, data().isCutout ? styles.cutout : styles.cover)}
                  ariaLabel={data().caption ?? "Photo"}
                  src={src()}
                />
                <Show when={!data().isCutout && data().caption}>
                  {(caption) => (
                    <box
                      class={styles.legend}
                      style={{
                        backgroundColor: props.appearance.appearance.polarities.image.scrim,
                        color: props.appearance.appearance.polarities.image.ink,
                      }}
                    >
                      <text class={styles.meta}>{caption().toUpperCase()}</text>
                    </box>
                  )}
                </Show>
              </box>
            )}
          </Show>
        </ReadoutAction>
      )}
    </Show>
  );
}
