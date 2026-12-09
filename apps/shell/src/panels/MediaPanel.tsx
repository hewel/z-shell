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
  onCleanup,
  type Accessor,
  type NativeWheelEvent,
} from "@hewel/zgui";
import { M3Collapsible } from "@z-shell/sdk/primitives";
import { registerFrameTicker, useDaemonMedia } from "@z-shell/sdk/zgui";
import { WavyProgressTrack } from "../components/WavyProgressTrack.tsx";
import { MediaEqIcon, ShellIcon } from "../icons.tsx";
import { SPRING_EPSILON, createM3Spring, useMotionScheme } from "../motion.ts";
import { useShellStore } from "../store.ts";
import {
  estimateMediaPositionUs,
  formatTrackTimeUs,
  isMediaPlayerAudible,
  resolveMediaProgressFraction,
  selectActiveMediaPlayer,
  type MediaPlayer,
  type PlaybackStatus,
} from "../topics.ts";
import styles from "./MediaPanel.module.css";

const primary = "var(--color-primary)";
const onPrimary = "var(--color-on-primary)";
const onPrimaryContainer = "var(--color-on-primary-container)";
const onSurface = "var(--color-on-surface)";
const muted = "var(--color-on-surface-variant)";
const tenSecondsUs = 10_000_000;
const positionTickMs = 250;
const SOURCE_WHEEL_STEP_PX = 36;
const SOURCE_WHEEL_COALESCE_MS = 140;
const SOURCE_WHEEL_RESET_MS = 280;

type MediaDrawer = "sources" | "sinks";

function formatPlaybackStatus(status: PlaybackStatus): string {
  switch (status) {
    case "playing":
      return "Playing";
    case "paused":
      return "Paused";
    case "stopped":
      return "Stopped";
    default:
      return "Idle";
  }
}

function formatSourcePreview(player: MediaPlayer): string {
  const parts: string[] = [];
  if (player.metadata.title) parts.push(player.metadata.title);
  if (player.metadata.artists.length > 0) parts.push(player.metadata.artists.join(" · "));
  if (parts.length > 0) return parts.join(" · ");
  return player.metadata.album ?? "No track info";
}

function TrackControls(props: { player: Accessor<MediaPlayer> }) {
  const { media, mediaClient, invokePublic } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => media.data()?.cover, {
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
          testId="media-progress"
          fraction={fraction()}
          playing={playing()}
          lengthUs={length()}
          positionUs={position()}
          seek={canScrub() ? { setPosition, seekBy: seek } : undefined}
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

function DrawerChevron(props: { readonly open: boolean; readonly color: string }) {
  const scheme = useMotionScheme();
  const deg = createM3Spring(() => (props.open ? 180 : 0), "fastSpatial", {
    scheme,
    epsilon: SPRING_EPSILON.deg,
  });
  return (
    <box
      ariaHidden
      class={styles.drawerChevron}
      style={{
        transform: scheme() === "reduced" ? "none" : `rotate(${deg().toFixed(1)}deg)`,
      }}
    >
      <ShellIcon
        name={scheme() === "reduced" && props.open ? "expandLess" : "expandMore"}
        size={14}
        color={props.color}
      />
    </box>
  );
}

export function MediaPanel() {
  const { media, audio, invokePublic, openQuickSettingsSubpage } = useShellStore();
  const [drawer, setDrawer] = createSignal<MediaDrawer | null>(null);
  const [renderedDrawer, setRenderedDrawer] = createSignal<MediaDrawer>("sinks");
  const [pendingPlayerId, setPendingPlayerId] = createSignal<string | null>(null);

  const players = () => media.data()?.players ?? [];

  // Reconcile optimistic selection against the next daemon snapshot (including disappeared players).
  createEffect(
    () => media.data(),
    () => {
      setPendingPlayerId(null);
    },
  );

  const activePlayer = createMemo(() => {
    const list = players();
    const pending = pendingPlayerId();
    if (pending) {
      const match = list.find((candidate) => candidate.id === pending);
      if (match) return match;
    }
    return selectActiveMediaPlayer(media.data());
  });
  const activePlayerId = createMemo(() => activePlayer()?.id ?? null);

  createEffect(
    () => players().length < 2,
    (singleOrIdle) => {
      if (singleOrIdle && drawer() === "sources") {
        setDrawer(null);
      }
    },
  );

  let lastRefreshedPlayerId: string | null = null;
  createEffect(activePlayerId, (playerId) => {
    if (playerId && playerId !== lastRefreshedPlayerId) {
      lastRefreshedPlayerId = playerId;
      void invokePublic("media.refresh", { player_id: playerId });
    } else if (!playerId) {
      lastRefreshedPlayerId = null;
    }
  });

  const sinks = () => audio.data()?.sinks ?? [];
  const defaultSinkName = () => audio.data()?.default_sink ?? null;
  const sink = createMemo(() => {
    const snapshot = audio.data();
    return (
      snapshot?.sinks.find((device) => device.name === snapshot.default_sink)?.description ??
      "Audio"
    );
  });

  const toggleDrawer = (target: MediaDrawer) => {
    setDrawer((current) => {
      if (current === target) return null;
      setRenderedDrawer(target);
      return target;
    });
  };

  const selectPlayer = (playerId: string) => {
    setPendingPlayerId(playerId);
    void invokePublic("media.select-player", { player_id: playerId });
  };

  let wheelAccum = 0;
  let lastWheelAtMs = 0;
  let lastCycleAtMs = Number.NEGATIVE_INFINITY;

  const handleSourceWheel = (event: NativeWheelEvent) => {
    const list = players();
    if (list.length < 2) return;
    if (event.scrollPhase === "momentum" || event.scrollPhase === "ended") {
      wheelAccum = 0;
      return;
    }
    const raw = Math.abs(event.delta.y) >= Math.abs(event.delta.x) ? event.delta.y : event.delta.x;
    if (raw === 0) return;
    event.preventDefault();
    event.stopPropagation();

    const now = Date.now();
    let step = 0;
    if (event.delta.unit === "lines") {
      wheelAccum = 0;
      step = Math.sign(raw);
    } else {
      if (now - lastCycleAtMs < SOURCE_WHEEL_COALESCE_MS) {
        wheelAccum = 0;
        lastWheelAtMs = now;
        return;
      }
      if (now - lastWheelAtMs > SOURCE_WHEEL_RESET_MS || Math.sign(raw) !== Math.sign(wheelAccum)) {
        wheelAccum = 0;
      }
      lastWheelAtMs = now;
      wheelAccum += raw;
      if (Math.abs(wheelAccum) >= SOURCE_WHEEL_STEP_PX) {
        step = Math.sign(wheelAccum);
        wheelAccum = 0;
        lastCycleAtMs = now;
      }
    }
    if (step === 0) return;

    const currentId = activePlayer()?.id ?? null;
    const currentIndex = Math.max(
      0,
      list.findIndex((candidate) => candidate.id === currentId),
    );
    const nextIndex = (currentIndex + step + list.length) % list.length;
    const nextPlayer = list[nextIndex];
    if (nextPlayer && nextPlayer.id !== currentId) {
      selectPlayer(nextPlayer.id);
    }
  };

  const activeDrawer = () => drawer() ?? renderedDrawer();
  const sourcePillAccent = () => drawer() !== "sinks";

  return (
    <column testId="panel-media" class={styles.panel}>
      <column class={styles.card}>
        <row class={styles.topBar}>
          <Show
            when={activePlayer()}
            fallback={
              <text testId="media-idle-title" class={styles.mediaFallbackTitle}>
                Media
              </text>
            }
          >
            {(active) => (
              <Show
                when={players().length >= 2}
                fallback={
                  <row
                    testId={`media-player-${active().id}`}
                    ariaLabel={`Active media source: ${active().identity}`}
                    class={cx(styles.pill, styles.singleSourcePill)}
                  >
                    <MediaEqIcon
                      active={isMediaPlayerAudible(active(), audio.data())}
                      size={12}
                      color={onPrimaryContainer}
                      testId={`media-player-eq-${active().id}`}
                    />
                    <text class={cx(styles.truncate, styles.sourceLabel)}>{active().identity}</text>
                  </row>
                }
              >
                <Button
                  testId="media-source-toggle"
                  ariaLabel={`Playback source: ${active().identity}, ${players().length} sources`}
                  expanded={drawer() === "sources"}
                  selected={drawer() === "sources"}
                  data-accent={sourcePillAccent() ? "true" : "false"}
                  data-open={drawer() === "sources" ? "true" : "false"}
                  onClick={() => toggleDrawer("sources")}
                  onWheel={handleSourceWheel}
                  class={cx(styles.pill, styles.sourceToggle)}
                >
                  <MediaEqIcon
                    active={isMediaPlayerAudible(active(), audio.data())}
                    size={12}
                    color={sourcePillAccent() ? onPrimaryContainer : muted}
                    testId={`media-player-eq-${active().id}`}
                  />
                  <text class={cx(styles.truncate, styles.sourceLabel)}>{active().identity}</text>
                  <row
                    testId="media-source-count"
                    class={styles.sourceCountBadge}
                    data-accent={sourcePillAccent() ? "true" : "false"}
                  >
                    <text
                      data-tabular="true"
                      class={styles.sourceCountText}
                      data-accent={sourcePillAccent() ? "true" : "false"}
                    >
                      {players().length}
                    </text>
                  </row>
                  <DrawerChevron
                    open={drawer() === "sources"}
                    color={sourcePillAccent() ? onPrimaryContainer : muted}
                  />
                </Button>
              </Show>
            )}
          </Show>

          <Button
            testId="media-sink-toggle"
            ariaLabel={`Audio output: ${sink()}`}
            expanded={drawer() === "sinks"}
            selected={drawer() === "sinks"}
            data-open={drawer() === "sinks" ? "true" : "false"}
            onClick={() => toggleDrawer("sinks")}
            class={cx(styles.pill, styles.sinkToggle)}
          >
            <ShellIcon
              name="headphones"
              size={14}
              color={drawer() === "sinks" ? onPrimaryContainer : primary}
            />
            <text class={cx(styles.truncate, styles.sinkLabel)}>{sink()}</text>
            <DrawerChevron
              open={drawer() === "sinks"}
              color={drawer() === "sinks" ? onPrimaryContainer : muted}
            />
          </Button>
        </row>

        <M3Collapsible open={drawer() !== null} estimatedHeight={176}>
          <Show
            when={activeDrawer() === "sources"}
            fallback={
              <column testId="media-sink-drawer" class={styles.drawer}>
                <row class={styles.drawerHeader}>
                  <text class={styles.drawerHeading}>Audio output</text>
                  <Button
                    testId="media-sound-settings"
                    onClick={() => openQuickSettingsSubpage("sound")}
                    class={styles.soundSettingsBtn}
                  >
                    <text>Sound settings →</text>
                  </Button>
                </row>
                <scroll class={styles.drawerScroll}>
                  <column class={styles.drawerList}>
                    <For
                      each={sinks()}
                      keyed={(device) => device.index}
                      fallback={<text class={styles.drawerEmpty}>No audio output devices</text>}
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
            }
          >
            <column testId="media-sources-drawer" class={styles.drawer}>
              <row class={styles.drawerHeader}>
                <text class={styles.drawerHeading}>Playback sources</text>
                <text class={styles.drawerHint}>Scroll pill to cycle</text>
              </row>
              <scroll class={styles.drawerScroll}>
                <column class={styles.drawerList}>
                  <For each={players()} keyed={(player) => player.id}>
                    {(player) => {
                      const isActive = () => player().id === activePlayer()?.id;
                      const status = () => formatPlaybackStatus(player().playback_status);
                      const preview = () => formatSourcePreview(player());
                      const audible = () => isMediaPlayerAudible(player(), audio.data());
                      return (
                        <Button
                          testId={`media-source-${player().id}`}
                          selected={isActive()}
                          data-active={isActive() ? "true" : "false"}
                          ariaLabel={`Switch playback source to ${player().identity}, ${status()}`}
                          onClick={() => selectPlayer(player().id)}
                          class={styles.sourceItem}
                        >
                          <Show
                            when={isActive() || player().playback_status === "playing"}
                            fallback={
                              <ShellIcon
                                name="musicNote"
                                size={14}
                                color={isActive() ? onPrimaryContainer : muted}
                              />
                            }
                          >
                            <MediaEqIcon
                              active={audible()}
                              size={14}
                              color={isActive() ? onPrimaryContainer : primary}
                            />
                          </Show>
                          <column class={styles.sourceItemMeta}>
                            <text
                              class={cx(styles.truncate, styles.sourceItemName)}
                              data-active={isActive() ? "true" : "false"}
                            >
                              {player().identity}
                            </text>
                            <text
                              class={cx(styles.truncate, styles.sourceItemTrack)}
                              data-active={isActive() ? "true" : "false"}
                            >
                              {preview()}
                            </text>
                          </column>
                          <row class={styles.sourceItemTrailing}>
                            <text
                              class={styles.sourceItemStatus}
                              data-active={isActive() ? "true" : "false"}
                            >
                              {status()}
                            </text>
                            <Show when={isActive()}>
                              <ShellIcon
                                name="check"
                                size={14}
                                color={isActive() ? onPrimaryContainer : muted}
                              />
                            </Show>
                          </row>
                        </Button>
                      );
                    }}
                  </For>
                </column>
              </scroll>
            </column>
          </Show>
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
