import { shellThemeRootAttrs } from "../theme.ts";
import {
  cx,
  For,
  Match,
  Show,
  Switch,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type Accessor,
  type Monitor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { M3Slider } from "@z-shell/sdk/primitives";
import { ShellLayerSurface } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../icons.tsx";
import {
  createLinearProgress,
  createRetainedPresence,
  useMotionScheme,
  type M3Spring,
} from "../motion.ts";
import { usePinnedOutput, useShellStore } from "../store.ts";
import {
  formatSurfaceName,
  resolveMonitorLogicalSize,
  type OsdPayload,
  type WarningFade,
} from "../topics.ts";
import styles from "./OsdOverlay.module.css";

function OsdPill(props: {
  osd: Accessor<OsdPayload>;
  spatial: M3Spring;
  opacity: M3Spring;
  pillRef?: (node: NativeNode | null) => void;
}): NativeChild {
  const scheme = useMotionScheme();
  const value = () => Math.max(0, Math.min(100, props.osd().value ?? 0));
  const isIme = () => props.osd().kind === "ime";
  const isMuted = () =>
    (props.osd().kind === "mute" && props.osd().muted !== false) ||
    (props.osd().kind === "volume" && props.osd().muted === true);
  const mode = () =>
    isIme()
      ? "ime"
      : isMuted()
        ? "mute"
        : props.osd().kind === "brightness"
          ? "brightness"
          : "volume";
  const icon = () => {
    if (props.osd().kind === "brightness") return "brightness";
    if (isIme()) return "terminal";
    return isMuted() ? "volumeMute" : "volumeHigh";
  };
  onCleanup(() => props.pillRef?.(null));

  return (
    <row
      ref={(node) => props.pillRef?.(node)}
      testId="osd-pill"
      role="status"
      data-mode={mode()}
      ariaLabel={isMuted() ? "Audio muted" : props.osd().label}
      class={cx("zs-osd", styles.osdPill)}
      style={{
        opacity: Math.max(0, Math.min(1, props.opacity())),
        transform:
          scheme() === "reduced"
            ? "none"
            : `translateY(${((1 - props.spatial()) * 12).toFixed(2)}px) scale(${(0.94 + props.spatial() * 0.06).toFixed(4)})`,
      }}
    >
      <box data-muted={isMuted() ? "true" : "false"} class={cx("zs-osd-icon", styles.iconWell)}>
        <ShellIcon
          name={icon()}
          size={18}
          color={
            isMuted() ? "var(--color-on-error-container)" : "var(--color-on-primary-container)"
          }
        />
      </box>
      <Switch
        fallback={
          <>
            <M3Slider label={props.osd().label} value={value()} readOnly compact />
            <row class={styles.valueRow}>
              <text testId="osd-value" data-tabular="true" class={styles.valueText}>
                {value()}%
              </text>
            </row>
          </>
        }
      >
        <Match when={isIme()}>
          <column class={styles.imeTextCol}>
            <text testId="osd-label" class={styles.imeLabel}>
              {props.osd().label}
            </text>
            <text class={styles.imeSubtitle}>Input method</text>
          </column>
        </Match>
        <Match when={isMuted()}>
          <row ariaHidden class={styles.mutedTrackRow}>
            <box class={styles.mutedStopBar} />
            <box class={styles.mutedTrack} />
          </row>
          <text testId="osd-muted-label" class={styles.mutedText}>
            Muted
          </text>
        </Match>
      </Switch>
    </row>
  );
}

function IdleScrim(props: {
  monitorId: string;
  warning: Accessor<WarningFade>;
  seconds: Accessor<number>;
}): NativeChild {
  const { theme, backdropBlurEnabled } = useShellStore();
  const scheme = useMotionScheme();
  const ramp = createLinearProgress(() => props.warning().fade_seconds * 1000, scheme);
  const scrimOpacity = () => Math.max(0.25, Math.min(0.78, 0.25 + ramp() * 0.53));
  const ruleSummary = () =>
    props.warning().rules.length > 0 ? props.warning().rules.join(" + ") : "Idle action";
  const remainingPercent = () => {
    const total = props.warning().fade_seconds;
    if (total <= 0) return 0;
    if (scheme() === "reduced") {
      return Math.max(0, Math.min(100, (props.seconds() / total) * 100));
    }
    return Math.max(0, Math.min(100, (1 - ramp()) * 100));
  };
  return (
    <box {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())} class={styles.idleRoot}>
      <box
        ariaHidden
        testId={`idle-scrim-${props.monitorId}`}
        class={styles.idleScrimBackdrop}
        style={{ opacity: scrimOpacity() }}
      />
      <column
        testId={`idle-warning-${props.monitorId}`}
        role="status"
        ariaLabel={`${ruleSummary()} in ${props.seconds()} seconds. Move pointer or press any key to cancel.`}
        class={cx("zs-idle-warning", styles.idleWarningCard)}
      >
        <row class={styles.idleRuleBadge}>
          <ShellIcon name="sleep" size={14} color="var(--color-primary)" />
          <text testId={`idle-warning-rules-${props.monitorId}`} class={styles.idleRules}>
            {ruleSummary()}
          </text>
        </row>
        <text
          testId={`idle-warning-seconds-${props.monitorId}`}
          data-tabular="true"
          class={styles.idleSeconds}
        >
          {props.seconds()}s
        </text>
        <text testId={`idle-warning-hint-${props.monitorId}`} class={styles.idleHint}>
          Move pointer or press any key to cancel
        </text>
        <box ariaHidden class={styles.idleProgressTrack}>
          <box
            data-percent-fill="true"
            class={styles.idleProgressFill}
            style={{ width: `${remainingPercent().toFixed(1)}%` }}
          />
        </box>
      </column>
    </box>
  );
}

function IdleWarning(props: {
  warning: Accessor<WarningFade>;
  monitors: Accessor<readonly Monitor[]>;
}): NativeChild {
  const { outputs } = useShellStore();
  const [seconds, setSeconds] = createSignal(untrack(() => props.warning().fade_seconds));
  // Unrelated idle snapshots can repeat a token; don't restart its countdown.
  const token = createMemo(() => props.warning().token);
  const countdownDelay = createDelay();
  createEffect(token, () => {
    const deadline = Date.now() + props.warning().fade_seconds * 1000;
    function tick() {
      const remaining = Math.max(0, deadline - Date.now());
      const secondsLeft = Math.ceil(remaining / 1000);
      setSeconds(secondsLeft);
      if (secondsLeft > 0) {
        countdownDelay.schedule(Math.max(0, remaining - (secondsLeft - 1) * 1000), tick);
      }
    }
    tick();
    return () => countdownDelay.cancel();
  });

  return (
    <For each={props.monitors()} keyed={(monitor) => monitor.id}>
      {(monitor) => {
        const size = createMemo(() => resolveMonitorLogicalSize(monitor(), outputs.data()));
        return (
          <ShellLayerSurface
            namespace="z-shell-backdrop"
            name={formatSurfaceName("idle-fade", monitor().id)}
            output={monitor().id}
            layer="overlay"
            anchor={["top", "bottom", "left", "right"]}
            width={size().width}
            height={size().height}
            exclusiveZone={-1}
            keyboard="none"
            inputRegion="empty"
          >
            <IdleScrim monitorId={monitor().id} warning={props.warning} seconds={seconds} />
          </ShellLayerSurface>
        );
      }}
    </For>
  );
}

export function OsdOverlay(): NativeChild {
  const { theme, activeOsd, monitors, idle, backdropBlurEnabled } = useShellStore();
  const scheme = useMotionScheme();
  const pinnedOutput = usePinnedOutput(() => (activeOsd() !== null ? true : null));
  const osdTarget = createMemo(() => {
    const payload = activeOsd();
    const output = pinnedOutput();
    return payload && output ? { payload, output } : null;
  });
  const osdPresence = createRetainedPresence(osdTarget, {
    scheme,
    enterRole: "fastSpatial",
    enterOpacityRole: "fastEffects",
    exitRole: "fastEffects",
  });
  return (
    <>
      <Show when={osdPresence.value()?.output} keyed>
        {(output) => {
          const [pillNode, setPillNode] = createSignal<NativeNode | null>(null);
          let disposed = false;
          onCleanup(() => {
            disposed = true;
          });
          const bindPillRef = (node: NativeNode | null) => {
            if (!disposed) setPillNode(node);
          };
          return (
            <ShellLayerSurface
              namespace="z-shell-osd"
              name="osd-overlay"
              output={output}
              layer="overlay"
              anchor={["bottom"]}
              margin={{ bottom: 22 }}
              width={376}
              height={138}
              keyboard="none"
              inputRegion="empty"
              blurRegion={backdropBlurEnabled() && pillNode() ? [pillNode()!] : "none"}
            >
              <box
                {...shellThemeRootAttrs(theme.data(), backdropBlurEnabled())}
                class={styles.osdContainer}
              >
                <Show when={osdPresence.value()}>
                  {(entry) => (
                    <OsdPill
                      osd={() => entry().payload}
                      spatial={osdPresence.progress}
                      opacity={osdPresence.opacity}
                      pillRef={bindPillRef}
                    />
                  )}
                </Show>
              </box>
            </ShellLayerSurface>
          );
        }}
      </Show>
      <Show when={idle.data()?.warning}>
        {(warning) => <IdleWarning warning={warning} monitors={monitors} />}
      </Show>
    </>
  );
}
