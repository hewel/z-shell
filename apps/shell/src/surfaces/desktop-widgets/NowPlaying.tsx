import { Image, Show, createMemo, cx } from "@hewel/zgui";
import { M3IconButton } from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { WavyProgressTrack } from "../../components/WavyProgressTrack.tsx";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  estimateMediaPositionUs,
  formatTrackTimeUs,
  resolveMediaProgressFraction,
  selectActiveMediaPlayer,
} from "../../topics.ts";
import { useWidgetClock } from "./clock.ts";
import styles from "./Widgets.module.css";

export function useNowPlaying() {
  const { media, mediaClient, invokePublic } = useShellStore();
  const player = createMemo(() => selectActiveMediaPlayer(media.data()));
  const title = createMemo(() => {
    const active = player();
    return active?.metadata.title?.trim() || active?.identity;
  });
  const byline = () => {
    const active = player();
    if (!active) return undefined;
    const artists = active.metadata.artists.join(", ");
    return artists || (active.identity !== title() ? active.identity : undefined);
  };
  const sourceCount = () => media.data()?.players.length ?? 0;
  const { src } = useDaemonMedia(mediaClient, () => (player() ? media.data()?.cover : null), {
    fetchCommand: "media.fetch-blob",
  });
  const length = () => {
    const value = player()?.metadata.length_us;
    return value && value > 0 ? value : null;
  };
  const playing = () => player()?.playback_status === "playing";
  const now = useWidgetClock(() =>
    playing() && player()?.position_updated_at_ms != null && player()?.position_us != null
      ? 250
      : false,
  );
  const position = createMemo(() => estimateMediaPositionUs(player(), now()));
  const fraction = () =>
    position() === null ? null : resolveMediaProgressFraction(position(), length());
  const command = (action: "previous" | "play-pause" | "next") => {
    const id = player()?.id;
    if (id) void invokePublic(`media.${action}`, { player_id: id });
  };
  const seek = (ratio: number) => {
    const current = player();
    const duration = length();
    if (current?.capabilities.can_seek && duration)
      void invokePublic("media.set-position", {
        player_id: current.id,
        position_us: Math.round(duration * ratio),
      });
  };
  return {
    player,
    title,
    byline,
    sourceCount,
    src,
    length,
    playing,
    position,
    fraction,
    command,
    seek,
  };
}

export function NowPlaying() {
  const { player, title, byline, sourceCount, src, length, playing, position, fraction, command } =
    useNowPlaying();
  return (
    <Show
      when={player()}
      fallback={
        <column class={cx("zs-widget-media", styles.empty)}>
          <ShellIcon name="musicNote" size={28} color="var(--widget-muted)" />
          <text class={cx("zs-widget-title", styles.title)}>Nothing playing</text>
        </column>
      }
    >
      {(active) => (
        <column class={cx("zs-widget-media", styles.stack)}>
          <row class={cx("zs-widget-header", styles.mediaHeader)}>
            <box class={styles.artwork}>
              <Show
                when={src()}
                fallback={<ShellIcon name="musicNote" size={22} color="var(--widget-accent)" />}
              >
                {(cover) => <Image src={cover()} ariaHidden class={styles.cover} />}
              </Show>
            </box>
            <column class={styles.mediaText}>
              <text class={cx("zs-widget-title", styles.title)}>{title()}</text>
              <Show when={byline()}>
                {(label) => <text class={styles.ellipsis}>{label()}</text>}
              </Show>
            </column>
            <Show when={sourceCount() > 1}>
              <row class={styles.badge} ariaLabel={`${sourceCount()} media sources`}>
                <ShellIcon name="mediaEq" size={12} color="var(--color-on-primary-container)" />
                <text data-tabular="true">{sourceCount()}</text>
              </row>
            </Show>
          </row>
          <WavyProgressTrack
            testId="widget-media-progress"
            fraction={fraction()}
            playing={playing()}
            lengthUs={length()}
            positionUs={position()}
          />
          <row class={styles.between}>
            <text class={styles.secondary} data-tabular="true">
              {formatTrackTimeUs(position()) || "—"} / {formatTrackTimeUs(length()) || "—"}
            </text>
            <row class={styles.inline}>
              <M3IconButton
                size="sm"
                variant="standard"
                ariaLabel="Previous track"
                testId="widget-media-previous"
                disabled={!active().capabilities.can_go_previous}
                onClick={() => command("previous")}
              >
                <ShellIcon name="skipPrev" size={16} color="var(--widget-ink)" />
              </M3IconButton>
              <M3IconButton
                selected={playing()}
                size="sm"
                variant="filled"
                ariaLabel={playing() ? "Pause" : "Play"}
                testId="widget-media-play-pause"
                disabled={
                  !(playing() ? active().capabilities.can_pause : active().capabilities.can_play)
                }
                onClick={() => command("play-pause")}
              >
                <ShellIcon name={playing() ? "pause" : "play"} size={17} color="currentColor" />
              </M3IconButton>
              <M3IconButton
                size="sm"
                variant="standard"
                ariaLabel="Next track"
                testId="widget-media-next"
                disabled={!active().capabilities.can_go_next}
                onClick={() => command("next")}
              >
                <ShellIcon name="skipNext" size={16} color="var(--widget-ink)" />
              </M3IconButton>
            </row>
          </row>
        </column>
      )}
    </Show>
  );
}
