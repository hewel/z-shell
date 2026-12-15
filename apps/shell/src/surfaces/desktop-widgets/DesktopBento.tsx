import { For, createMemo, cx, onCleanup, untrack, type NativeNode } from "@hewel/zgui";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { BentoTile } from "../../bento/BentoTile.tsx";
import { DESKTOP_BENTO_GAP, measureBentoBox } from "../../bento/grid.ts";
import {
  calendarFromClock,
  renderFaceSafely,
  type ReadoutDataV1,
  type FaceBoxV1,
  type FaceAppearanceV1,
} from "../../faces/index.ts";
import { useShellStore } from "../../store.ts";
import {
  buildMonthCalendarGrid,
  computeMemoryBreakdown,
  selectHeadlineTempCelsius,
  selectPrimaryGpu,
  selectTelemetryHistoryWindow,
  type BentoTilePlacement,
} from "../../topics.ts";
import styles from "../DesktopWidgetsLayer.module.css";
import type { DesktopQuota } from "./AiQuota.tsx";
import { useNowPlaying } from "./NowPlaying.tsx";
import { useWidgetClock } from "./clock.ts";
import { batteryReadout, clockTime, faceAppearance, faceBox } from "./face-model.ts";
import type { WidgetGridMetrics } from "./geometry.ts";
import type { QuickTasksModel } from "./quick-tasks.ts";

const nothingFaces: Partial<Record<BentoTilePlacement["content"], string>> = {
  clock: "nothing:dot-stack",
  "clock-weather": "nothing:dot-stack",
  "calendar-agenda": "nothing:serif-date",
  "system-telemetry": "nothing:dot-telemetry",
  battery: "nothing:dot-telemetry",
  weather: "nothing:dot-telemetry",
  "now-playing": "nothing:media-card",
  photo: "nothing:photo-sticker",
  sticker: "nothing:photo-sticker",
};

interface Models {
  quota: DesktopQuota;
  tasks: QuickTasksModel;
}
interface Frame {
  box: FaceBoxV1;
  appearance: FaceAppearanceV1;
}

function Player(props: { tile: BentoTilePlacement; frame: Frame }) {
  const media = useNowPlaying();
  return () => {
    const player = media.player();
    const caps = player?.capabilities;
    const coverSrc = media.src();
    return renderFaceSafely("media", props.tile.face, {
      ...props.frame,
      status: !player ? "empty" : media.playing() ? "playing" : "paused",
      title: media.title() ?? "",
      artist: media.byline() ?? "",
      ...(coverSrc ? { coverSrc } : {}),
      get positionSec() {
        return (media.position() ?? 0) / 1e6;
      },
      durationSec: (media.length() ?? 0) / 1e6,
      canPrevious: !!caps?.can_go_previous,
      canPlayPause: !!(media.playing() ? caps?.can_pause : caps?.can_play),
      canNext: !!caps?.can_go_next,
      onPrevious: () => media.command("previous"),
      onPlayPause: () => media.command("play-pause"),
      onNext: () => media.command("next"),
      ...(caps?.can_seek ? { onSeek: media.seek } : {}),
    });
  };
}

function Clock(props: { tile: BentoTilePlacement; frame: Frame }) {
  const store = useShellStore();
  const format = createMemo(() => ({
    use24Hour: store.settings.data()?.bar.clock_24h !== false,
    showSeconds: !!store.settings.data()?.bar.clock_seconds,
  }));
  const now = useWidgetClock(() =>
    format().showSeconds ||
    props.tile.face === "nothing:analog" ||
    props.tile.face === "nothing:dot-stack"
      ? 1000
      : 60000,
  );
  const time = createMemo(() => clockTime(now(), format()));
  return () =>
    renderFaceSafely("clock", props.tile.face, {
      ...props.frame,
      format: format(),
      get time() {
        return time();
      },
    });
}

function ReadoutTile(
  props: Models & {
    tile: BentoTilePlacement;
    frame: Frame;
    content: Exclude<BentoTilePlacement["content"], "clock" | "clock-weather" | "now-playing">;
  },
) {
  const store = useShellStore();
  const content = untrack(() => props.content);
  const asset = () =>
    props.tile.asset ? store.theme.data()?.user_theme?.assets?.[props.tile.asset] : undefined;
  const image =
    content === "photo" || content === "sticker"
      ? useDaemonMedia(store.mediaClient, asset, {
          fetchCommand: "theme.fetch-blob",
          cache: store.themeMediaCache,
        })
      : undefined;
  const now = content === "calendar-agenda" ? useWidgetClock(() => 60000) : undefined;
  const data = createMemo<ReadoutDataV1>(() => {
    switch (content) {
      case "photo":
      case "sticker": {
        const imageSrc = image?.src();
        return {
          kind: "sticker.v1",
          isCutout: props.tile.shape === "cutout",
          ...(imageSrc
            ? { status: "ready", imageSrc }
            : { status: image?.error() ? "error" : asset() ? "loading" : "empty" }),
        };
      }
      case "weather":
        return { kind: "weather.v1", status: "unavailable" };
      case "battery":
        return batteryReadout(store.power.data());
      case "calendar-agenda": {
        const ms = now!();
        const time = clockTime(ms, { use24Hour: true, showSeconds: false });
        const month = new Date(ms).getMonth();
        const days = buildMonthCalendarGrid(time.year, month, {
          year: time.year,
          month: month + 1,
          day: time.day,
        });
        return {
          ...calendarFromClock(time),
          days: days.map(({ day, isToday, inMonth }) => ({ day, isToday, outside: !inMonth })),
        };
      }
      case "system-telemetry": {
        const s = store.telemetry.data();
        const h = selectTelemetryHistoryWindow(s, "60s");
        const gpuPercent = selectPrimaryGpu(s?.gpus)?.utilization_percent;
        const tempC = selectHeadlineTempCelsius(s);
        const history = [];
        if (h?.cpu_percent && h.memory_percent) {
          for (const [index, cpu] of h.cpu_percent.entries()) {
            const mem = h.memory_percent[index];
            if (cpu != null && mem != null) history.push({ cpu, mem });
          }
        }
        return {
          kind: "telemetry.v1",
          status: store.telemetry.status() === "error" ? "unavailable" : s ? "ready" : "loading",
          cpuPercent: s?.cpu_usage_percent ?? 0,
          memPercent: computeMemoryBreakdown(s?.memory)?.usedPercent ?? 0,
          ...(gpuPercent != null ? { gpuPercent } : {}),
          ...(tempC != null ? { tempC } : {}),
          history,
        };
      }
      case "keep-awake": {
        const idle = store.idle.data();
        return {
          kind: "simple.v1",
          title: "Keep awake",
          status: idle ? "ready" : "unavailable",
          value: idle?.caffeine ? "On" : "Off",
        };
      }
      case "ai-quota": {
        const quota = props.quota.data();
        const percent = quota?.quotas.find((q) => q.remainingPercent != null)?.remainingPercent;
        return {
          kind: "simple.v1",
          title: "AI quota",
          status:
            percent == null || quota?.offlineBlocked || quota?.lastError ? "unavailable" : "ready",
          value: `${Math.round(percent ?? 0)}%`,
          ...(quota?.stale ? { subtitle: "Stale reading" } : {}),
        };
      }
      case "quick-tasks": {
        const tasks = props.tasks.list()?.items;
        return {
          kind: "simple.v1",
          title: "Quick tasks",
          status: !tasks ? "unavailable" : tasks.length ? "ready" : "empty",
          value: `${tasks?.filter((t) => !t.done).length ?? 0} open`,
        };
      }
    }
  });
  return () =>
    renderFaceSafely("readout", props.tile.face, {
      ...props.frame,
      get data() {
        return data();
      },
      ...(content === "keep-awake"
        ? {
            onAction: () =>
              void store.invokePublic("idle.caffeine", { enabled: !store.idle.data()?.caffeine }),
          }
        : {}),
    });
}

export function DesktopBento(
  props: Models & {
    tiles: readonly BentoTilePlacement[];
    metrics: WidgetGridMetrics;
    track: (node: NativeNode) => () => void;
  },
) {
  const store = useShellStore();
  const grid = createMemo(() => {
    const { left, right, top, bottom } = props.metrics;
    let columns = 6,
      rows = 6;
    for (const tile of props.tiles) {
      columns = Math.max(columns, tile.x + tile.w);
      rows = Math.max(rows, tile.y + tile.h);
    }
    const gap = DESKTOP_BENTO_GAP;
    const unit = Math.max(
      1,
      Math.floor(
        Math.min(120, (right - left + gap) / columns - gap, (bottom - top + gap) / rows - gap),
      ),
    );
    return { columns, rows, unit, gap };
  });
  return (
    <For each={props.tiles} keyed={(tile) => `${tile.instance_id}:${tile.content}`}>
      {(item) => {
        const rect = createMemo(() => {
          const { x, y, w, h } = item();
          return measureBentoBox(x, y, w, h, grid());
        });
        const frame = createMemo(() => ({
          box: faceBox(item(), rect()),
          appearance: faceAppearance(store.resolvedAppearance(), item().polarity),
        }));
        // Content is part of the For key, so each adapter owns only its own subscriptions.
        const content = untrack(item).content;
        const tile = createMemo(() => {
          const placement = item();
          const face = nothingFaces[content];
          if (placement.face != null || !face) return placement;
          const { iconPack, motionProfile } = store.resolvedAppearance();
          return iconPack === "nothing" || motionProfile === "mechanical"
            ? { ...placement, face }
            : placement;
        });
        let release: (() => void) | undefined;
        onCleanup(() => release?.());
        return (
          <box
            testId={`bento-${item().instance_id}`}
            class={cx("zs-widget-tile", styles.bento)}
            data-widget-id={item().content}
            data-bento-face={tile().face ?? ""}
            style={{
              left: `${props.metrics.left + rect().x}px`,
              top: `${props.metrics.top + rect().y}px`,
              width: `${rect().width}px`,
              height: `${rect().height}px`,
            }}
          >
            <BentoTile
              box={rect()}
              shape={item().shape}
              polarity={item().polarity}
              appearance={store.resolvedAppearance()}
              align="stretch"
            >
              <box
                class={styles.face}
                ref={(node) => {
                  if (content === "now-playing" || content === "keep-awake")
                    release = props.track(node);
                }}
              >
                {content === "now-playing" ? (
                  <Player tile={tile()} frame={frame()} />
                ) : content === "clock" || content === "clock-weather" ? (
                  <Clock tile={tile()} frame={frame()} />
                ) : (
                  <ReadoutTile
                    content={content}
                    tile={tile()}
                    frame={frame()}
                    quota={props.quota}
                    tasks={props.tasks}
                  />
                )}
              </box>
            </BentoTile>
          </box>
        );
      }}
    </For>
  );
}
