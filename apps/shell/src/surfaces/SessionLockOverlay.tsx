import { shellThemeRootAttrs } from "../theme.ts";
import {
  Button,
  For,
  Image,
  SessionLockSurface,
  Show,
  TextField,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  flush,
  focus,
  getSessionGeneration,
  onCleanup,
  requestSessionLock,
  untrack,
  useCapsLock,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeNode,
  type SessionLockRequest,
} from "@hewel/zgui";
import type { ZShellClient } from "@z-shell/sdk";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { WavyProgressTrack } from "../components/WavyProgressTrack.tsx";
import { MediaEqIcon, ShellIcon, type ShellIconName } from "../icons.tsx";
import {
  SPRING_EPSILON,
  createM3Spring,
  createPhaseLoop,
  createPresence,
  useMotionScheme,
} from "../motion.ts";
import { LOCK_MORPH_SHAPES, SHELL_ROSETTE_CLIP_104, SHELL_ROSETTE_PATH } from "../shapes.ts";
import { useShellStore } from "../store.ts";
import {
  estimateMediaPositionUs,
  formatBarClock,
  formatFullDate,
  formatSurfaceName,
  formatTrackTimeUs,
  resolveMediaProgressFraction,
  resolveMonitorWallpaper,
  resolveMonitorLogicalSize,
  selectActiveMediaPlayer,
  type ConsumedLockSnapshot,
  type LockSnapshot,
  type MediaPlayer,
  type UnlockApproval,
} from "../topics.ts";
import { useWidgetClock } from "./desktop-widgets/clock.ts";
import { TrustedLockClock } from "../faces/lock/TrustedLockClock.tsx";
import { TrustedLockWidgets } from "../faces/lock/TrustedLockWidgets.tsx";
import {
  batteryReadout,
  clockTime,
  defaultLock,
  faceAppearance,
} from "./desktop-widgets/face-model.ts";
import styles from "./SessionLockOverlay.module.css";

type LockScope = { readonly lockId: number; readonly daemonId: string };
type ActiveLock = LockScope & { readonly request: SessionLockRequest; confirmed: boolean };
type ReleasingLock = LockScope & {
  readonly request: SessionLockRequest;
  readonly generation: number;
  readonly host: ZShellClient;
};
type LockOutcome = LockScope & { readonly state: "locked" | "refused" | "finished" };

type LockControls = {
  readonly cycle: Accessor<ActiveLock | null>;
  readonly clear: () => void;
  readonly password: Accessor<string>;
  readonly setPassword: (value: string) => void;
  readonly authenticating: Accessor<boolean>;
  readonly disabled: Accessor<boolean>;
  readonly sleepHold: Accessor<boolean>;
  readonly error: Accessor<string | null>;
  readonly submit: () => Promise<void>;
};

type PowerAction = "reboot" | "poweroff";
const MORPH_SEQUENCE = [
  LOCK_MORPH_SHAPES.Cookie4,
  LOCK_MORPH_SHAPES.Clover4,
  LOCK_MORPH_SHAPES.Sunny,
  LOCK_MORPH_SHAPES.Circle,
  LOCK_MORPH_SHAPES.Cookie6,
  LOCK_MORPH_SHAPES.Flower5,
] as const;
const dotSlots = Array.from({ length: 16 }, (_, index) => ({
  index,
  shape: MORPH_SEQUENCE[index % MORPH_SEQUENCE.length]!,
}));

function MorphPasswordDot(props: {
  readonly d: string;
  readonly viewBox: string;
  readonly visible: Accessor<boolean>;
  readonly error?: Accessor<boolean>;
}): NativeChild {
  const scheme = useMotionScheme();
  const presence = createPresence(() => props.visible(), {
    scheme,
    enterRole: "fastSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
    overrideScheme: "expressive",
  });
  const scale = () => (props.visible() ? 0.2 + presence.progress() * 0.8 : presence.progress());
  const deg = () => (props.visible() ? (1 - presence.progress()) * -45 : 0);
  return (
    <Show when={presence.mounted()}>
      <vector
        ariaHidden
        d={props.d}
        viewBox={props.viewBox}
        data-error={props.error?.() ? "true" : "false"}
        class={styles.morphDot}
        style={{
          opacity: Math.max(0, Math.min(1, presence.opacity())),
          transform:
            scheme() === "reduced"
              ? "none"
              : `scale(${scale().toFixed(4)}) rotate(${deg().toFixed(1)}deg)`,
        }}
      />
    </Show>
  );
}

function LockButton(props: {
  readonly id: string;
  readonly label: string;
  readonly icon: ShellIconName;
  readonly action: () => void;
  readonly transport?: boolean;
}) {
  return (
    <Button
      testId={`lock-${props.id}`}
      ariaLabel={props.label}
      class={styles.iconButton}
      onPointerDown={(event) => {
        if (props.transport) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClick={(event) => {
        if (props.transport) event.stopPropagation();
        props.action();
      }}
    >
      <ShellIcon name={props.icon} size={16} color="currentColor" />
    </Button>
  );
}

function PowerRail(props: {
  readonly confirming: Accessor<PowerAction | null>;
  readonly confirm: (action: PowerAction | null) => void;
}) {
  const { invokeHostResult, invokePublic } = useShellStore();
  return (
    <row class={styles.powerRail} testId="lock-power-rail">
      <Show
        when={props.confirming()}
        fallback={
          <>
            <LockButton
              id="display-off"
              label="Display Off"
              icon="desktop"
              action={() =>
                void invokePublic("wayland.display_power.set", {
                  output_instance_id: "all",
                  mode: "off",
                })
              }
            />
            <LockButton
              id="suspend"
              label="Suspend"
              icon="sleep"
              action={() => void invokeHostResult("host.suspend", {})}
            />
            <LockButton
              id="reboot"
              label="Reboot"
              icon="reboot"
              action={() => props.confirm("reboot")}
            />
            <LockButton
              id="poweroff"
              label="Power Off"
              icon="power"
              action={() => props.confirm("poweroff")}
            />
          </>
        }
      >
        {(action) => (
          <>
            <text class={styles.small}>{action() === "reboot" ? "Reboot?" : "Power off?"}</text>
            <LockButton
              id="power-cancel"
              label="Cancel"
              icon="close"
              action={() => props.confirm(null)}
            />
            <LockButton
              id="power-confirm"
              label="Confirm"
              icon="check"
              action={() => {
                const command = action() === "reboot" ? "power.reboot" : "power.poweroff";
                props.confirm(null);
                void invokeHostResult(command, {});
              }}
            />
          </>
        )}
      </Show>
    </row>
  );
}

function LockMedia(props: {
  readonly player: Accessor<MediaPlayer>;
  readonly cover: Accessor<string | undefined>;
  readonly compact: boolean;
  readonly refocus: () => void;
}) {
  const { invokePublic } = useShellStore();
  const playing = () => props.player().playback_status === "playing";
  const length = () => props.player().metadata.length_us ?? 0;
  const artists = () => props.player().metadata.artists.join(", ");
  const now = useWidgetClock(() =>
    !props.compact && playing() && length() > 0 && props.player().position_updated_at_ms != null
      ? 1000
      : false,
  );
  const position = createMemo(() => estimateMediaPositionUs(props.player(), now()));
  function transport(action: "previous" | "play-pause" | "next") {
    void invokePublic(`media.${action}`, { player_id: props.player().id });
    props.refocus();
  }
  return (
    <column
      class={cx("zs-lock-media", styles.media)}
      data-compact={props.compact ? "true" : "false"}
    >
      <row class={styles.mediaRow}>
        <box class={styles.cover}>
          <Show when={props.cover()} fallback={<ShellIcon name="musicNote" size={18} />}>
            {(src) => <Image ariaHidden src={src()} class={styles.art} />}
          </Show>
        </box>
        <column class={styles.track}>
          <row class={styles.title}>
            <MediaEqIcon active={playing()} size={14} color="var(--color-primary)" />
            <text class={styles.playingText}>
              {props.player().metadata.title?.trim() || props.player().identity}
              {props.compact && artists() ? ` · ${artists()}` : ""}
            </text>
          </row>
          <Show when={!props.compact && artists()}>
            <text class={styles.artist}>{artists()}</text>
          </Show>
        </column>
        <row class={styles.transport}>
          <Show when={!props.compact}>
            <LockButton
              transport
              id="media-previous"
              label="Previous track"
              icon="skipPrev"
              action={() => transport("previous")}
            />
          </Show>
          <LockButton
            transport
            id="media-play-pause"
            label={playing() ? "Pause" : "Play"}
            icon={playing() ? "pause" : "play"}
            action={() => transport("play-pause")}
          />
          <Show when={!props.compact}>
            <LockButton
              transport
              id="media-next"
              label="Next track"
              icon="skipNext"
              action={() => transport("next")}
            />
          </Show>
        </row>
      </row>
      <Show when={!props.compact && length() > 0}>
        <row class={styles.progress}>
          <box class={styles.track}>
            <WavyProgressTrack
              playing={playing()}
              lengthUs={length()}
              positionUs={position()}
              fraction={resolveMediaProgressFraction(position(), length())}
            />
          </box>
          <text class={styles.readout} data-tabular="true">
            {formatTrackTimeUs(position()) || "—"} / {formatTrackTimeUs(length())}
          </text>
        </row>
      </Show>
    </column>
  );
}

function StatusCluster(props: {
  readonly monitor: Accessor<Monitor>;
  readonly count: number;
  readonly dnd: boolean;
}) {
  const { power, network, privacy, bluetooth } = useShellStore();
  const wired = () => network.data()?.ethernet.some((device) => device.carrier);
  const wireless = () => network.data()?.wifi.enabled && network.data()?.wifi.hardware_enabled;
  const paired = () => bluetooth.data()?.adapters.some((adapter) => adapter.powered);
  const mic = () => privacy.data()?.audio_capture?.state === "active";
  return (
    <Show
      when={
        props.dnd ||
        props.count > 0 ||
        mic() ||
        wired() ||
        wireless() ||
        paired() ||
        power.data()?.battery
      }
    >
      <row class={styles.pill}>
        <Show when={props.dnd || props.count > 0}>
          <ShellIcon name={props.dnd ? "bellOff" : "bell"} size={16} />
          <Show when={!props.dnd}>
            <text class={styles.readout} data-tabular="true">
              {props.count}
            </text>
          </Show>
        </Show>
        <Show when={mic()}>
          <ShellIcon name="mic" size={16} color="var(--color-primary)" label="Microphone active" />
        </Show>
        <Show when={wired() || wireless()}>
          <ShellIcon name={wired() ? "ethernet" : "wifi"} size={16} />
        </Show>
        <Show when={paired()}>
          <ShellIcon name="bluetooth" size={16} />
        </Show>
        <Show when={power.data()?.battery}>
          {(battery) => (
            <row testId={`lock-battery-${props.monitor().id}`} class={styles.battery}>
              <ShellIcon
                name={battery().state === "charging" ? "batteryCharging" : "battery"}
                size={16}
              />
              <text data-tabular="true" class={styles.readout}>
                {battery().percentage == null ? "—" : `${Math.round(battery().percentage!)}%`}
              </text>
            </row>
          )}
        </Show>
      </row>
    </Show>
  );
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

function AmbientClock(props: { monitor: Monitor; player: MediaPlayer | null }) {
  const { settings, outputs, power, resolvedAppearance } = useShellStore();
  const lock = () => settings.data()?.lock ?? defaultLock;
  const format = createMemo(() => ({
    use24Hour: settings.data()?.bar.clock_24h ?? true,
    showSeconds: settings.data()?.bar.clock_seconds ?? false,
  }));
  const now = useWidgetClock(() =>
    format().showSeconds || lock().clock_face === "analog" ? 1000 : 60000,
  );
  const time = createMemo(() => clockTime(now(), format()));
  const box = createMemo(() => {
    const size = resolveMonitorLogicalSize(props.monitor, outputs.data());
    return {
      width: Math.min(800, size.width - 72),
      height: Math.min(300, Math.max(80, size.height - 360)),
      cols: 4,
      rows: 2,
      shape: "rounded" as const,
      safeInset: 0,
    };
  });
  const media = createMemo(() => {
    const player = props.player;
    return player
      ? {
          status: player.playback_status === "playing" ? ("playing" as const) : ("paused" as const),
          title: player.metadata.title?.trim() || player.identity,
          artist: player.metadata.artists.join(", "),
        }
      : undefined;
  });
  return (
    <column
      testId={`lock-clock-${props.monitor.id}`}
      class={styles.trustedClock}
      style={{ width: `${box().width}px` }}
    >
      <TrustedLockClock
        face={lock().clock_face}
        align={lock().clock_align}
        weight={lock().clock_weight}
        time={time()}
        format={format()}
        box={box()}
        appearance={faceAppearance(
          resolvedAppearance(),
          resolvedAppearance().dark ? "ink" : "paper",
        )}
      />
      <TrustedLockWidgets
        slots={lock().widgets}
        time={time()}
        battery={batteryReadout(power.data())}
        {...(media() ? { media: media()! } : {})}
      />
    </column>
  );
}

function LockScreen(props: {
  readonly monitor: Accessor<Monitor>;
  readonly primary: Accessor<boolean>;
  readonly auth: Accessor<boolean>;
  readonly wake: () => void;
  readonly activity: () => void;
  readonly escape: () => void;
  readonly confirming: Accessor<PowerAction | null>;
  readonly confirm: (action: PowerAction | null) => void;
  readonly player: Accessor<MediaPlayer | null>;
  readonly cover: Accessor<string | undefined>;
  readonly clock: Accessor<{ readonly time: string; readonly date: string }>;
  readonly avatar: Accessor<string | undefined>;
  readonly controls: LockControls;
}): NativeChild {
  const {
    theme,
    settings,
    backdropBlurEnabled,
    mediaClient,
    wallpaper,
    notifications,
    ime,
    user,
    invokeHostResult,
  } = useShellStore();
  const username = () => user.data()?.username?.trim();
  const displayName = () => user.data()?.display_name?.trim();
  const count = () => notifications.data()?.history_count ?? 0;
  const dnd = () => notifications.data()?.dnd === true;
  const imeLabel = () => ime.data()?.active_im?.short_label || "EN";
  const capsLock = useCapsLock();
  const scheme = useMotionScheme();
  const stageSpatial = createM3Spring(() => (props.auth() ? 1 : 0), "defaultSpatial", { scheme });
  const stageEffects = createM3Spring(() => (props.auth() ? 1 : 0), "slowEffects", { scheme });
  const showAmbient = createMemo(() => !props.auth() || stageEffects() < 0.995);
  const showAuth = createMemo(() => props.auth() || stageEffects() > 0.005);
  const pulse = createPhaseLoop(() => props.auth() && props.controls.authenticating(), 4, scheme);
  const shakeX = createM3Spring(() => 0, "fastSpatial", {
    scheme,
    overrideScheme: "expressive",
    epsilon: SPRING_EPSILON.px,
  });
  createEffect(
    () => props.controls.error(),
    (err) => {
      if (err) shakeX.impulse(650);
    },
  );
  const activeWallpaper = createMemo(() =>
    resolveMonitorWallpaper(wallpaper.data(), props.monitor().name),
  );
  const backdrop = useDaemonMedia(mediaClient, () => activeWallpaper()?.media, {
    fetchCommand: "wallpaper.fetch-blob",
  });
  const [field, setField] = createSignal<NativeNode>();
  const [passwordFocused, setPasswordFocused] = createSignal(false);
  createEffect(
    () => (props.primary() && !props.controls.disabled() ? field() : undefined),
    (node) => {
      if (node) focus(node);
    },
  );
  function refocus() {
    const node = field();
    if (props.primary() && node && !props.controls.disabled()) focus(node);
  }
  const dotCount = () => Math.min(props.controls.password().length, dotSlots.length);
  const reduced = () => scheme() === "reduced";
  const ambientHeroTransform = () => {
    const progress = stageSpatial();
    if (reduced() || Math.abs(progress) < SPRING_EPSILON.unit) return "none";
    return `translateY(${(-64 * progress).toFixed(2)}px) scale(${(1 - 0.16 * progress).toFixed(4)})`;
  };
  const ambientDockTransform = () => {
    const progress = stageSpatial();
    if (reduced() || Math.abs(progress) < SPRING_EPSILON.unit) return "none";
    return `translateY(${(20 * progress).toFixed(2)}px) scale(${(1 - 0.03 * progress).toFixed(4)})`;
  };
  const authClockTransform = () => {
    const remaining = 1 - stageSpatial();
    if (reduced() || Math.abs(remaining) < SPRING_EPSILON.unit) return "none";
    return `translateY(${(22 * remaining).toFixed(2)}px) scale(${(1 + 0.08 * remaining).toFixed(4)})`;
  };
  const authStageTransform = () => {
    const remaining = 1 - stageSpatial();
    if (reduced() || !showAuth() || Math.abs(remaining) < SPRING_EPSILON.unit) return "none";
    return `translateY(${(24 * remaining).toFixed(2)}px) scale(${(1 - 0.05 * remaining).toFixed(4)})`;
  };
  const authDockTransform = () => {
    const remaining = 1 - stageSpatial();
    if (reduced() || Math.abs(remaining) < SPRING_EPSILON.unit) return "none";
    return `translateY(${(16 * remaining).toFixed(2)}px)`;
  };
  const ambientHeroOpacity = () => clamp01(1 - stageEffects() * 1.4);
  const ambientDockOpacity = () => clamp01(1 - stageEffects() * 1.3);
  const authOpacity = () => {
    const effects = clamp01(stageEffects());
    return props.auth() ? Math.max(0.02, effects) : effects;
  };
  const classic = createMemo(() => {
    const lock = settings.data()?.lock ?? defaultLock;
    return (
      lock.clock_face === "minimal" &&
      lock.clock_align === "center" &&
      lock.clock_weight === "regular" &&
      lock.widgets.join(",") === defaultLock.widgets.join(",")
    );
  });
  const clock = (compact: boolean) => (
    <column class={cx(styles.clockSection, compact && styles.clockCompact)}>
      <text
        testId={compact === props.auth() ? `lock-clock-${props.monitor().id}` : undefined}
        data-tabular="true"
        class={cx("zs-lock-clock", styles.clockTime)}
      >
        {props.clock().time}
      </text>
      <text class={cx("zs-lock-date", styles.clockDate)}>{props.clock().date}</text>
      <Show when={!compact && (dnd() || count() > 0)}>
        <row class={styles.summary}>
          <ShellIcon name={dnd() ? "bellOff" : "bell"} size={14} />
          <text class={styles.small} data-tabular="true">
            {dnd()
              ? "Do Not Disturb"
              : `${count()} unread notifications · Content hidden while locked`}
          </text>
        </row>
      </Show>
    </column>
  );
  return (
    <box
      {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
      class={cx("zs-lock", styles.lockRoot)}
      testId={`lock-root-${props.monitor().id}`}
      data-stage={props.auth() ? "auth" : "ambient"}
      data-motion={scheme()}
      onPointerMove={() => props.activity()}
      onPointerDown={() => props.wake()}
      onClick={() => {
        props.wake();
        refocus();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          props.escape();
          refocus();
        } else {
          props.wake();
          if (event.key === "Enter" && passwordFocused()) {
            event.preventDefault();
            void props.controls.submit();
          }
        }
      }}
    >
      <Show when={backdrop.src()}>
        {(src) => (
          <>
            <Image
              ariaHidden
              src={src()}
              data-fit={
                activeWallpaper()?.fit === "center" ? "none" : (activeWallpaper()?.fit ?? "cover")
              }
              class={styles.backdropImage}
            />
            <Show when={showAuth() && !reduced()}>
              <Image
                ariaHidden
                src={src()}
                data-fit={
                  activeWallpaper()?.fit === "center" ? "none" : (activeWallpaper()?.fit ?? "cover")
                }
                class={cx(styles.backdropImage, styles.backdropBlurImage)}
                style={{ opacity: clamp01(stageEffects()) }}
              />
            </Show>
            <box ariaHidden class={cx("zs-lock-scrim", styles.backdropScrim)} />
            <box
              ariaHidden
              class={cx("zs-lock-scrim", styles.backdropScrimAuth)}
              style={{ opacity: clamp01(stageEffects()) }}
            />
          </>
        )}
      </Show>
      <row class={styles.topRail}>
        <row class={styles.leftSlot}>
          <row class={styles.pill}>
            <ShellIcon name="lock" size={14} />
            <text class={styles.small}>
              {props.auth()
                ? `Primary · ${props.monitor().name}`
                : username()
                  ? `Locked · ${username()}`
                  : "Locked"}
            </text>
          </row>
        </row>
        <Show when={showAuth()}>
          <box
            class={styles.topClockSlot}
            style={{ opacity: authOpacity(), transform: authClockTransform() }}
          >
            {clock(true)}
          </box>
        </Show>
        <row class={styles.rightSlot}>
          <StatusCluster monitor={props.monitor} count={count()} dnd={dnd()} />
        </row>
      </row>
      <Show when={showAmbient()}>
        <column
          class={styles.ambientLayer}
          data-interactive={!props.auth() ? "true" : "false"}
          inert={props.auth()}
        >
          <box
            testId="lock-ambient-hero"
            class={cx("zs-lock-hero", styles.hero)}
            style={{ opacity: ambientHeroOpacity(), transform: ambientHeroTransform() }}
          >
            <Show
              when={classic()}
              fallback={<AmbientClock monitor={props.monitor()} player={props.player()} />}
            >
              {clock(false)}
            </Show>
          </box>
          <column
            class={styles.ambientDock}
            style={{ opacity: ambientDockOpacity(), transform: ambientDockTransform() }}
          >
            <Show when={classic() && props.player()}>
              {(player) => (
                <LockMedia player={player} compact={false} cover={props.cover} refocus={refocus} />
              )}
            </Show>
            <row class={styles.prompt} testId={!props.auth() ? "lock-wake" : undefined}>
              <text class={styles.small}>Press any key or click anywhere to unlock</text>
            </row>
          </column>
        </column>
      </Show>
      <Show when={props.primary() || showAuth()}>
        <column class={styles.authLayer} data-interactive={props.auth() ? "true" : "false"}>
          <column
            testId="lock-auth-stage"
            class={styles.authSection}
            style={{
              opacity: showAuth() ? authOpacity() : 0,
              transform: authStageTransform(),
            }}
          >
            <Show when={showAuth()}>
              <box ariaHidden class={cx("zs-lock-avatar", styles.avatarBox)}>
                <vector
                  ariaHidden
                  d={SHELL_ROSETTE_PATH}
                  viewBox="0 0 64 64"
                  class={styles.avatarRosette}
                />
                <Show
                  when={props.avatar()}
                  fallback={
                    <box class={styles.avatarFallback}>
                      <ShellIcon
                        name="person"
                        size={44}
                        color="var(--color-on-primary-container)"
                      />
                    </box>
                  }
                >
                  {(src) => (
                    <Image
                      ariaHidden
                      src={src()}
                      class={styles.avatarImage}
                      style={{ clipPath: SHELL_ROSETTE_CLIP_104 }}
                    />
                  )}
                </Show>
              </box>
              <column class={styles.identity}>
                <text testId={`lock-user-${props.monitor().id}`} class={styles.username}>
                  {displayName() || username() || "Locked session"}
                </text>
                <Show when={username() && displayName() && username() !== displayName()}>
                  <text class={styles.handle}>@{username()}</text>
                </Show>
              </column>
            </Show>
            <row
              testId="lock-password-capsule"
              data-composite-input="true"
              data-focused={passwordFocused() ? "true" : "false"}
              data-error={props.controls.error() ? "true" : null}
              class={styles.passwordCapsule}
              style={{
                transform:
                  scheme() === "reduced" || Math.abs(shakeX()) < SPRING_EPSILON.px
                    ? "none"
                    : `translateX(${shakeX().toFixed(2)}px)`,
              }}
            >
              <row
                testId="lock-morph-dots"
                ariaHidden
                class={styles.morphDots}
                data-dense={dotCount() > 8 ? "true" : "false"}
              >
                <Show
                  when={dotCount() > 0}
                  fallback={<text class={styles.passwordPlaceholder}>Enter password</text>}
                >
                  <For each={dotSlots} keyed={(slot) => slot.index}>
                    {(slot) => (
                      <MorphPasswordDot
                        d={slot().shape.d}
                        viewBox={slot().shape.viewBox}
                        visible={() => slot().index < dotCount()}
                        error={() => props.controls.error() !== null}
                      />
                    )}
                  </For>
                </Show>
              </row>
              <TextField
                testId="lock-password"
                class={cx(styles.passwordField, "shell-composite-field")}
                secure
                placeholder="Password"
                ariaLabel="Password"
                disabled={props.controls.disabled()}
                value={props.controls.password()}
                onInput={(e) => {
                  props.wake();
                  props.controls.setPassword(e.value);
                }}
                onFocus={() => setPasswordFocused(true)}
                onBlur={() => setPasswordFocused(false)}
                ref={(node) => {
                  setField(node);
                }}
              />
              <Show when={showAuth()}>
                <row class={styles.capsuleTrailing}>
                  <Button
                    testId="lock-ime-toggle"
                    ariaLabel="Switch input method"
                    class={styles.imeBadge}
                    onClick={() => void invokeHostResult("ime.toggle", {})}
                  >
                    <text class={styles.imeText}>{imeLabel()}</text>
                  </Button>
                  <Button
                    testId="lock-submit"
                    ariaLabel="Unlock"
                    disabled={props.controls.disabled() || dotCount() === 0}
                    onClick={() => void props.controls.submit()}
                    class={styles.submitButton}
                  >
                    <ShellIcon name="chevronRight" color="var(--color-on-primary)" size={18} />
                  </Button>
                </row>
              </Show>
            </row>
            <Show when={showAuth()}>
              <column class={styles.statusSlot}>
                <Show
                  when={
                    !capsLock() &&
                    !props.controls.sleepHold() &&
                    !props.controls.authenticating() &&
                    props.controls.error() === null
                  }
                >
                  <text class={styles.hint}>
                    Esc returns to ambient · Click {imeLabel()} to switch input
                  </text>
                </Show>
                <Show when={capsLock()}>
                  <row testId="lock-caps-lock" role="status" class={styles.capsLockPill}>
                    <ShellIcon
                      name="keyboardCapslock"
                      size={14}
                      color="var(--color-on-secondary-container)"
                    />
                    <text class={styles.capsLockText}>Caps Lock is on</text>
                  </row>
                </Show>
                <Show when={props.controls.sleepHold()}>
                  <text testId="lock-sleep-hold">Preparing for sleep…</text>
                </Show>
                <Show when={props.controls.authenticating()}>
                  <row testId="lock-verifying" role="status" class={styles.verifyingPill}>
                    <box
                      ariaHidden
                      class={styles.verifyingDot}
                      style={{ opacity: 0.7 + Math.cos(pulse()) * 0.3 }}
                    />
                    <text class={styles.verifyingText}>Verifying PAM credentials...</text>
                  </row>
                </Show>
                <Show when={props.controls.error()}>
                  <text testId="lock-error" role="alert" class={styles.errorText}>
                    {props.controls.error()}
                  </text>
                </Show>
              </column>
            </Show>
          </column>
          <Show when={showAuth()}>
            <row
              class={styles.authDock}
              style={{ opacity: authOpacity(), transform: authDockTransform() }}
            >
              <Show when={props.player()}>
                {(player) => (
                  <LockMedia player={player} compact cover={props.cover} refocus={refocus} />
                )}
              </Show>
              <PowerRail confirming={props.confirming} confirm={props.confirm} />
            </row>
          </Show>
        </column>
      </Show>
    </box>
  );
}

function LockSurfaces(props: { readonly controls: LockControls }): NativeChild {
  const { activeMonitor, monitors, mediaClient, user, settings, media } = useShellStore();
  const avatar = useDaemonMedia(mediaClient, () => user.data()?.avatar, {
    fetchCommand: "user.fetch-blob",
  });
  const activePlayer = createMemo(() => {
    const player = selectActiveMediaPlayer(media.data());
    return player &&
      (player.metadata.title?.trim() || player.identity) &&
      (player.playback_status === "playing" || player.playback_status === "paused")
      ? player
      : null;
  });
  const cover = useDaemonMedia(mediaClient, () => (activePlayer() ? media.data()?.cover : null), {
    fetchCommand: "media.fetch-blob",
  });
  const seconds = () => settings.data()?.bar.clock_seconds ?? false;
  const now = useWidgetClock(() => (seconds() ? 1000 : 60_000));
  const clock = createMemo(() => ({
    time: formatBarClock(now(), {
      clock24h: settings.data()?.bar.clock_24h ?? true,
      clockSeconds: seconds(),
    }).time,
    date: formatFullDate(now()),
  }));

  const [selected, setSelected] = createSignal<Monitor["id"]>();
  const activeAuthOutputId = createMemo(() =>
    monitors().some((output) => output.id === selected())
      ? selected()
      : (activeMonitor()?.id ?? monitors()[0]?.id),
  );
  const [awake, setAwake] = createSignal(false);
  const [confirmingPower, setConfirmingPower] = createSignal<PowerAction | null>(null);
  const confirmation = createDelay();
  const idle = createDelay();
  const forced = () =>
    props.controls.password().length > 0 ||
    props.controls.authenticating() ||
    props.controls.error() !== null ||
    props.controls.sleepHold();
  const auth = () => awake() || forced();
  function confirm(action: PowerAction | null) {
    confirmation.cancel();
    setConfirmingPower(action);
    if (action) confirmation.schedule(6000, () => setConfirmingPower(null));
  }
  function activity() {
    if (awake() && !forced() && !confirmingPower()) idle.schedule(15_000, () => setAwake(false));
    else idle.cancel();
  }
  createEffect(
    () => awake() && !forced() && !confirmingPower(),
    () => activity(),
  );
  createEffect(
    () => props.controls.cycle(),
    () => {
      setSelected(undefined);
      setAwake(false);
      confirm(null);
    },
  );
  createEffect(
    () => [activeAuthOutputId(), props.controls.disabled()] as const,
    () => confirm(null),
  );
  function wake(id: Monitor["id"]) {
    setSelected(id);
    setAwake(true);
    activity();
  }
  function escape() {
    if (confirmingPower()) confirm(null);
    else if (!props.controls.authenticating()) {
      props.controls.clear();
      setAwake(false);
    }
  }

  return (
    <For each={monitors()} keyed={(monitor) => monitor.id}>
      {(monitor) => (
        <SessionLockSurface name={formatSurfaceName("lock", monitor().id)} output={monitor().id}>
          <LockScreen
            monitor={monitor}
            primary={() => monitor().id === activeAuthOutputId()}
            auth={() => monitor().id === activeAuthOutputId() && auth()}
            wake={() => wake(monitor().id)}
            activity={activity}
            escape={escape}
            confirming={confirmingPower}
            confirm={confirm}
            player={activePlayer}
            cover={cover.src}
            clock={clock}
            avatar={avatar.src}
            controls={props.controls}
          />
        </SessionLockSurface>
      )}
    </For>
  );
}

export function SessionLockOverlay(): NativeChild {
  const { sessionLock, publicClient, hostClient, publicHello, invokeHostResult, user } =
    useShellStore();
  const [activeLock, setActiveLock] = createSignal<ActiveLock | null>(null);
  const [releasing, setReleasing] = createSignal<ReleasingLock | null>(null);
  const [outcome, setOutcome] = createSignal<LockOutcome | null>(null);
  const [password, setPassword] = createSignal("");
  const [authenticating, setAuthenticating] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const sleepHold = createMemo(() => sessionLock.data()?.sleep_hold === true);
  const disabled = () =>
    authenticating() ||
    releasing() !== null ||
    sleepHold() ||
    sessionLock.data()?.phase !== "locked" ||
    activeLock()?.request.state() !== "locked" ||
    !hostClient();
  const retryLock = createDelay();
  let lastRequest: LockScope | undefined;
  let reported: { outcome: LockOutcome; host: ZShellClient } | undefined;
  let diagnosedRefusal: LockScope | undefined;
  let authSeq = 0;
  let disposed = false;

  onCleanup(() => {
    disposed = true;
    activeLock()?.request.dispose();
  });

  function acquire(scope: LockScope): void {
    retryLock.cancel();
    const previous = activeLock();
    const request = requestSessionLock();
    lastRequest = scope;
    setOutcome(null);
    setActiveLock({ ...scope, request, confirmed: false });
    // Disposing the SDK handle unsubscribes without changing the compositor lock role.
    previous?.request.dispose();
  }

  createEffect(
    () => {
      // Do not let a new scope claim the compositor lock while its predecessor's unlock is queued.
      if (releasing()) return;
      const snapshot = sessionLock.data();
      const lockId =
        snapshot?.phase === "engaging" || snapshot?.phase === "locked" ? snapshot.lock_id : null;
      return [lockId, publicHello()?.daemon_instance_id] as const;
    },
    (scope) => {
      if (!scope) return;
      const [lockId, daemonId] = scope;
      if (
        lockId == null ||
        daemonId === undefined ||
        (lastRequest && lastRequest.daemonId === daemonId && lastRequest.lockId >= lockId)
      )
        return;
      acquire({ lockId, daemonId });
    },
  );

  createEffect(
    () => {
      const release = releasing();
      return [release, release?.request.state()] as const;
    },
    ([release, state]) => {
      // The native host drains queued unlocks after the JS call returns.
      if (!release || (state !== "unlocked" && state !== "refused" && state !== "finished")) return;
      void finishRelease(release, state === "unlocked");
    },
  );

  async function reportUnlockFailure(scope: ReleasingLock, reason: string): Promise<void> {
    if (hostClient() !== scope.host) return; // Retirement/re-registration already cancels the approval.
    await invokeHostResult("host.lock-unlock-failed", {
      lock_id: scope.lockId,
      ui_session_generation: scope.generation,
      reason,
    });
  }

  async function finishRelease(release: ReleasingLock, completed: boolean): Promise<void> {
    try {
      if (completed) {
        if (hostClient() === release.host) {
          await invokeHostResult("host.lock-unlock-complete", {
            lock_id: release.lockId,
            ui_session_generation: release.generation,
          });
        }
      } else {
        const reason = "Compositor did not complete unlock · Try again";
        await reportUnlockFailure(release, reason);
        if (!disposed) setError(reason);
      }
    } finally {
      if (!disposed) {
        release.request.dispose();
        setActiveLock(null);
        // Sleep or host retirement may have rolled back the daemon phase after native unlock
        // was sent. In that case the same daemon lock ID needs a new native lock.
        lastRequest = undefined;
        setReleasing(null);
      }
    }
  }

  createEffect(
    () => {
      const active = activeLock();
      return [active, active?.request.state()] as const;
    },
    ([active, state]) => {
      if (!active) return;
      const { lockId, daemonId } = active;
      if (state === "pending") {
        setOutcome(null);
      } else if (state === "locked" && !active.confirmed) {
        active.confirmed = true;
        setOutcome({ lockId, daemonId, state });
      } else if ((state === "refused" || state === "finished") && !releasing()) {
        setOutcome({ lockId, daemonId, state });
      }
    },
  );

  // The public lock snapshot and native outcome can both arrive before host registration.
  createEffect(
    () => [outcome(), hostClient(), sessionLock.data(), publicHello()?.daemon_instance_id] as const,
    ([result, host, snapshot, daemonId]) => {
      if (!result || daemonId !== result.daemonId || snapshot?.lock_id !== result.lockId) return;
      if (snapshot.phase === "locked") {
        if (result.state === "locked") return; // Native lock recovered; daemon already has the ACK.
        if (diagnosedRefusal?.daemonId !== daemonId || diagnosedRefusal?.lockId !== result.lockId) {
          diagnosedRefusal = result;
          console.error(
            `Cannot recover session lock ${result.lockId}: compositor lock ${result.state}`,
          );
        }
        if (!retryLock.pending()) {
          retryLock.schedule(1_000, () =>
            untrack(() => {
              const current = sessionLock.data();
              if (
                outcome() === result &&
                !releasing() &&
                publicHello()?.daemon_instance_id === result.daemonId &&
                current?.phase === "locked" &&
                current.lock_id === result.lockId
              ) {
                acquire(result);
              }
            }),
          );
        }
        return;
      }
      if (
        !host ||
        host.helloInfo?.daemon_instance_id !== result.daemonId ||
        snapshot.phase !== "engaging" ||
        (reported?.outcome === result && reported.host === host)
      )
        return;
      if (result.state === "locked" && activeLock()?.request.state() !== "locked") return;
      // Keep the outcome so a replacement connection can report it if the daemon is still Engaging.
      reported = { outcome: result, host };
      if (result.state === "locked") {
        void invokeHostResult("host.lock-ack", {
          lock_id: result.lockId,
          ui_session_generation: getSessionGeneration(),
        });
      } else {
        void invokeHostResult("host.lock-failed", {
          lock_id: result.lockId,
          reason: `compositor lock ${result.state}`,
        });
      }
    },
  );

  createEffect(
    () => [sleepHold(), activeLock(), hostClient(), publicClient()] as const,
    () => {
      ++authSeq;
      setPassword("");
      setAuthenticating(false);
      setError(null);
    },
  );

  async function submit(): Promise<void> {
    const initialActive = activeLock();
    const host = hostClient();
    const bus = publicClient();
    if (
      !initialActive ||
      !host ||
      !bus ||
      host.helloInfo?.daemon_instance_id !== initialActive.daemonId ||
      disabled() ||
      sessionLock.data()?.lock_id !== initialActive.lockId
    )
      return;
    const submittedPassword = password();
    if (submittedPassword.length === 0) return;
    const { lockId, daemonId, request } = initialActive;
    const generation = getSessionGeneration();
    const release = { lockId, daemonId, request, generation, host };
    const seq = ++authSeq;
    let beforeConsume: LockSnapshot | undefined;
    let consumedSnapshot: ConsumedLockSnapshot | undefined;
    flush(() => {
      setPassword("");
      setError(null);
      setAuthenticating(true);
    });

    function isCurrent(consumed = false): boolean {
      const current = sessionLock.data();
      const consumedRevision = consumedSnapshot?.revision;
      // The host RPC reply can beat the topic publication over the separate public socket.
      // Use it only when the public topic has not yet reached the consumed commit revision
      // (or, against an older daemon without revision, has not changed since the request).
      const snapshot =
        consumed &&
        current !== undefined &&
        consumedSnapshot !== undefined &&
        (typeof consumedRevision === "number"
          ? sessionLock.revision() < consumedRevision
          : current === beforeConsume)
          ? consumedSnapshot
          : current;
      return (
        !disposed &&
        seq === authSeq &&
        hostClient() === host &&
        publicClient() === bus &&
        publicHello()?.daemon_instance_id === daemonId &&
        activeLock() === initialActive &&
        request.state() === "locked" &&
        snapshot !== undefined &&
        snapshot.host_connected &&
        snapshot.ui_session_generation === generation &&
        !snapshot.sleep_hold &&
        (consumed
          ? (snapshot.phase === "unlocking" && snapshot.lock_id === lockId) ||
            snapshot.phase === "unlocked"
          : snapshot.phase === "locked" && snapshot.lock_id === lockId)
      );
    }

    try {
      if (!isCurrent()) return;
      const canonicalUsername = user.data()?.username?.trim();
      const authRes = await invokeHostResult("host.lock-authenticate", {
        ...(canonicalUsername ? { username: canonicalUsername } : {}),
        password: submittedPassword,
        lock_id: lockId,
        ui_session_generation: generation,
      });
      flush();
      if (!isCurrent()) return;
      if (!authRes.ok) {
        setError(authRes.error || "Incorrect password · Try again");
        return;
      }
      const approval = authRes.result.data as UnlockApproval;
      if (
        typeof approval?.token !== "string" ||
        approval.lock_id !== lockId ||
        approval.daemon_instance_id !== daemonId ||
        approval.ui_session_generation !== generation
      ) {
        setError("Invalid unlock approval");
        return;
      }
      beforeConsume = sessionLock.data();
      const consumeRes = await invokeHostResult("host.lock-consume-unlock", {
        token: approval.token,
        lock_id: lockId,
        ui_session_generation: generation,
      });
      flush();
      if (!consumeRes.ok) {
        if (isCurrent(true))
          await reportUnlockFailure(release, "Unlock approval reply lost · Try again");
        if (isCurrent()) setError(consumeRes.error || "Unlock approval rejected");
        return;
      }
      consumedSnapshot = consumeRes.result.data as ConsumedLockSnapshot | undefined;
      if (!isCurrent(true)) {
        const reason = "Session changed before native unlock · Try again";
        await reportUnlockFailure(release, reason);
        if (!disposed && seq === authSeq) setError(reason);
        return;
      }
      try {
        flush(() => setReleasing(release));
        request.unlock();
      } catch {
        const state = request.state();
        if (state !== "unlocking" && state !== "unlocked") {
          setReleasing(null);
          const reason = "Compositor refused to unlock · Try again";
          await reportUnlockFailure(release, reason);
          if (!disposed && seq === authSeq) setError(reason);
          return;
        }
      }
      setError(null);
    } catch {
      if (isCurrent()) setError("Unable to unlock session");
    } finally {
      if (!disposed && seq === authSeq) setAuthenticating(false);
    }
  }

  const controls: LockControls = {
    cycle: activeLock,
    clear: () => {
      setPassword("");
      setError(null);
    },
    password,
    authenticating,
    disabled,
    sleepHold,
    error,
    submit,
    setPassword: (value) => {
      if (!disabled()) setPassword(value);
    },
  };
  const visible = () => {
    // The native driver validates that UI teardown settled before it commits the unlock.
    if (releasing()) return false;
    const state = activeLock()?.request.state();
    return state === "pending" || state === "locked" || state === "unlocking";
  };
  return (
    <Show when={visible()}>
      <LockSurfaces controls={controls} />
    </Show>
  );
}
