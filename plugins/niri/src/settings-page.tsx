import {
  For,
  Show,
  TextField,
  createEffect,
  createInterval,
  createMemo,
  createSignal,
  focus,
  scrollIntoView,
  type NativeChild,
} from "@hewel/zgui";
import { writeClipboardText } from "@hewel/zgui-services";
import { M3Button, M3SegmentedControl, M3Slider, M3Switch } from "@z-shell/sdk/primitives";
import {
  formatBackgroundBlurMode,
  useBackgroundBlurMode,
  useTopic,
  type PluginSettingsProps,
} from "@z-shell/sdk/zgui";
import {
  includeSnippet,
  NIRI_DEFAULTS,
  overrideFields,
  repeatLimits,
  sanitizeNiriConfig,
  transformNames,
  type NiriConfig,
  type OutputConfig,
  type OverrideField,
} from "./config.ts";
import { transforms, type NiriOutput } from "./socket.ts";
import { commandPrefix, stateTopic, type NiriSnapshot } from "./service.ts";
import styles from "./settings-page.module.css";

type ToggleKey =
  | "enable_theme"
  | "enable_rules"
  | "disable_chrome_xray"
  | "enable_motion_sync"
  | "enable_input"
  | "enable_outputs"
  | "enable_binds";
const borderPresets = [
  { id: "m3_accent", label: "Material 3 accent" },
  { id: "glass_hairline", label: "Glass hairline (thin)" },
] as const;
const overviewModes = [
  { id: "native", label: "Native" },
  { id: "custom", label: "Custom" },
] as const;
const overrides: readonly { field: OverrideField; label: string }[] = [
  { field: "gaps", label: "Layout gaps" },
  { field: "corner_radius", label: "Corner radius" },
  { field: "touchpad_tap", label: "Tap to click" },
  { field: "touchpad_natural_scroll", label: "Natural scrolling" },
  { field: "touchpad_dwt", label: "Disable touchpad while typing" },
  { field: "keyboard_numlock", label: "Num Lock at startup" },
  { field: "repeat_delay", label: "Keyboard repeat delay" },
  { field: "repeat_rate", label: "Keyboard repeat rate" },
  { field: "focus_follows_mouse", label: "Focus follows pointer" },
  { field: "workspace_auto_back_and_forth", label: "Workspace back and forth" },
];

function Card(props: { title: string; children?: NativeChild; testId?: string }): NativeChild {
  return (
    <column class={styles.card} testId={props.testId ?? null}>
      <text role="heading" class={styles.title}>
        {props.title}
      </text>
      {props.children}
    </column>
  );
}

function NumericField(props: {
  label: string;
  value: string;
  onInput: (value: string) => void;
}): NativeChild {
  return (
    <TextField
      class={styles.numeric}
      ariaLabel={props.label}
      value={props.value}
      onInput={(event) => props.onInput(event.value)}
    />
  );
}

function OverrideRow(props: {
  field: OverrideField;
  label: string;
  config: NiriConfig;
  baseline: NiriSnapshot["inputBaseline"];
  save: (patch: Partial<NiriConfig>) => void;
  reset: (field: OverrideField) => void;
}): NativeChild {
  const [draft, setDraft] = createSignal<string | null>(null);
  const keys = () => overrideFields[props.field];
  const enabled = () => props.config[keys()[0]];
  const baseline = () => props.baseline?.[keys()[1]];
  const value = () =>
    enabled() ? props.config[keys()[1]] : (baseline() ?? NIRI_DEFAULTS[keys()[1]]);
  const isNumeric = () => typeof value() === "number";
  const editable = () => props.config.enable_input && props.baseline != null;
  const cantDisableFocus = () =>
    props.field === "focus_follows_mouse" && props.baseline?.focus_follows_mouse === true;
  const unit = () =>
    props.field === "repeat_delay" ? "ms" : props.field === "repeat_rate" ? "Hz" : "px";
  const validDraft = () => {
    const input = draft();
    if (!input?.trim()) return false;
    const next = Number(input);
    const field = props.field;
    if (field === "repeat_delay" || field === "repeat_rate") {
      const { min, max } = repeatLimits[field];
      return Number.isInteger(next) && next >= min && next <= max;
    }
    return next >= 0 && next <= 65_535;
  };
  createEffect(value, () => {
    setDraft(null);
  });
  const formattedBaseline = () => {
    const initial = baseline();
    if (props.field === "corner_radius" && (props.baseline?.cornerRadii.length ?? 0) > 1)
      return props.baseline!.cornerRadii.join(" / ") + " px";
    return initial === undefined
      ? "Not read"
      : typeof initial === "number"
        ? `${initial} ${unit()}`
        : initial
          ? "On"
          : "Off";
  };
  const save = (next: number | boolean) => props.save({ [keys()[0]]: true, [keys()[1]]: next });
  return (
    <row class={styles.line}>
      <column class={styles.grow}>
        <text>{props.label}</text>
        <text
          class={styles.detail}
        >{`User config: ${formattedBaseline()}${cantDisableFocus() ? " · edit KDL to disable" : ""}`}</text>
      </column>
      <Show when={enabled()}>
        <text class={styles.pill}>Overridden</text>
      </Show>
      <Show
        when={isNumeric()}
        fallback={
          <M3Switch
            ariaLabel={props.label}
            checked={value() === true}
            disabled={!editable() || cantDisableFocus()}
            onToggle={() => save(value() !== true)}
          />
        }
      >
        <TextField
          class={styles.numeric}
          ariaLabel={props.label}
          value={draft() ?? String(value())}
          onInput={(event) => setDraft(event.value)}
        />
        <M3Button
          size="sm"
          variant="neutral-tonal"
          disabled={!editable() || !validDraft()}
          onClick={() => {
            save(Number(draft()));
            setDraft(null);
          }}
        >
          <text>Apply</text>
        </M3Button>
      </Show>
      <Show when={enabled()}>
        <M3Button
          testId={`niri-reset-${props.field}`}
          ariaLabel={`Reset ${props.label}`}
          size="sm"
          variant="text"
          onClick={() => {
            setDraft(null);
            props.reset(props.field);
          }}
        >
          <text>Reset</text>
        </M3Button>
      </Show>
    </row>
  );
}

function DisplayEditor(props: {
  output: NiriOutput;
  disabled: boolean;
  previewing: boolean;
  stage: (config: OutputConfig) => void;
}): NativeChild {
  const [modeIndex, setModeIndex] = createSignal<number | null>(null);
  const [transform, setTransform] = createSignal<OutputConfig["transform"]>();
  const [vrr, setVrr] = createSignal<boolean>();
  const [scale, setScale] = createSignal<string>();
  const [x, setX] = createSignal<string>(),
    [y, setY] = createSignal<string>();
  const output = () => props.output;
  const logical = () => output().logical;
  createEffect(
    () => JSON.stringify([output(), props.previewing]),
    () => {
      setModeIndex(null);
      setTransform(undefined);
      setVrr(undefined);
      setScale(undefined);
      setX(undefined);
      setY(undefined);
    },
  );
  const mode = () => output().modes[modeIndex() ?? output().currentMode ?? -1];
  const rotation = () => transform() ?? logical()?.transform ?? "Normal";
  const refresh = () => vrr() ?? output().vrrEnabled;
  const scaleValue = () => Number(scale() ?? logical()?.scale ?? 1);
  const position = () => ({
    x: Number(x() ?? logical()?.x ?? 0),
    y: Number(y() ?? logical()?.y ?? 0),
  });
  const change = (): OutputConfig => {
    const selected = mode();
    const original = logical();
    const nextPosition = position();
    return {
      ...(modeIndex() !== null && modeIndex() !== output().currentMode && selected
        ? { mode: selected }
        : {}),
      ...(scale() !== undefined && scaleValue() !== original?.scale ? { scale: scaleValue() } : {}),
      ...(rotation() !== original?.transform ? { transform: rotation() } : {}),
      ...(x() !== undefined || y() !== undefined ? { position: nextPosition } : {}),
      ...(refresh() !== output().vrrEnabled ? { vrr: refresh() } : {}),
    };
  };
  const invalid = () =>
    !logical() ||
    !(scaleValue() >= 0.1 && scaleValue() <= 10) ||
    [x(), y()].some((value) => value !== undefined && value.trim() === "") ||
    Object.values(position()).some(
      (n) => !Number.isInteger(n) || n < -2147483648 || n > 2147483647,
    );
  return (
    <column class={styles.form}>
      <row class={styles.line}>
        <text class={styles.grow}>Resolution and refresh rate</text>
        <M3Button
          size="sm"
          variant="neutral-tonal"
          ariaLabel="Cycle display mode"
          disabled={props.disabled || output().modes.length < 2}
          onClick={() =>
            setModeIndex(((modeIndex() ?? output().currentMode ?? -1) + 1) % output().modes.length)
          }
        >
          <text class={styles.metric} data-tabular="true">
            {mode()
              ? `${mode()!.width} × ${mode()!.height} · ${mode()!.refreshRate / 1000} Hz`
              : "No mode"}
          </text>
        </M3Button>
      </row>
      <row class={styles.line}>
        <text class={styles.grow}>Scale</text>
        <NumericField
          label="Output scale"
          value={scale() ?? String(logical()?.scale ?? "")}
          onInput={setScale}
        />
        <M3Button
          size="sm"
          variant="neutral-tonal"
          ariaLabel="Cycle output transform"
          disabled={props.disabled}
          onClick={() =>
            setTransform(transforms[(transforms.indexOf(rotation()) + 1) % transforms.length]!)
          }
        >
          <text>{`Transform: ${transformNames[rotation()]}`}</text>
        </M3Button>
      </row>
      <row class={styles.line}>
        <text class={styles.grow}>Logical position</text>
        <text class={styles.detail}>X</text>
        <NumericField
          label="Output X position"
          value={x() ?? String(logical()?.x ?? "")}
          onInput={setX}
        />
        <text class={styles.detail}>Y</text>
        <NumericField
          label="Output Y position"
          value={y() ?? String(logical()?.y ?? "")}
          onInput={setY}
        />
      </row>
      <row class={styles.line}>
        <text class={styles.grow}>
          {output().vrrSupported
            ? "Variable refresh rate"
            : "Variable refresh rate unavailable on this display"}
        </text>
        <M3Switch
          ariaLabel="Variable refresh rate"
          checked={refresh()}
          disabled={props.disabled || !output().vrrSupported}
          onToggle={() => setVrr(!refresh())}
        />
      </row>
      <row class={styles.actions}>
        <M3Button
          testId="niri-test-display"
          variant="accent-tonal"
          class={styles.apply}
          disabled={props.disabled || invalid() || !Object.keys(change()).length}
          onClick={() => props.stage(change())}
        >
          <text>Test display changes</text>
        </M3Button>
      </row>
    </column>
  );
}

export default function NiriSettingsPage(props: PluginSettingsProps): NativeChild {
  const { data } = useTopic<NiriSnapshot>(() => props.client(), stateTopic);
  const blurMode = useBackgroundBlurMode();
  const [config, setConfig] = createSignal<NiriConfig>(NIRI_DEFAULTS);
  const [zoomDraft, setZoomDraft] = createSignal<number | undefined>();
  let dragging = false;
  const [error, setError] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  const [selected, select] = createSignal<string>();
  const [remaining, setRemaining] = createSignal(15);
  const connected = () => data()?.capability === "available";
  const outputs = () => data()?.outputs.filter((output) => output.logical !== null) ?? [];
  const activeOutput = createMemo(
    () => outputs().find((output) => output.name === selected()) ?? outputs()[0],
  );
  const pending = () => data()?.pendingOutputConfirmation;
  const outputOptions = createMemo(() =>
    outputs().map((output) => ({ id: output.name, label: output.name, disabled: !!pending() })),
  );
  const status = () =>
    !data()
      ? "Connecting…"
      : connected()
        ? "Connected"
        : data()?.capability === "unsupported"
          ? "Unsupported"
          : "Disconnected";
  const failed = (reason: unknown) =>
    setError(reason instanceof Error ? reason.message : String(reason));
  let settingsVersion = 0;
  let lastSnapshotConfig: NiriConfig | undefined;
  createEffect(
    () => data()?.config,
    (next) => {
      const previous = lastSnapshotConfig;
      lastSnapshotConfig = next;
      if (
        !next ||
        (previous &&
          (Object.keys(NIRI_DEFAULTS) as (keyof NiriConfig)[]).every(
            (key) => previous[key] === next[key],
          ))
      )
        return;
      settingsVersion++;
      setConfig({ ...NIRI_DEFAULTS, ...next });
    },
  );
  createEffect(
    () => props.readSettings,
    (reader) => {
      if (!reader) return;
      const version = settingsVersion;
      let disposed = false;
      void reader().then(
        (values) => {
          if (!disposed && version === settingsVersion) setConfig(sanitizeNiriConfig(values));
        },
        (reason) => {
          if (!disposed) failed(reason);
        },
      );
      return () => {
        disposed = true;
      };
    },
  );
  createEffect(
    () => config().zoom_scale,
    () => {
      setZoomDraft(undefined);
    },
  );

  const updateCountdown = (expires = pending()?.expiresAt) => {
    if (expires !== undefined)
      setRemaining(Math.max(0, Math.min(15, Math.ceil((expires - Date.now()) / 1000))));
  };
  createEffect(() => pending()?.expiresAt, updateCountdown);
  createInterval(updateCountdown, () => (pending() ? 250 : false));
  async function invoke(action: string, payload?: unknown): Promise<void> {
    setError(undefined);
    try {
      const client = props.client();
      if (!client) throw new Error("Shell bus is unavailable");
      await client.invokeCommand(commandPrefix + action, [], payload);
    } catch (reason) {
      failed(reason);
    }
  }
  async function save(patch: Partial<NiriConfig>): Promise<void> {
    setError(undefined);
    try {
      const committed = await props.patchSettings?.(patch);
      if (!committed) throw new Error("Settings were not saved");
      settingsVersion++;
      setConfig((values) => sanitizeNiriConfig({ ...values, ...committed }));
    } catch (reason) {
      failed(reason);
    }
  }
  async function copy(): Promise<void> {
    try {
      await writeClipboardText(data()?.includeSnippet ?? includeSnippet).promise;
      setCopied(true);
    } catch (reason) {
      failed(reason);
    }
  }
  function toggle(
    key: ToggleKey,
    label: string,
    disabled: () => boolean = () => false,
  ): NativeChild {
    return (
      <row class={styles.line}>
        <text class={styles.grow}>{label}</text>
        <M3Switch
          ariaLabel={label}
          checked={config()[key]}
          disabled={disabled()}
          onToggle={() => void save({ [key]: !config()[key] })}
        />
      </row>
    );
  }
  const configStatusText = () => {
    const statusValue = data()?.configStatus ?? (data()?.configFailed ? "failed" : "unknown");
    const reloadLabel =
      statusValue === "failed" ? "failed" : statusValue === "ok" ? "accepted" : "not yet observed";
    const includeLabel = !data()?.kdlLoaded ? "unread" : data()?.includeWired ? "wired" : "missing";
    return `Last config reload: ${reloadLabel} · Managed include: ${includeLabel}`;
  };
  const stockPresetChords = new Set(["Mod+D", "Mod+V", "Mod+W"]);
  const allStockPresetsOccupied = () =>
    config().enable_binds &&
    (data()?.bindConflicts ?? []).filter(
      (conflict) => conflict.reason === "chord" && stockPresetChords.has(conflict.chord),
    ).length === stockPresetChords.size;
  const xrayRuleStatus = () => {
    if (!config().enable_rules || !config().disable_chrome_xray) return "X-ray rule: not requested";
    if (data()?.chromeXrayRuleSupported === true) return "X-ray rule: validator accepted";
    if (data()?.chromeXrayRuleSupported === false) {
      return "X-ray rule: validator rejected (only the wallpaper rule is applied)";
    }
    return "X-ray rule: waiting for validator";
  };
  function saveZoom(value: number): void {
    void save({ zoom_scale: value }).finally(() => setZoomDraft(undefined));
  }

  return (
    <column
      testId="plugin-niri-settings"
      class={styles.page}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.repeat && pending()) {
          event.preventDefault();
          event.stopPropagation();
          void invoke("cancel-output");
        }
      }}
    >
      <Show when={pending()}>
        {(confirmation) => (
          <column class={styles.confirmation} testId="niri-output-confirmation">
            <text role="heading" class={styles.title}>
              Keep these display changes?
            </text>
            <text
              testId="niri-output-countdown"
              data-tabular="true"
            >{`${confirmation().output} reverts in ${remaining()} s unless you confirm.`}</text>
            <row class={styles.actions}>
              <M3Button
                testId="niri-output-confirm"
                variant="filled"
                ref={(node) => {
                  focus(node);
                  scrollIntoView(node, { block: "nearest" });
                }}
                onClick={() => void invoke("confirm-output")}
              >
                <text>Confirm</text>
              </M3Button>
              <M3Button
                testId="niri-output-revert"
                variant="neutral-tonal"
                onClick={() => void invoke("cancel-output")}
              >
                <text>Revert</text>
              </M3Button>
            </row>
          </column>
        )}
      </Show>
      <Card title="Connection and configuration">
        <row class={styles.line}>
          <text
            class={styles.grow}
          >{`$NIRI_SOCKET${data()?.version ? ` · ${data()!.version}` : ""}`}</text>
          <text class={styles.pill} testId="niri-connection-status">
            {status()}
          </text>
          <M3Button size="sm" variant="text" onClick={() => void invoke("refresh")}>
            <text>Refresh</text>
          </M3Button>
        </row>
        <text testId="niri-config-status" class={styles.detail}>
          {configStatusText()}
        </text>
        <Show when={data()?.configRoot}>
          {(root) => (
            <text testId="niri-config-root" class={styles.monoDetail}>
              {`Config root: ${root()}`}
            </text>
          )}
        </Show>
        <Show when={data()?.configFailed}>
          <text role="alert" class={styles.alert}>
            Config reload failed
          </text>
        </Show>
        <Show when={data()?.lastRollback}>
          {(receipt) => (
            <text class={styles.detail}>
              {receipt().error
                ? `Rollback of ${receipt().fragment} failed: ${receipt().error}`
                : `Rolled back ${receipt().fragment} to the last accepted configuration.`}
            </text>
          )}
        </Show>
        <For each={data()?.shadowWarnings ?? []} keyed={(warning) => warning.domain}>
          {(warning) => (
            <text testId={`niri-shadow-${warning().domain}`} class={styles.detail}>
              {warning().message}
            </text>
          )}
        </For>
        <Show when={error() ?? data()?.diagnostic}>
          <text role="alert" class={styles.alert}>
            {error() ?? data()?.diagnostic}
          </text>
        </Show>
        <Show when={connected() && data()?.kdlLoaded && data()?.includeWired === false}>
          <column testId="niri-include-onboarding" class={styles.onboarding}>
            <text class={styles.title}>The managed include is missing</text>
            <text class={styles.detail}>
              Add this line to your Niri config. Place it before existing output blocks to manage
              displays.
            </text>
            <row class={styles.line}>
              <text class={styles.snippet}>{data()?.includeSnippet ?? includeSnippet}</text>
              <M3Button
                testId="niri-copy-include"
                size="sm"
                variant="neutral-tonal"
                onClick={() => void copy()}
              >
                <text>{copied() ? "Copied" : "Copy Snippet"}</text>
              </M3Button>
            </row>
          </column>
        </Show>
      </Card>
      <Card title="Theme and borders">
        {toggle("enable_theme", "Sync shell colors")}
        <row class={styles.line}>
          <M3SegmentedControl
            options={borderPresets}
            ariaLabel="Border tint preset"
            value={config().border_preset}
            onChange={(border_preset) => void save({ border_preset })}
          />
          <M3Button
            size="sm"
            variant="text"
            disabled={!connected()}
            onClick={() => void invoke("reapply")}
          >
            <text>Reapply</text>
          </M3Button>
        </row>
      </Card>
      <Card title="Surface rules and overview">
        <row class={styles.line}>
          <text class={styles.grow}>Wayland blur protocol</text>
          <text testId="niri-blur-protocol" class={styles.monoPill}>
            {formatBackgroundBlurMode(blurMode())}
          </text>
        </row>
        {toggle("enable_rules", "Manage shell layer rules")}
        {toggle(
          "disable_chrome_xray",
          "Blur content behind shell chrome instead of wallpaper (disable X-ray)",
          () => !config().enable_rules,
        )}
        <text class={styles.detail}>
          Higher GPU cost. On forks with liquid-glass, disabling X-ray also disables liquid glass on
          matched layers.
        </text>
        <text testId="niri-xray-rule-status" class={styles.detail}>
          {xrayRuleStatus()}
        </text>
        <M3SegmentedControl
          options={overviewModes}
          ariaLabel="Overview mode"
          value={config().overview_mode}
          onChange={(overview_mode) => void save({ overview_mode })}
        />
        <text
          class={styles.detail}
          data-tabular="true"
        >{`Custom overview zoom · ${Math.round((zoomDraft() ?? config().zoom_scale) * 100)}%`}</text>
        <M3Slider
          label="Custom overview zoom"
          value={(zoomDraft() ?? config().zoom_scale) * 100}
          step={5}
          onDraggingChange={(next) => {
            dragging = next;
            const draft = zoomDraft();
            if (!next && draft !== undefined) saveZoom(draft);
          }}
          onChange={(value) => {
            const zoom = Math.max(0.25, value / 100);
            setZoomDraft(zoom);
            if (!dragging) saveZoom(zoom);
          }}
        />
      </Card>
      <Card title="Layout, motion and input">
        {toggle("enable_motion_sync", "Honor the shell’s reduced motion setting")}
        {toggle("enable_input", "Apply layout and input overrides")}
        <Show when={data()?.keyboardLayouts}>
          {(keyboard) => (
            <text
              class={styles.detail}
            >{`Keyboard layout: ${keyboard().names[keyboard().currentIndex] ?? "Unknown"}`}</text>
          )}
        </Show>
        <For each={overrides} keyed={(definition) => definition.field}>
          {(definition) => (
            <OverrideRow
              field={definition().field}
              label={definition().label}
              config={config()}
              baseline={data()?.inputBaseline ?? null}
              save={(patch) => void save(patch)}
              reset={(field) => void invoke("reset-override", { field })}
            />
          )}
        </For>
      </Card>
      <Card title="Displays">
        {toggle("enable_outputs", "Manage confirmed display settings")}
        <Show when={data()?.outputRestorePending}>
          {(output) => (
            <text
              role="alert"
              class={styles.alert}
            >{`Waiting to restore ${output()}. Reconnect the display or refresh to retry.`}</text>
          )}
        </Show>
        <Show
          when={activeOutput()}
          fallback={<text class={styles.detail}>No active Niri displays.</text>}
        >
          <Show when={outputOptions().length > 1}>
            <M3SegmentedControl
              options={outputOptions()}
              value={activeOutput()!.name}
              onChange={select}
              ariaLabel="Display"
              compact
            />
          </Show>
          <Show when={activeOutput()?.name} keyed>
            {(_name) => (
              <DisplayEditor
                output={activeOutput()!}
                disabled={!!pending() || !!data()?.outputRestorePending || !config().enable_outputs}
                previewing={!!pending()}
                stage={(change) =>
                  void invoke("stage-output", { output: activeOutput()?.name, config: change })
                }
              />
            )}
          </Show>
        </Show>
      </Card>
      <Card title="Keybinds">
        {toggle("enable_binds", "Add z-shell shortcut presets")}
        <text class={styles.detail}>
          In Launcher, type ? for hotkeys or &gt; for live Niri actions.
        </text>
        <For each={data()?.bindConflicts ?? []} keyed={(conflict) => conflict.chord}>
          {(conflict) => (
            <text
              class={styles.detail}
            >{`${conflict().title} skipped: ${conflict().reason === "chord" ? "chord occupied" : "action already bound"} (${conflict().existingChord}).`}</text>
          )}
        </For>
        <Show when={allStockPresetsOccupied()}>
          <text class={styles.detail}>
            Stock Niri binds Mod+D, Mod+V, and Mod+W by default, so z-shell skips conflicting
            presets rather than overriding your config.
          </text>
        </Show>
      </Card>
    </column>
  );
}
