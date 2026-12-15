import { For } from "@hewel/zgui";
import type { LockWidgetSlot } from "../../topics.ts";
import type { ClockTimeV1, MediaFacePropsV1, Readout } from "../contracts.ts";
import styles from "./TrustedLockWidgets.module.css";

export interface TrustedLockWidgetsProps {
  readonly slots: readonly LockWidgetSlot[];
  readonly time: Pick<ClockTimeV1, "formattedDate">;
  readonly battery?: Readout<"battery.v1">;
  readonly weather?: Readout<"weather.v1">;
  readonly media?: Pick<MediaFacePropsV1, "status" | "title" | "artist">;
}
function widgetText(slot: LockWidgetSlot, props: TrustedLockWidgetsProps) {
  switch (slot) {
    case "date":
      return props.time.formattedDate;
    case "battery": {
      const b = props.battery;
      return b?.status === "ready"
        ? `${Math.round(b.percent)}% · ${b.stateLabel}`
        : "Battery unavailable";
    }
    case "weather": {
      const w = props.weather;
      return !w || w.status === "unavailable"
        ? "Weather unavailable"
        : `${w.temperatureC === undefined ? "" : `${Math.round(w.temperatureC)}° `}${w.condition ?? "Weather"}${w.status === "stale" ? " · Stale" : ""}`;
    }
    case "media": {
      const m = props.media;
      return !m || m.status === "empty"
        ? "No media"
        : [m.title, m.artist].filter(Boolean).join(" · ");
    }
  }
}
export function TrustedLockWidgets(props: TrustedLockWidgetsProps) {
  return (
    <row class={styles.strip}>
      <For each={props.slots}>
        {(slot) => (
          <text class={slot === "date" ? styles.date : styles.widget}>
            {widgetText(slot, props)}
          </text>
        )}
      </For>
    </row>
  );
}
