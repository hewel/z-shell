import {
  Button,
  For,
  Show,
  TextField,
  Transition,
  createDelay,
  createEffect,
  createInterval,
  createMemo,
  createSignal,
  focus,
  onCleanup,
  scrollIntoView,
  type Accessor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import {
  MenuListPrimitive,
  MenuRadioGroupPrimitive,
  MenuRadioItemPrimitive,
  MenuRootPrimitive,
} from "@hewel/zgui/primitives";
import { writeClipboardText } from "@hewel/zgui-services";
import { TABLER_ICON_PATHS } from "@z-shell/sdk";
import {
  M3Button,
  M3Collapsible,
  M3SegmentedControl,
  M3Slider,
  M3Switch,
} from "@z-shell/sdk/primitives";
import {
  M3_DURATIONS,
  SPRING_EPSILON,
  createM3Spring,
  formatBackgroundBlurMode,
  useBackgroundBlurMode,
  useGlobalMotionScheme,
  useTopic,
  type MotionScheme,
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
import { presetChords } from "./launcher.ts";
import { transforms, type NiriOutput } from "./socket.ts";
import { commandPrefix, stateTopic, type NiriSnapshot } from "./service.ts";
import styles from "./settings-page.module.css";

type NiriTabId = "rules" | "input" | "displays" | "keybinds";

type ToggleKey =
  | "enable_theme"
  | "enable_rules"
  | "disable_chrome_xray"
  | "enable_motion_sync"
  | "enable_input"
  | "enable_outputs"
  | "enable_binds";

const niriTabs = [
  { id: "rules", label: "Rules & Overview", testId: "niri-tab-rules" },
  { id: "input", label: "Layout & Input", testId: "niri-tab-input" },
  { id: "displays", label: "Displays", testId: "niri-tab-displays" },
  { id: "keybinds", label: "Keybinds", testId: "niri-tab-keybinds" },
] as const;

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

interface PickerOption {
  readonly value: string;
  readonly label: string;
  readonly tag?: string;
  readonly testId?: string;
}

interface ModeEntry {
  readonly key: string;
  readonly index: number;
  readonly mode: NiriOutput["modes"][number];
  readonly label: string;
}

function formatModeLabel(mode: NiriOutput["modes"][number]): string {
  const hz = mode.refreshRate / 1000;
  const hzText = Number.isInteger(hz) ? String(hz) : hz.toFixed(2).replace(/\.?0+$/, "");
  return `${mode.width} × ${mode.height} @ ${hzText} Hz`;
}

function buildModeEntries(modes: NiriOutput["modes"]): readonly ModeEntry[] {
  const counts = new Map<string, number>();
  return modes.map((mode, index) => {
    const base = `${mode.width}x${mode.height}@${mode.refreshRate}`;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    const key = seen === 0 ? base : `${base}#${seen}`;
    return { key, index, mode, label: formatModeLabel(mode) };
  });
}

function Card(props: { title: string; children?: NativeChild; testId?: string }): NativeChild {
  return (
    <column layout class={styles.card} testId={props.testId ?? null}>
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

function PickerTrigger(props: {
  readonly label: string;
  readonly valueText: string;
  readonly mono?: boolean;
  readonly testId: string;
  readonly ariaLabel: string;
  readonly open: boolean;
  readonly disabled: boolean;
  readonly scheme: Accessor<MotionScheme>;
  readonly triggerRef: (node: NativeNode) => void;
  readonly onToggle: () => void;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}): NativeChild {
  const chevronDeg = createM3Spring(() => (props.open ? 180 : 0), "fastSpatial", {
    scheme: () => props.scheme(),
    epsilon: SPRING_EPSILON.deg,
  });

  return (
    <column class={styles.pickerField}>
      <text class={styles.pickerLabel}>{props.label}</text>
      <Button
        ref={props.triggerRef}
        testId={props.testId}
        ariaLabel={props.ariaLabel}
        expanded={props.open}
        disabled={props.disabled}
        onClick={props.onToggle}
        onKeyDown={(event) => {
          if (props.disabled) return;
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !props.open) {
            event.preventDefault();
            event.stopPropagation();
            props.onOpen();
          } else if (event.key === "Escape" && props.open) {
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }
        }}
        class={styles.pickerTrigger}
        data-open={props.open ? "true" : null}
      >
        <text
          data-tabular={props.mono ? "true" : null}
          class={props.mono ? styles.pickerValueMono : styles.pickerValue}
        >
          {props.valueText}
        </text>
        <vector
          ariaHidden
          d={TABLER_ICON_PATHS.expandMore.d}
          viewBox={TABLER_ICON_PATHS.expandMore.viewBox}
          class={styles.pickerChevron}
          style={{ transform: `rotate(${chevronDeg().toFixed(1)}deg)` }}
        />
      </Button>
    </column>
  );
}

function PickerMenu(props: {
  readonly open: boolean;
  readonly disabled: boolean;
  readonly menuLabel: string;
  readonly menuTestId: string;
  readonly value: string;
  readonly mono?: boolean;
  readonly options: readonly PickerOption[];
  readonly onSelect: (value: string) => void;
  readonly onClose: () => void;
}): NativeChild {
  const visible = () => props.open && !props.disabled && props.options.length > 0;

  return (
    <M3Collapsible open={visible()} gap={10}>
      <MenuRootPrimitive
        open={visible()}
        onOpenChange={(next) => {
          if (!next) props.onClose();
        }}
      >
        <MenuListPrimitive
          label={props.menuLabel}
          testId={props.menuTestId}
          dismissLayer={false}
          autoFocus={visible()}
          class={styles.pickerMenu}
        >
          <scroll class={styles.pickerScroll}>
            <MenuRadioGroupPrimitive
              label={props.menuLabel}
              value={props.value}
              onValueChange={(next) => {
                props.onSelect(next);
              }}
              class={styles.pickerRadioGroup}
            >
              <For each={props.options} keyed={(option) => option.value}>
                {(option) => {
                  const selected = () => option().value === props.value;
                  return (
                    <MenuRadioItemPrimitive
                      value={option().value}
                      testId={option().testId ?? null}
                      class={styles.pickerOption}
                    >
                      <row class={styles.pickerOptionRow}>
                        <text
                          data-tabular={props.mono ? "true" : null}
                          class={props.mono ? styles.pickerOptionMono : styles.pickerOptionText}
                        >
                          {option().label}
                        </text>
                        <Show when={option().tag}>
                          {(tag) => <text class={styles.pickerOptionTag}>{tag()}</text>}
                        </Show>
                        <Show when={selected()}>
                          <vector
                            ariaHidden
                            d={TABLER_ICON_PATHS.check.d}
                            viewBox={TABLER_ICON_PATHS.check.viewBox}
                            class={styles.pickerCheckIcon}
                          />
                        </Show>
                      </row>
                    </MenuRadioItemPrimitive>
                  );
                }}
              </For>
            </MenuRadioGroupPrimitive>
          </scroll>
        </MenuListPrimitive>
      </MenuRootPrimitive>
    </M3Collapsible>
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
  scheme: Accessor<MotionScheme>;
  stage: (config: OutputConfig) => void;
}): NativeChild {
  const [selectedModeKey, setSelectedModeKey] = createSignal<string | null>(null);
  const [transform, setTransform] = createSignal<OutputConfig["transform"]>();
  const [vrr, setVrr] = createSignal<boolean>();
  const [scale, setScale] = createSignal<string>();
  const [x, setX] = createSignal<string>(),
    [y, setY] = createSignal<string>();
  const [openPicker, setOpenPicker] = createSignal<null | "mode" | "transform">(null);

  let modeTrigger: NativeNode | undefined;
  let transformTrigger: NativeNode | undefined;

  const output = () => props.output;
  const logical = () => output().logical;
  const modeEntries = createMemo(() => buildModeEntries(output().modes));
  const currentModeEntry = createMemo(() => {
    const idx = output().currentMode;
    return idx != null && idx >= 0 ? modeEntries()[idx] : undefined;
  });
  const effectiveModeEntry = createMemo(() => {
    const key = selectedModeKey();
    if (key !== null) {
      const matched = modeEntries().find((entry) => entry.key === key);
      if (matched) return matched;
    }
    return currentModeEntry();
  });

  // Reset drafts whenever the active output identity, logical state, active mode, VRR, or preview changes.
  createEffect(
    () =>
      JSON.stringify([
        output().name,
        output().logical,
        output().currentMode,
        output().vrrEnabled,
        props.previewing,
      ]),
    () => {
      setSelectedModeKey(null);
      setTransform(undefined);
      setVrr(undefined);
      setScale(undefined);
      setX(undefined);
      setY(undefined);
      setOpenPicker(null);
    },
  );

  // Revalidate any pending mode choice if the advertised mode list changes on hotplug or EDID refresh.
  createEffect(
    () => JSON.stringify(output().modes),
    () => {
      const entries = modeEntries();
      const chosen = selectedModeKey();
      if (chosen !== null && !entries.some((entry) => entry.key === chosen)) {
        setSelectedModeKey(null);
        if (openPicker() === "mode") setOpenPicker(null);
      }
      if (entries.length === 0 && openPicker() === "mode") {
        setOpenPicker(null);
      }
    },
  );

  createEffect(
    () => props.disabled,
    (isDisabled) => {
      if (isDisabled) setOpenPicker(null);
    },
  );

  const modeOptions = createMemo<readonly PickerOption[]>(() =>
    modeEntries().map((entry) => ({
      value: entry.key,
      label: entry.label,
      ...(entry.index === output().currentMode ? { tag: "Current" } : {}),
      testId: `niri-mode-option-${entry.index}`,
    })),
  );

  const transformOptions = createMemo<readonly PickerOption[]>(() =>
    transforms.map((item) => ({
      value: item,
      label: transformNames[item],
      testId: `niri-transform-option-${item}`,
    })),
  );

  const rotation = () => transform() ?? logical()?.transform ?? "Normal";
  const refresh = () => vrr() ?? output().vrrEnabled;
  const scaleValue = () => Number(scale() ?? logical()?.scale ?? 1);
  const position = () => ({
    x: Number(x() ?? logical()?.x ?? 0),
    y: Number(y() ?? logical()?.y ?? 0),
  });

  const change = (): OutputConfig => {
    const selected = effectiveModeEntry();
    const current = currentModeEntry();
    const original = logical();
    const nextPosition = position();
    return {
      ...(selectedModeKey() !== null && selected && selected.key !== current?.key
        ? { mode: selected.mode }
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

  const closePicker = (target: "mode" | "transform") => {
    if (openPicker() === target) setOpenPicker(null);
    const node = target === "mode" ? modeTrigger : transformTrigger;
    if (node) focus(node);
  };

  return (
    <column class={styles.form}>
      <row class={styles.pickerRow}>
        <PickerTrigger
          label="Resolution & refresh rate"
          valueText={effectiveModeEntry()?.label ?? "No mode advertised"}
          mono
          testId="niri-mode-picker"
          ariaLabel="Select resolution and refresh rate"
          open={openPicker() === "mode"}
          disabled={props.disabled || modeOptions().length === 0}
          scheme={props.scheme}
          triggerRef={(node) => {
            modeTrigger = node;
          }}
          onToggle={() => setOpenPicker((cur) => (cur === "mode" ? null : "mode"))}
          onOpen={() => setOpenPicker("mode")}
          onClose={() => closePicker("mode")}
        />
        <PickerTrigger
          label="Transform"
          valueText={transformNames[rotation()]}
          testId="niri-transform-picker"
          ariaLabel="Select output transform"
          open={openPicker() === "transform"}
          disabled={props.disabled}
          scheme={props.scheme}
          triggerRef={(node) => {
            transformTrigger = node;
          }}
          onToggle={() => setOpenPicker((cur) => (cur === "transform" ? null : "transform"))}
          onOpen={() => setOpenPicker("transform")}
          onClose={() => closePicker("transform")}
        />
      </row>

      <PickerMenu
        open={openPicker() === "mode"}
        disabled={props.disabled}
        menuLabel="Display modes"
        menuTestId="niri-mode-menu"
        value={effectiveModeEntry()?.key ?? ""}
        mono
        options={modeOptions()}
        onSelect={(key) => {
          const currentKey = currentModeEntry()?.key;
          setSelectedModeKey(key === currentKey ? null : key);
        }}
        onClose={() => closePicker("mode")}
      />

      <PickerMenu
        open={openPicker() === "transform"}
        disabled={props.disabled}
        menuLabel="Output transforms"
        menuTestId="niri-transform-menu"
        value={rotation()}
        options={transformOptions()}
        onSelect={(next) => {
          const matched = transforms.find((item) => item === next);
          if (matched) setTransform(matched);
        }}
        onClose={() => closePicker("transform")}
      />

      <row layout="position" class={styles.metricsRow}>
        <column class={styles.metricField}>
          <text class={styles.pickerLabel}>Scale</text>
          <NumericField
            label="Output scale"
            value={scale() ?? String(logical()?.scale ?? "")}
            onInput={setScale}
          />
        </column>
        <column class={styles.metricField}>
          <text class={styles.pickerLabel}>Logical X</text>
          <NumericField
            label="Output X position"
            value={x() ?? String(logical()?.x ?? "")}
            onInput={setX}
          />
        </column>
        <column class={styles.metricField}>
          <text class={styles.pickerLabel}>Logical Y</text>
          <NumericField
            label="Output Y position"
            value={y() ?? String(logical()?.y ?? "")}
            onInput={setY}
          />
        </column>
        <row class={styles.vrrToggleBox}>
          <text class={styles.vrrLabel}>{output().vrrSupported ? "VRR" : "VRR unavailable"}</text>
          <M3Switch
            ariaLabel="Variable refresh rate"
            checked={refresh()}
            disabled={props.disabled || !output().vrrSupported}
            onToggle={() => setVrr(!refresh())}
          />
        </row>
      </row>

      <row layout="position" class={styles.actions}>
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
  const scheme = useGlobalMotionScheme();
  const [activeTab, setActiveTab] = createSignal<NiriTabId>("rules");
  const [config, setConfig] = createSignal<NiriConfig>(NIRI_DEFAULTS);
  const [zoomDraft, setZoomDraft] = createSignal<number | undefined>();
  let dragging = false;
  const [error, setError] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  const [selected, select] = createSignal<string>();
  const [remaining, setRemaining] = createSignal(15);

  const copiedDelay = createDelay();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    copiedDelay.cancel();
  });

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
    () =>
      outputs()
        .map((output) => output.name)
        .join("\0"),
    () => {
      const current = selected();
      if (current !== undefined && !outputs().some((output) => output.name === current)) {
        select(undefined);
      }
    },
  );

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
      let cancelled = false;
      void reader().then(
        (values) => {
          if (!disposed && !cancelled && version === settingsVersion) {
            setConfig(sanitizeNiriConfig(values));
          }
        },
        (reason) => {
          if (!disposed && !cancelled) failed(reason);
        },
      );
      return () => {
        cancelled = true;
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
      copiedDelay.schedule(2500, () => {
        if (!disposed) setCopied(false);
      });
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
  const allStockPresetsOccupied = () =>
    config().enable_binds &&
    (data()?.bindConflicts ?? []).filter(
      (conflict) => conflict.reason === "chord" && presetChords.has(conflict.chord),
    ).length === presetChords.size;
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
      <M3SegmentedControl
        options={niriTabs}
        ariaLabel="Niri settings sections"
        value={activeTab()}
        onChange={setActiveTab}
      />

      <Show when={pending()}>
        {(confirmation) => (
          <row class={styles.confirmation} testId="niri-output-confirmation">
            <column class={styles.grow}>
              <text role="heading" class={styles.confirmationTitle}>
                Keep these display changes?
              </text>
              <text
                testId="niri-output-countdown"
                data-tabular="true"
                class={styles.confirmationDetail}
              >{`${confirmation().output} reverts in ${remaining()} s unless you confirm · Esc to revert`}</text>
            </column>
            <row class={styles.actions}>
              <M3Button
                testId="niri-output-revert"
                size="sm"
                variant="neutral-tonal"
                onClick={() => void invoke("cancel-output")}
              >
                <text>Revert</text>
              </M3Button>
              <M3Button
                testId="niri-output-confirm"
                size="sm"
                variant="filled"
                ref={(node) => {
                  focus(node);
                  scrollIntoView(node, { block: "nearest" });
                }}
                onClick={() => void invoke("confirm-output")}
                class={styles.confirmBtn}
              >
                <vector
                  ariaHidden
                  d={TABLER_ICON_PATHS.check.d}
                  viewBox={TABLER_ICON_PATHS.check.viewBox}
                  class={styles.confirmBtnIcon}
                />
                <text>Confirm</text>
              </M3Button>
            </row>
          </row>
        )}
      </Show>

      <column layout class={styles.statusStrip} testId="niri-connection-card">
        <row class={styles.line}>
          <text class={styles.socketLabel}>
            {`$NIRI_SOCKET${data()?.version ? ` · v${data()!.version}` : ""}`}
          </text>
          <text
            class={styles.pill}
            data-connected={connected() ? "true" : null}
            testId="niri-connection-status"
          >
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
            <text class={styles.subTitle}>The managed include is missing</text>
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
      </column>

      <Transition value={activeTab()} mode="fade-through" duration={M3_DURATIONS.short4}>
        {(tab) => {
          if (tab === "rules")
            return (
              <column class={styles.tabPanel} testId="niri-panel-rules">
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
                    Higher GPU cost. On forks with liquid-glass, disabling X-ray also disables
                    liquid glass on matched layers.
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
              </column>
            );
          if (tab === "input")
            return (
              <column class={styles.tabPanel} testId="niri-panel-input">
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
              </column>
            );
          if (tab === "displays")
            return (
              <column class={styles.tabPanel} testId="niri-panel-displays">
                <Card title="Displays">
                  <row class={styles.displayHeaderRow}>
                    <Show
                      when={outputOptions().length > 1}
                      fallback={
                        <Show when={activeOutput()}>
                          {(output) => <text class={styles.monoPill}>{output().name}</text>}
                        </Show>
                      }
                    >
                      <M3SegmentedControl
                        options={outputOptions()}
                        value={activeOutput()!.name}
                        onChange={select}
                        ariaLabel="Display"
                        compact
                      />
                    </Show>
                    <row class={styles.manageOutputsToggle}>
                      <text class={styles.detail}>Manage outputs</text>
                      <M3Switch
                        ariaLabel="Manage confirmed display settings"
                        checked={config().enable_outputs}
                        onToggle={() => void save({ enable_outputs: !config().enable_outputs })}
                      />
                    </row>
                  </row>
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
                    <Transition
                      value={activeOutput()?.name}
                      mode="fade"
                      duration={M3_DURATIONS.short3}
                    >
                      {() => (
                        <DisplayEditor
                          output={activeOutput()!}
                          disabled={
                            !!pending() ||
                            !!data()?.outputRestorePending ||
                            !config().enable_outputs
                          }
                          previewing={!!pending()}
                          scheme={scheme}
                          stage={(change) =>
                            void invoke("stage-output", {
                              output: activeOutput()?.name,
                              config: change,
                            })
                          }
                        />
                      )}
                    </Transition>
                  </Show>
                </Card>
              </column>
            );
          return (
            <column class={styles.tabPanel} testId="niri-panel-keybinds">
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
                  <text testId="niri-stock-bind-note" class={styles.detail}>
                    Stock Niri binds Mod+D, Mod+V, and Mod+W by default, so z-shell skips
                    conflicting presets rather than overriding your config.
                  </text>
                </Show>
              </Card>
            </column>
          );
        }}
      </Transition>
    </column>
  );
}
