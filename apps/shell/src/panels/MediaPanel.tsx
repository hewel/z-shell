import {
  Button,
  For,
  Image,
  Show,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  getWindowRect,
  onCleanup,
  type Accessor,
} from "@hewel/zgui";
import { M3Collapsible } from "@z-shell/sdk/primitives";
import { registerFrameTicker, useDaemonMedia } from "@z-shell/sdk/zgui";
import { MediaEqIcon, ShellIcon } from "../icons.tsx";
import { SPRING_EPSILON, createM3Spring, createPhaseLoop, useMotionScheme } from "../motion.ts";
import {
  MEDIA_WAVE_FULL_END_PX,
  MEDIA_WAVE_SPEED_PX_PER_SEC,
  buildMediaWavePath,
} from "../shapes.ts";
import { useShellStore } from "../store.ts";
import {
  estimateMediaPositionUs,
  formatTrackTimeUs,
  isMediaPlayerAudible,
  resolveMediaProgressFraction,
  selectActiveMediaPlayer,
  type MediaPlayer,
} from "../topics.ts";
import styles from "./MediaPanel.module.css";

const primary = "var(--color-primary)";
const onPrimary = "var(--color-on-primary)";
const onPrimaryContainer = "var(--color-on-primary-container)";
const onSurface = "var(--color-on-surface)";
const muted = "var(--color-on-surface-variant)";
const tenSecondsUs = 10_000_000;
const positionTickMs = 250;

/**
 * Expressive-Budget Rule: wavy progress tracks are reserved strictly for MediaPanel.tsx.
 */
function WavyProgressTrack(props: {
  fraction: number | null;
  playing: boolean;
  canScrub: boolean;
  lengthUs: number | null;
  positionUs: number | null;
  onSetPosition: (positionUs: number) => void;
  onSeekOffset: (offsetUs: number) => void;
}) {
  const scheme = useMotionScheme();
  const waveAmplitude = createM3Spring(
    () => (props.playing && scheme() !== "reduced" ? 1 : 0),
    "defaultSpatial",
    { scheme },
  );
  const phase = createPhaseLoop(() => props.playing, MEDIA_WAVE_SPEED_PX_PER_SEC, scheme);
  const hasDuration = () => props.fraction !== null;
  const clamped = () => Math.max(0.03, Math.min(0.97, props.fraction ?? 0));
  const isFlat = () => !props.playing || scheme() === "reduced";
  // Track inner width is 340px (396 - 56 padding); viewBox 0..328 is centered at x=[6, 334].
  // Keep playheadX subpixel-accurate so the trailing wave end moves in lockstep with the thumb.
  const playheadX = () => clamped() * 340 - 6;
  const waveEnd = () => (hasDuration() ? playheadX() - 7 : MEDIA_WAVE_FULL_END_PX);
  const wavePath = createMemo(() => buildMediaWavePath(waveEnd(), waveAmplitude(), phase()));
  const restPct = () => `${Math.max(0, 100 - clamped() * 100 - 3.0).toFixed(3)}%`;

  return (
    <control
      testId="media-progress"
      role={props.canScrub ? "slider" : "progressIndicator"}
      ariaLabel="Track position"
      data-slider={props.canScrub ? "true" : null}
      data-progress={props.canScrub ? null : "true"}
      tabIndex={props.canScrub ? 0 : -1}
      ariaValueMin={0}
      ariaValueMax={props.lengthUs}
      ariaValueNow={props.positionUs}
      class={styles.progressControl}
      onPointerDown={(event) => {
        if (
          !event.primary ||
          !(event.button === "primary" || (event.button === null && event.pointerKind !== "mouse"))
        )
          return;
        const duration = props.lengthUs;
        if (!props.canScrub || duration == null || duration <= 0) return;
        const rect = getWindowRect(event.currentTarget);
        if (!rect || rect.width <= 0) return;
        const target = Math.max(0, Math.min(1, (event.position.x - rect.x) / rect.width));
        props.onSetPosition(Math.round(target * duration));
      }}
      onKeyDown={(event) => {
        if (!props.canScrub || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        props.onSeekOffset(event.key === "ArrowLeft" ? -tenSecondsUs : tenSecondsUs);
      }}
    >
      <Show when={wavePath().length > 0}>
        <vector
          ariaHidden
          d={wavePath()}
          viewBox="0 0 328 28"
          class={styles.wavyVector}
          data-flat={isFlat() ? "true" : "false"}
        />
      </Show>
      <Show when={hasDuration()}>
        <box
          ariaHidden
          class={styles.wavyRestTrack}
          data-flat={isFlat() ? "true" : "false"}
          style={{ width: restPct() }}
        >
          <Show when={clamped() < 0.94}>
            <box ariaHidden data-slider-stop-dot="true" class={styles.wavyStopDot} />
          </Show>
        </box>
        <box
          ariaHidden
          testId="media-progress-thumb"
          data-slider-thumb="true"
          class={styles.wavyThumb}
          style={{ left: `${(clamped() * 100).toFixed(3)}%` }}
        />
      </Show>
    </control>
  );
}

function TrackControls(props: { player: Accessor<MediaPlayer> }) {
  const { media, hostClient, invokePublic } = useShellStore();
  const { src } = useDaemonMedia(hostClient, () => media.data()?.cover, {
    fetchCommand: "media.fetch-blob",
  });
  const scheme = useMotionScheme();
  const [nowMs, setNowMs] = createSignal(Date.now());
  const positionDelay = createDelay();
  let unregisterPositionFrame: (() => void) | undefined;
  const stopPositionTicker = () => {
    positionDelay.cancel();
    unregisterPositionFrame?.();
    unregisterPositionFrame = undefined;
  };
  onCleanup(stopPositionTicker);

  const playing = () => props.player().playback_status === "playing";
  const length = () => {
    const raw = props.player().metadata.length_us;
    return raw != null && raw > 0 ? raw : null;
  };
  const positionClockMode = createMemo<"frame" | "timer" | "off">(() => {
    if (
      !playing() ||
      props.player().position_us == null ||
      props.player().position_updated_at_ms == null
    ) {
      return "off";
    }
    return scheme() === "reduced" ? "timer" : "frame";
  });
  createEffect(positionClockMode, (mode) => {
    stopPositionTicker();
    if (mode === "off") return;
    setNowMs(Date.now());
    if (mode === "frame") {
      // Ride the exact same vsync frame loop as the playing wave so playhead and trailing tip
      // advance continuously without 4Hz timer stepping.
      unregisterPositionFrame = registerFrameTicker(() => {
        setNowMs(Date.now());
        return true;
      });
      return;
    }
    const tick = () => {
      setNowMs(Date.now());
      positionDelay.schedule(positionTickMs, tick);
    };
    positionDelay.schedule(positionTickMs, tick);
  });

  const position = createMemo(() => estimateMediaPositionUs(props.player(), nowMs()));
  const canSeek = () => props.player().capabilities.can_seek;
  const canScrub = () => canSeek() && (length() ?? 0) > 0;
  const fraction = createMemo(() => resolveMediaProgressFraction(position(), length()));
  const canPlayPause = () =>
    playing() ? props.player().capabilities.can_pause : props.player().capabilities.can_play;

  function seek(offsetUs: number) {
    const current = props.player();
    if (current.capabilities.can_seek)
      void invokePublic("media.seek", { player_id: current.id, offset_us: offsetUs });
  }

  function setPosition(positionUs: number) {
    const current = props.player();
    if (current.capabilities.can_seek)
      void invokePublic("media.set-position", { player_id: current.id, position_us: positionUs });
  }

  return (
    <>
      <row class={styles.trackHeader}>
        <Show
          when={src()}
          fallback={
            <box class={cx(styles.coverTile, styles.coverFallback)}>
              <ShellIcon name="musicNote" size={28} color={primary} testId="media-cover-fallback" />
            </box>
          }
        >
          <Image testId="media-cover" src={src()} class={cx(styles.coverTile, styles.coverImage)} />
        </Show>
        <column class={styles.trackMetaCol}>
          <text testId="media-title" class={cx(styles.truncate, styles.trackTitle)}>
            {props.player().metadata.title ?? "Unknown track"}
          </text>
          <Show when={props.player().metadata.artists.length > 0}>
            <text class={cx(styles.truncate, styles.trackArtists)}>
              {props.player().metadata.artists.join(" · ")}
            </text>
          </Show>
          <Show when={props.player().metadata.album}>
            <text class={cx(styles.truncate, styles.trackAlbum)}>
              {props.player().metadata.album}
            </text>
          </Show>
        </column>
      </row>

      <column class={styles.progressCol}>
        <WavyProgressTrack
          fraction={fraction()}
          playing={playing()}
          canScrub={canScrub()}
          lengthUs={length()}
          positionUs={position()}
          onSetPosition={setPosition}
          onSeekOffset={seek}
        />
        <row class={styles.timeRow}>
          <text testId="media-time-position" data-tabular="true" class={styles.timeLabel}>
            {formatTrackTimeUs(position()) || "—"}
          </text>
          <text testId="media-time-length" data-tabular="true" class={styles.timeLabel}>
            {formatTrackTimeUs(length()) || "—"}
          </text>
        </row>
      </column>

      <row class={styles.transportRow}>
        <Button
          testId="media-seek-back"
          ariaLabel="Seek back 10 seconds"
          disabled={!canSeek()}
          data-disabled={!canSeek() ? "true" : "false"}
          onClick={() => seek(-tenSecondsUs)}
          class={styles.subTransportBtn}
        >
          <ShellIcon name="fastRewind" size={18} color={muted} />
        </Button>
        <Button
          testId="media-prev"
          ariaLabel="Previous track"
          disabled={!props.player().capabilities.can_go_previous}
          class={styles.skipBtn}
          onClick={() => {
            void invokePublic("media.previous", { player_id: props.player().id });
          }}
        >
          <ShellIcon name="skipPrev" size={20} color={onSurface} />
        </Button>
        <Button
          testId="media-play-pause"
          ariaLabel={playing() ? "Pause" : "Play"}
          disabled={!canPlayPause()}
          class={styles.playPauseBtn}
          onClick={() => {
            void invokePublic("media.play-pause", { player_id: props.player().id });
          }}
        >
          <ShellIcon name={playing() ? "pause" : "play"} size={22} color={onPrimary} />
        </Button>
        <Button
          testId="media-next"
          ariaLabel="Next track"
          disabled={!props.player().capabilities.can_go_next}
          class={styles.skipBtn}
          onClick={() => {
            void invokePublic("media.next", { player_id: props.player().id });
          }}
        >
          <ShellIcon name="skipNext" size={20} color={onSurface} />
        </Button>
        <Button
          testId="media-seek-forward"
          ariaLabel="Seek forward 10 seconds"
          disabled={!canSeek()}
          data-disabled={!canSeek() ? "true" : "false"}
          onClick={() => seek(tenSecondsUs)}
          class={styles.subTransportBtn}
        >
          <ShellIcon name="fastForward" size={18} color={muted} />
        </Button>
      </row>
    </>
  );
}

function SinkChevron(props: { readonly open: boolean; readonly color: string }) {
  const scheme = useMotionScheme();
  const deg = createM3Spring(() => (props.open ? 180 : 0), "fastSpatial", {
    scheme,
    epsilon: SPRING_EPSILON.deg,
  });
  return (
    <box
      ariaHidden
      class={styles.sinkChevron}
      style={{
        transform: scheme() === "reduced" ? "none" : `rotate(${deg().toFixed(1)}deg)`,
      }}
    >
      <ShellIcon name="expandMore" size={14} color={props.color} />
    </box>
  );
}

export function MediaPanel() {
  const { media, audio, invokePublic, openQuickSettingsSubpage } = useShellStore();
  const [sinkPickerOpen, setSinkPickerOpen] = createSignal(false);
  const activePlayer = createMemo(() => selectActiveMediaPlayer(media.data()));
  const activePlayerId = createMemo(() => activePlayer()?.id ?? null);
  let lastRefreshedPlayerId: string | null = null;
  createEffect(activePlayerId, (playerId) => {
    if (playerId && playerId !== lastRefreshedPlayerId) {
      lastRefreshedPlayerId = playerId;
      void invokePublic("media.refresh", { player_id: playerId });
    } else if (!playerId) {
      lastRefreshedPlayerId = null;
    }
  });
  const players = () => media.data()?.players ?? [];
  const sinks = () => audio.data()?.sinks ?? [];
  const defaultSinkName = () => audio.data()?.default_sink ?? null;
  const sink = createMemo(() => {
    const snapshot = audio.data();
    return (
      snapshot?.sinks.find((device) => device.name === snapshot.default_sink)?.description ??
      "Audio"
    );
  });

  return (
    <column testId="panel-media" class={styles.panel}>
      <column class={styles.card}>
        <row class={styles.topBar}>
          <Show
            when={players().length > 0}
            fallback={<text class={styles.mediaFallbackTitle}>Media</text>}
          >
            <row class={styles.playersRow}>
              <For each={players()} keyed={(player) => player.id}>
                {(player) => {
                  const active = () => player().id === activePlayer()?.id;
                  return (
                    <Button
                      testId={`media-player-${player().id}`}
                      selected={active()}
                      data-active={active() ? "true" : "false"}
                      onClick={() => {
                        void invokePublic("media.select-player", { player_id: player().id });
                      }}
                      class={cx(styles.pill, styles.playerPill)}
                    >
                      <MediaEqIcon
                        active={isMediaPlayerAudible(player(), audio.data())}
                        size={12}
                        color={active() ? onPrimaryContainer : muted}
                        testId={`media-player-eq-${player().id}`}
                      />
                      <text class={styles.truncate}>{player().identity}</text>
                    </Button>
                  );
                }}
              </For>
            </row>
          </Show>
          <Button
            testId="media-sink-toggle"
            ariaLabel={`Audio output: ${sink()}`}
            expanded={sinkPickerOpen()}
            selected={sinkPickerOpen()}
            data-open={sinkPickerOpen() ? "true" : "false"}
            onClick={() => setSinkPickerOpen((open) => !open)}
            class={cx(styles.pill, styles.sinkToggle)}
          >
            <ShellIcon
              name="headphones"
              size={14}
              color={sinkPickerOpen() ? onPrimaryContainer : primary}
            />
            <text class={cx(styles.truncate, styles.sinkLabel)}>{sink()}</text>
            <SinkChevron
              open={sinkPickerOpen()}
              color={sinkPickerOpen() ? onPrimaryContainer : muted}
            />
          </Button>
        </row>

        <M3Collapsible open={sinkPickerOpen()} estimatedHeight={156}>
          <column testId="media-sink-drawer" class={styles.sinkDrawer}>
            <row class={styles.sinkDrawerHeader}>
              <text class={styles.sinkDrawerHeading}>AUDIO OUTPUT</text>
              <Button
                testId="media-sound-settings"
                onClick={() => openQuickSettingsSubpage("sound")}
                class={styles.soundSettingsBtn}
              >
                <text>Sound settings →</text>
              </Button>
            </row>
            <scroll class={styles.sinkScroll}>
              <column class={styles.sinkList}>
                <For
                  each={sinks()}
                  keyed={(device) => device.index}
                  fallback={<text class={styles.sinkEmpty}>No audio output devices</text>}
                >
                  {(device) => {
                    const isDefault = () => device().name === defaultSinkName();
                    const label = () => device().description || device().name;
                    return (
                      <Button
                        testId={`media-sink-${device().index}`}
                        selected={isDefault()}
                        data-selected={isDefault() ? "true" : "false"}
                        ariaLabel={`Use audio output ${label()}`}
                        onClick={() => {
                          void invokePublic("audio.set-default", {
                            kind: "sink",
                            index: device().index,
                          });
                        }}
                        class={styles.sinkItem}
                      >
                        <ShellIcon
                          name={isDefault() ? "check" : "volumeHigh"}
                          size={14}
                          color={isDefault() ? onPrimaryContainer : muted}
                        />
                        <text
                          class={cx(styles.truncate, styles.sinkItemName)}
                          data-selected={isDefault() ? "true" : "false"}
                        >
                          {label()}
                        </text>
                        <text
                          data-tabular="true"
                          class={styles.sinkItemVol}
                          data-selected={isDefault() ? "true" : "false"}
                        >
                          {`${Math.round(device().volume * 100)}%`}
                        </text>
                      </Button>
                    );
                  }}
                </For>
              </column>
            </scroll>
          </column>
        </M3Collapsible>

        <Show
          when={activePlayer()}
          fallback={
            <column testId="media-idle-empty" class={styles.emptyCard}>
              <box ariaHidden class={styles.emptyIconWell}>
                <ShellIcon name="musicNote" size={20} color={primary} />
              </box>
              <text class={styles.emptyTitle}>Nothing playing</text>
              <text class={styles.emptySubtitle}>Start music or video in any MPRIS app</text>
            </column>
          }
        >
          {(player) => <TrackControls player={player} />}
        </Show>
      </column>
    </column>
  );
}
