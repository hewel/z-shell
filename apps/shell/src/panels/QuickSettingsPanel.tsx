import {
  Button,
  For,
  Image,
  Show,
  Transition,
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  cx,
  untrack,
  type NativeChild,
  type TransitionMode,
} from "@hewel/zgui";
import { M3Collapsible, M3Motion, M3SliderRow } from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon, type ShellIconName } from "../icons.tsx";
import { BentoTile } from "../bento/BentoTile.tsx";
import { measureBentoBox } from "../bento/grid.ts";
import { renderFaceSafely } from "../faces/index.ts";
import { faceAppearance, faceBox } from "../surfaces/desktop-widgets/face-model.ts";
import { M3_DURATIONS, createM3Spring, useMotionScheme } from "../motion.ts";
import { SHELL_ROSETTE_CLIP_40, SHELL_ROSETTE_PATH } from "../shapes.ts";
import { useShellStore, type QuickSettingsPageId } from "../store.ts";
import {
  formatDurationSeconds,
  formatKeepAwakeRemaining,
  formatUptimeCompact,
  supportsTimedKeepAwake,
  type BatteryState,
  type PowerConfirmAction,
  type QuickSettingsBentoTile,
  type QuickSettingsTileId,
} from "../topics.ts";
import { POWER_PROFILE_META } from "./BatteryPanel.tsx";
import styles from "./QuickSettingsPanel.module.css";
import { QuickSettingsIconButton, quickSettingsSubpages } from "./QuickSettingsSubpages.tsx";

const primary = "var(--color-primary)";
const onPrimaryContainer = "var(--color-on-primary-container)";
const onSurface = "var(--color-on-surface)";
const muted = "var(--color-on-surface-variant)";

const safePowerActions = [
  { label: "Lock", icon: "lock", action: "lock" },
  { label: "Suspend", icon: "sleep", action: "suspend" },
] as const satisfies readonly { label: string; icon: ShellIconName; action: PowerConfirmAction }[];

const sessionPowerActions = [
  { label: "Log out", icon: "logout", action: "logout", danger: false },
  { label: "Reboot", icon: "reboot", action: "reboot", danger: false },
  { label: "Power off", icon: "power", action: "poweroff", danger: true },
] as const satisfies readonly {
  label: string;
  icon: ShellIconName;
  action: PowerConfirmAction;
  danger: boolean;
}[];

const batteryLabels: Readonly<Record<BatteryState, string>> = {
  unknown: "Unknown",
  charging: "Charging",
  discharging: "Discharging",
  full: "Full",
  pending_charge: "Pending charge",
  pending_discharge: "Pending discharge",
};

export function PrecisionSliderRow(props: {
  label: string;
  icon: ShellIconName;
  iconLabel?: string;
  sliderTestId?: string;
  value: number;
  disabled?: boolean;
  onIconClick?: () => void;
  onChange: (value: number) => void;
  trailingTestId?: string;
  trailingLabel?: string;
  onTrailingClick?: () => void;
  showTrailingSlot?: boolean;
  valueLabel?: string;
}): NativeChild {
  return (
    <M3SliderRow
      label={props.label}
      value={props.value}
      {...(props.valueLabel !== undefined ? { valueLabel: props.valueLabel } : {})}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.sliderTestId !== undefined ? { sliderTestId: props.sliderTestId } : {})}
      {...(props.iconLabel !== undefined ? { iconLabel: props.iconLabel } : {})}
      {...(props.onIconClick ? { onIconClick: props.onIconClick } : {})}
      {...(props.showTrailingSlot !== undefined
        ? { showTrailingSlot: props.showTrailingSlot }
        : {})}
      leadingIcon={({ dragging }) => (
        <ShellIcon name={props.icon} size={16} color={dragging ? onPrimaryContainer : onSurface} />
      )}
      onChange={props.onChange}
      {...(props.onTrailingClick
        ? {
            trailing: (
              <Button
                testId={props.trailingTestId ?? null}
                ariaLabel={props.trailingLabel ?? `Open ${props.label}`}
                onClick={() => props.onTrailingClick?.()}
                class={styles.sliderTrailingBtn}
              >
                <ShellIcon name="chevronRight" size={16} color={muted} />
              </Button>
            ),
          }
        : {})}
    />
  );
}

interface QuickTileProps {
  id: string;
  label: string;
  detail: string;
  icon: ShellIconName;
  active?: boolean;
  checked?: boolean;
  toggle?: boolean;
  disabled?: boolean;
  onClick: () => void;
  open?: () => void;
  openMode?: "navigate" | "expand";
  expanded?: boolean;
  openDisabled?: boolean;
}

const defaultTiles: readonly QuickSettingsBentoTile[] = [
  { id: "wifi", x: 0, y: 0, w: 2, h: 1, shape: "pill", polarity: "auto" },
  { id: "bluetooth", x: 2, y: 0, w: 2, h: 1, shape: "pill", polarity: "auto" },
  { id: "keep-awake", x: 0, y: 1, w: 1, h: 1, shape: "circle", polarity: "auto" },
  { id: "dnd", x: 1, y: 1, w: 1, h: 1, shape: "circle", polarity: "auto" },
  { id: "power-profile", x: 2, y: 1, w: 2, h: 1, shape: "pill", polarity: "auto" },
  { id: "wallpaper", x: 0, y: 2, w: 2, h: 1, shape: "pill", polarity: "auto" },
  { id: "clipboard", x: 2, y: 2, w: 2, h: 1, shape: "pill", polarity: "auto" },
];

function BentoControls(props: { controls: Record<QuickSettingsTileId, QuickTileProps> }) {
  const store = useShellStore();
  const tiles = createMemo(() => {
    const custom = store.settings.data()?.quick_settings?.tiles;
    return custom?.length ? custom : defaultTiles;
  });
  // 396px panel minus the popover border and main page padding.
  const grid = { columns: 4, rows: 8, gap: 10, unit: 84 };
  const height = createMemo(() =>
    Math.max(...tiles().map(({ y, h }) => (y + h) * (grid.unit + grid.gap) - grid.gap)),
  );
  return (
    <box class={styles.bentoGrid} style={{ height: `${height()}px` }}>
      <For each={tiles()} keyed={(tile) => tile.id}>
        {(tile) => {
          const rect = createMemo(() => {
            const { x, y, w, h } = tile();
            return measureBentoBox(x, y, w, h, grid);
          });
          const control = props.controls[untrack(tile).id];
          return (
            <box
              class={styles.bentoCell}
              testId={`qs-bento-${tile().id}`}
              style={{ left: `${rect().x}px`, top: `${rect().y}px` }}
            >
              <BentoTile
                shape={tile().shape}
                polarity={tile().polarity}
                box={rect()}
                appearance={store.resolvedAppearance()}
                align="stretch"
              >
                {renderFaceSafely(
                  "control.tile",
                  tile().face ??
                    (store.resolvedAppearance().iconPack === "nothing" ||
                    store.resolvedAppearance().motionProfile === "mechanical"
                      ? "nothing:bento-tile"
                      : "material:control-tile"),
                  {
                    id: tile().id,
                    box: faceBox(tile(), rect()),
                    appearance: faceAppearance(store.resolvedAppearance(), tile().polarity),
                    label: tile().id === "power-profile" ? "Power" : control.label,
                    get icon() {
                      return control.icon;
                    },
                    get detail() {
                      return control.detail;
                    },
                    get state() {
                      return control.disabled
                        ? "unavailable"
                        : control.active
                          ? "on"
                          : control.checked
                            ? "mixed"
                            : "off";
                    },
                    pending: false,
                    expandable: !!control.open,
                    get expanded() {
                      return !!control.expanded;
                    },
                    onToggle: control.onClick,
                    ...(control.open ? { onExpand: control.open } : {}),
                  },
                )}
              </BentoTile>
            </box>
          );
        }}
      </For>
    </box>
  );
}

function QuickTile(props: QuickTileProps): NativeChild {
  const scheme = useMotionScheme();
  const iconPop = createM3Spring(() => 1, "fastSpatial", { scheme, overrideScheme: "expressive" });
  const chevronProgress = createM3Spring(() => (props.expanded ? 1 : 0), "fastSpatial", { scheme });
  let prevActive = untrack(() => Boolean(props.active));
  createEffect(
    () => Boolean(props.active),
    (next) => {
      if (next === prevActive) return;
      prevActive = next;
      iconPop.impulse(-8.5);
    },
  );
  const isExpand = () => props.openMode === "expand";
  const splitDisabled = () => props.openDisabled ?? false;
  const chevronRotation = () => {
    if (scheme() === "reduced") return "none";
    const deg = Math.max(0, Math.min(180, chevronProgress() * 180));
    return `rotate(${deg.toFixed(2)}deg)`;
  };
  return (
    <row
      testId={`qs-tile-card-${props.id}`}
      data-qs-tile="true"
      data-active={props.active ? "true" : "false"}
      data-expanded={props.expanded ? "true" : "false"}
      class={cx("zs-qs-tile", styles.qsTileCard)}
    >
      <Button
        testId={`qs-tile-${props.id}`}
        ariaLabel={props.label}
        checked={props.toggle ? (props.checked ?? props.active ?? false) : null}
        disabled={props.disabled ?? false}
        data-active={props.active ? "true" : "false"}
        data-has-open={props.open ? "true" : "false"}
        data-disabled={props.disabled ? "true" : "false"}
        onClick={props.onClick}
        class={styles.qsTileBtn}
      >
        <row data-press-visual="card" class={cx(styles.row, styles.grow)}>
          <box
            ariaHidden
            data-qs-tile-icon="true"
            data-active={props.active ? "true" : "false"}
            class={cx("zs-qs-tile-icon", styles.qsTileIcon)}
            style={{
              transform:
                scheme() === "reduced"
                  ? "none"
                  : `scale(${Math.max(0.8, Math.min(1.12, iconPop())).toFixed(4)})`,
            }}
          >
            <ShellIcon name={props.icon} size={16} color={props.active ? primary : muted} />
          </box>
          <column class={cx(styles.grow, styles.qsTileTextCol)}>
            <text class={cx("zs-qs-tile-label", styles.clipped, styles.qsTileLabel)}>
              {props.label}
            </text>
            <text
              class={cx("zs-qs-tile-detail", styles.clipped, styles.qsTileDetail)}
              data-active={props.active ? "true" : "false"}
            >
              {props.detail}
            </text>
          </column>
        </row>
      </Button>
      <Show when={props.open !== undefined} fallback={<box class={styles.hiddenSection} />}>
        <box
          ariaHidden
          data-split-divider="true"
          data-active={props.active ? "true" : "false"}
          class={cx("zs-qs-tile-divider", styles.splitDivider)}
        />
        <Show
          when={isExpand()}
          fallback={
            <QuickSettingsIconButton
              testId={`qs-open-${props.id}`}
              label={`Open ${props.label}`}
              icon="chevronRight"
              size={26}
              tone="transparent"
              disabled={splitDisabled()}
              color={props.active ? onPrimaryContainer : muted}
              onClick={() => props.open?.()}
            />
          }
        >
          <Button
            testId={`qs-open-${props.id}`}
            ariaLabel={props.expanded ? `Collapse ${props.label}` : `Expand ${props.label}`}
            expanded={props.expanded ?? false}
            disabled={splitDisabled()}
            data-disabled={splitDisabled() ? "true" : "false"}
            onClick={() => props.open?.()}
            class={cx("zs-qs-tile-expand", styles.expandBtn)}
          >
            <box
              data-press-visual="compact"
              class={styles.pressVisualCompact}
              style={{ transform: chevronRotation() }}
            >
              <ShellIcon
                name="expandMore"
                size={16}
                color={props.active ? onPrimaryContainer : muted}
              />
            </box>
          </Button>
        </Show>
        <box class={styles.splitTrailingPad} />
      </Show>
    </row>
  );
}

function Sliders(props: { openSound: () => void }): NativeChild {
  const { audio, brightness, invokePublic } = useShellStore();
  const sink = () => {
    const snapshot = audio.data();
    return snapshot?.sinks.find((device) => device.name === snapshot.default_sink);
  };
  const backlight = () => {
    const devices = brightness.data()?.devices;
    return (
      devices?.find((device) => device.controllable && device.max_brightness > 0) ?? devices?.[0]
    );
  };
  return (
    <column layout class={cx("zs-qs-sliders", styles.card)}>
      <PrecisionSliderRow
        label="Volume"
        icon={sink()?.muted ? "volumeMute" : "volumeHigh"}
        iconLabel={sink()?.muted ? "Unmute output" : "Mute output"}
        value={(sink()?.volume ?? 0) * 100}
        disabled={!sink()?.channels}
        onIconClick={() => {
          const device = sink();
          if (device)
            void invokePublic("audio.set-mute", {
              kind: "sink",
              index: device.index,
              muted: !device.muted,
            });
        }}
        onChange={(percent) => {
          const device = sink();
          if (device)
            void invokePublic("audio.set-volume", {
              kind: "sink",
              index: device.index,
              volume: percent / 100,
            });
        }}
        trailingTestId="qs-open-sound"
        trailingLabel="Open sound mixer"
        onTrailingClick={props.openSound}
      />
      <Show when={backlight()} fallback={<box class={styles.hiddenSection} />}>
        {(device) => (
          <PrecisionSliderRow
            label="Brightness"
            icon="brightness"
            value={
              device().max_brightness > 0
                ? (device().brightness * 100) / device().max_brightness
                : 0
            }
            disabled={!device().controllable || device().max_brightness <= 0}
            onChange={(percent) => {
              const { device: id, max_brightness } = device();
              void invokePublic("brightness.set", {
                device: id,
                value: Math.round((percent * max_brightness) / 100),
              });
            }}
          />
        )}
      </Show>
    </column>
  );
}

function BatteryCompactRow(props: { openBattery: () => void }): NativeChild {
  const { power } = useShellStore();
  return (
    <Show when={power.data()?.battery} fallback={<box class={styles.hiddenSection} />}>
      {(battery) => {
        const charging = () =>
          battery().state === "charging" || battery().state === "pending_charge";
        const detail = () => {
          const time = formatDurationSeconds(
            charging() ? battery().time_to_full_seconds : battery().time_to_empty_seconds,
          );
          const estimate = time ? (charging() ? `${time} until full` : `${time} remaining`) : "";
          const rate = battery().energy_rate_watts;
          if (rate == null) return estimate;
          const watts = `${rate.toFixed(1)} W`;
          return estimate ? `${estimate} · ${watts}` : watts;
        };
        return (
          <Button
            testId="qs-battery-row"
            layout="position"
            ariaLabel="Open battery and power sub-panel"
            onClick={props.openBattery}
            class={cx("zs-qs-battery", styles.batteryRow)}
          >
            <box ariaHidden class={styles.batteryIconWell}>
              <ShellIcon
                name={charging() ? "batteryCharging" : "battery"}
                size={18}
                color={primary}
              />
            </box>
            <column class={cx(styles.grow, styles.batteryTextCol)}>
              <row class={styles.batteryHeadlineRow}>
                <text data-tabular="true" class={styles.batteryPercent}>
                  {battery().percentage == null ? "—" : `${Math.round(battery().percentage ?? 0)}%`}
                </text>
                <text class={styles.batteryState} data-charging={charging() ? "true" : "false"}>
                  {batteryLabels[battery().state]}
                </text>
              </row>
              <Show when={detail()}>
                {(text) => (
                  <text testId="qs-battery-detail" class={cx(styles.clipped, styles.batteryDetail)}>
                    {text()}
                  </text>
                )}
              </Show>
            </column>
            <box ariaHidden class={styles.batteryChevronWell}>
              <ShellIcon name="chevronRight" size={16} color={muted} />
            </box>
          </Button>
        );
      }}
    </Show>
  );
}

function PowerActionButton(props: {
  label: string;
  icon: ShellIconName;
  action: PowerConfirmAction;
  danger?: boolean;
  onSelect: (action: PowerConfirmAction) => void;
}): NativeChild {
  const color = () => (props.danger ? "var(--color-on-error-container)" : onSurface);
  const mutedColor = () => (props.danger ? "var(--color-on-error-container)" : muted);
  const isSafe = () => props.action === "lock" || props.action === "suspend";
  const tone = () => (props.danger ? "danger" : isSafe() ? "safe" : "session");
  return (
    <Button
      ariaLabel={props.label}
      data-tone={tone()}
      onClick={() => props.onSelect(props.action)}
      class={styles.powerActionBtn}
    >
      <column data-press-visual="compact" class={styles.powerActionVisual}>
        <ShellIcon name={props.icon} size={16} color={isSafe() ? color() : mutedColor()} />
        <text class={styles.powerActionLabel}>{props.label}</text>
      </column>
    </Button>
  );
}

function PowerMenuRow(props: { onSelect: (action: PowerConfirmAction) => void }): NativeChild {
  return (
    <row testId="qs-power-menu" class={styles.powerMenuRow}>
      <For each={safePowerActions} keyed={(entry) => entry.action}>
        {(entry) => (
          <PowerActionButton
            label={entry().label}
            icon={entry().icon}
            action={entry().action}
            onSelect={props.onSelect}
          />
        )}
      </For>
      <box ariaHidden class={styles.powerMenuDivider} />
      <For each={sessionPowerActions} keyed={(entry) => entry.action}>
        {(entry) => (
          <PowerActionButton
            label={entry().label}
            icon={entry().icon}
            action={entry().action}
            danger={entry().danger}
            onSelect={props.onSelect}
          />
        )}
      </For>
    </row>
  );
}

function profileOptionIcon(profile: string, fallback: ShellIconName): ShellIconName {
  switch (profile) {
    case "performance":
      return "bolt";
    case "balanced":
      return "gauge";
    case "power-saver":
      return "battery";
    default:
      return fallback;
  }
}

function PowerProfileDrawer(props: {
  readonly profiles: readonly string[];
  readonly activeProfile: string | null;
  readonly onSelect: (profile: string) => void;
}): NativeChild {
  const stacked = () => props.profiles.length > 3;
  return (
    <box
      testId="qs-profile-menu"
      data-layout={stacked() ? "column" : "row"}
      class={styles.profileMenu}
    >
      <For each={props.profiles} keyed={(name) => name}>
        {(name) => {
          const active = () => name() === props.activeProfile;
          const meta = () =>
            POWER_PROFILE_META[name()] ?? {
              label: name(),
              detail: "System power profile",
              shortDetail: "System power profile",
              icon: "battery" as const,
            };
          return (
            <Button
              testId={`qs-profile-option-${name()}`}
              layout
              ariaLabel={meta().label}
              selected={active()}
              data-active={active() ? "true" : "false"}
              data-layout={stacked() ? "column" : "row"}
              onClick={() => props.onSelect(name())}
              class={styles.profileOptionBtn}
            >
              <row
                data-press-visual="compact"
                data-layout={stacked() ? "column" : "row"}
                class={styles.profileOptionRow}
              >
                <ShellIcon
                  name={active() ? "check" : profileOptionIcon(name(), meta().icon)}
                  size={14}
                  color={active() ? onPrimaryContainer : muted}
                />
                <text
                  class={cx(styles.clipped, styles.profileOptionTitle)}
                  data-active={active() ? "true" : "false"}
                >
                  {meta().label}
                </text>
              </row>
            </Button>
          );
        }}
      </For>
    </box>
  );
}

function MainPage(props: {
  navigate: (page: QuickSettingsPageId) => void;
  powerMenuOpen: boolean;
  togglePowerMenu: () => void;
  closePowerMenu: () => void;
  profileMenuOpen: boolean;
  toggleProfileMenu: () => void;
}): NativeChild {
  const {
    user,
    settings,
    resolvedAppearance,
    notifications,
    toggleDoNotDisturb,
    mediaClient,
    network,
    bluetooth,
    idle,
    power,
    telemetry,
    wallpaper,
    clipboard,
    invokePublic,
    togglePanel,
    closePanels,
    requestPowerDialog,
    openSettingsWindow,
  } = useShellStore();
  const avatar = useDaemonMedia(mediaClient, () => user.data()?.avatar, {
    fetchCommand: "user.fetch-blob",
  });
  const name = () => user.data()?.display_name ?? user.data()?.username ?? "User";
  const sessionSub = () => {
    const up = formatUptimeCompact(telemetry.data()?.cpu?.uptime_seconds);
    return up ? `Up ${up} · z-shell` : "z-shell";
  };
  const wifi = () => network.data()?.wifi;
  const ethernetConnected = () =>
    network.data()?.ethernet.some((device) => device.carrier) ?? false;
  const activeWifi = () =>
    wifi()?.devices.find(
      (device) => device.active_ap_id !== null || device.active_connection !== null,
    );
  const wifiConnected = () => Boolean(wifi()?.enabled && activeWifi());
  const wifiName = () => {
    const device = activeWifi();
    return (
      device?.access_points.find((ap) => ap.id === device.active_ap_id)?.ssid ||
      device?.active_connection?.name
    );
  };
  const adapter = () => bluetooth.data()?.adapters[0];
  const connectedBluetooth = () =>
    bluetooth
      .data()
      ?.devices.find((device) => device.connected && device.adapter === adapter()?.path);
  const caffeine = () => idle.data()?.caffeine ?? false;
  const keepAwakeTimed = () => Boolean(caffeine() && idle.data()?.caffeine_expires_at_ms != null);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const keepAwakeDelay = createDelay();
  createEffect(keepAwakeTimed, (active) => {
    if (!active) return;
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      keepAwakeDelay.schedule(1_000 - (now % 1_000), tick);
    };
    tick();
    return () => keepAwakeDelay.cancel();
  });
  const keepAwakeDetail = () => {
    const snap = idle.data();
    if (!caffeine()) return "Off";
    if (!supportsTimedKeepAwake(snap)) return "On";
    return formatKeepAwakeRemaining(snap?.caffeine_expires_at_ms, nowMs());
  };
  const profiles = () => power.data()?.profiles;
  const hasProfiles = () => Boolean(profiles()?.available && profiles()?.profiles.length);
  const profileDetail = () => {
    const current = profiles();
    const active = current?.active_profile;
    if (active) return POWER_PROFILE_META[active]?.label ?? active;
    return current?.available ? "None" : "Unavailable";
  };
  const cycleProfile = () => {
    const current = profiles();
    if (!current?.available || !current.profiles.length) return;
    const index =
      current.active_profile === null ? -1 : current.profiles.indexOf(current.active_profile);
    void invokePublic("power.set-profile", {
      profile: current.profiles[(index + 1) % current.profiles.length],
    });
  };

  const circleAvatar = () => resolvedAppearance().shapes.avatar === "circle";
  const bento = () => settings.data()?.quick_settings?.layout === "bento";
  const controls: Record<QuickSettingsTileId, QuickTileProps> = {
    wifi: {
      id: "wifi",
      label: "Wi-Fi",
      toggle: true,
      get detail() {
        return wifi()?.enabled
          ? (wifiName() ?? (ethernetConnected() ? "Ethernet · Standby" : "Disconnected"))
          : "Off";
      },
      get icon(): ShellIconName {
        return wifi()?.enabled ? "wifi" : "wifiOff";
      },
      get active() {
        return wifiConnected();
      },
      get checked() {
        return Boolean(wifi()?.enabled);
      },
      get disabled() {
        return !network.data()?.available || !wifi()?.hardware_enabled;
      },
      onClick: () => void invokePublic("network.wifi.set-enabled", { enabled: !wifi()?.enabled }),
      open: () => props.navigate("wifi"),
    },
    bluetooth: {
      id: "bluetooth",
      label: "Bluetooth",
      toggle: true,
      get detail() {
        return adapter()?.powered
          ? connectedBluetooth()?.name || connectedBluetooth()?.address || "On"
          : "Off";
      },
      get icon(): ShellIconName {
        return adapter()?.powered ? "bluetooth" : "bluetoothOff";
      },
      get active() {
        return adapter()?.powered ?? false;
      },
      get disabled() {
        return !adapter();
      },
      onClick: () => {
        const device = adapter();
        if (device)
          void invokePublic("bluetooth.set-power", {
            adapter: device.path,
            powered: !device.powered,
          });
      },
      open: () => props.navigate("bluetooth"),
    },
    "keep-awake": {
      id: "caffeine",
      label: "Keep awake",
      icon: "coffee",
      toggle: true,
      get detail() {
        return keepAwakeDetail();
      },
      get active() {
        return caffeine();
      },
      get checked() {
        return caffeine();
      },
      onClick: () => void invokePublic("idle.caffeine", { enabled: !caffeine() }),
    },
    "power-profile": {
      id: "profile",
      label: "Power Profile",
      icon: "gauge",
      get detail() {
        return profileDetail();
      },
      get active() {
        return profiles()?.active_profile === "performance";
      },
      get disabled() {
        return !hasProfiles();
      },
      onClick: cycleProfile,
      open: () => props.toggleProfileMenu(),
      openMode: "expand",
      get expanded() {
        return props.profileMenuOpen;
      },
      get openDisabled() {
        return !hasProfiles();
      },
    },
    wallpaper: {
      id: "wallpaper",
      label: "Wallpaper",
      icon: "wallpaper",
      get detail() {
        const count = wallpaper.data()?.catalog_count ?? 0;
        return `${count} ${count === 1 ? "wallpaper" : "wallpapers"}`;
      },
      onClick: () => openSettingsWindow("appearance", "wallpaper-library"),
    },
    clipboard: {
      id: "clipboard",
      label: "Clipboard",
      get detail() {
        const snapshot = clipboard.data();
        const count = snapshot?.entry_count ?? 0;
        const entries = `${count} ${count === 1 ? "entry" : "entries"}`;
        if (!snapshot?.incognito) return entries;
        return snapshot.locked === "locked" ? "Paused" : `Paused · ${entries}`;
      },
      get icon(): ShellIconName {
        return clipboard.data()?.incognito === true ? "visibilityOff" : "copy";
      },
      onClick: () => togglePanel("clipboard"),
    },
    dnd: {
      id: "dnd",
      label: "Do not disturb",
      icon: "bellOff",
      toggle: true,
      get active() {
        return notifications.data()?.dnd ?? false;
      },
      get detail() {
        return this.active ? "On" : "Off";
      },
      get disabled() {
        return !notifications.data()?.available;
      },
      onClick: toggleDoNotDisturb,
    },
    // Reserved in the wire format; there is no night light provider yet.
    "night-light": {
      id: "night-light",
      label: "Night light",
      icon: "brightness",
      detail: "Unavailable",
      disabled: true,
      onClick: () => undefined,
    },
  };

  const handlePowerSelect = (selected: PowerConfirmAction) => {
    props.closePowerMenu();
    if (selected === "lock") {
      void invokePublic("lock.request", {});
      closePanels();
    } else {
      requestPowerDialog(selected);
    }
  };

  return (
    <column testId="qs-main" ariaLabel="Quick settings" class={styles.mainPage}>
      <row class={cx("zs-qs-header", styles.row, styles.mainHeader)}>
        <box
          ariaHidden
          class={cx("zs-qs-avatar", styles.avatarWrap, circleAvatar() && styles.circleAvatar)}
        >
          <Show when={!circleAvatar()}>
            <vector
              ariaHidden
              d={SHELL_ROSETTE_PATH}
              viewBox="0 0 64 64"
              class={styles.avatarRosette}
            />
          </Show>
          <Show
            when={avatar.src()}
            fallback={
              <box testId="qs-avatar-fallback" ariaHidden class={styles.avatarFallback}>
                <ShellIcon name="person" size={18} color={onPrimaryContainer} />
              </box>
            }
          >
            {(src) => (
              <Image
                ariaHidden
                src={src()}
                class={styles.avatarImg}
                style={
                  circleAvatar() ? { borderRadius: "50%" } : { clipPath: SHELL_ROSETTE_CLIP_40 }
                }
              />
            )}
          </Show>
        </box>
        <column class={cx(styles.grow, styles.userCol)}>
          <text class={cx(styles.clipped, styles.userName)}>{name()}</text>
          <text class={cx(styles.clipped, styles.userSub)}>{sessionSub()}</text>
        </column>
        <row class={styles.headerBtnGroup}>
          <Button
            testId="qs-open-settings"
            ariaLabel="Open settings"
            onClick={() => openSettingsWindow()}
            class={styles.headerBtn}
          >
            <box data-press-visual="compact" class={styles.pressVisualCompact}>
              <ShellIcon name="settings" size={18} color={onSurface} />
            </box>
          </Button>
          <Button
            testId="qs-power-toggle"
            ariaLabel="Power menu"
            expanded={props.powerMenuOpen}
            data-active={props.powerMenuOpen ? "true" : "false"}
            onClick={props.togglePowerMenu}
            class={cx("zs-qs-power", styles.headerBtn, styles.powerToggleBtn)}
          >
            <box data-press-visual="compact" class={styles.pressVisualCompact}>
              <ShellIcon
                name="power"
                size={18}
                color={props.powerMenuOpen ? onPrimaryContainer : onSurface}
              />
            </box>
          </Button>
        </row>
      </row>
      <M3Motion role="fastSpatial">
        <M3Collapsible open={props.powerMenuOpen} gap={10}>
          <PowerMenuRow onSelect={handlePowerSelect} />
        </M3Collapsible>
        <column layout="position" class={styles.tilesGrid}>
          <Show
            when={bento()}
            fallback={
              <>
                <row class={styles.tilesRow}>
                  <QuickTile {...controls.wifi} />
                  <QuickTile {...controls.bluetooth} />
                </row>
                <row class={styles.tilesRow}>
                  <QuickTile {...controls["keep-awake"]} />
                  <QuickTile {...controls["power-profile"]} />
                </row>
              </>
            }
          >
            <BentoControls controls={controls} />
          </Show>
          <M3Collapsible open={props.profileMenuOpen && hasProfiles()} gap={8}>
            <PowerProfileDrawer
              profiles={profiles()?.profiles ?? []}
              activeProfile={profiles()?.active_profile ?? null}
              onSelect={(profile) => {
                void invokePublic("power.set-profile", { profile });
              }}
            />
          </M3Collapsible>
          <Show when={!bento()}>
            <row layout="position" class={styles.tilesRow}>
              <QuickTile {...controls.wallpaper} />
              <QuickTile {...controls.clipboard} />
            </row>
          </Show>
        </column>
        <Sliders openSound={() => props.navigate("sound")} />
        <BatteryCompactRow openBattery={() => props.navigate("battery")} />
      </M3Motion>
    </column>
  );
}

export function QuickSettingsPanel(): NativeChild {
  const { power, quickSettingsPage, setQuickSettingsPage } = useShellStore();
  const navigation = createMemo<{ page: QuickSettingsPageId; mode: TransitionMode }>((previous) => {
    const page = quickSettingsPage();
    return {
      page,
      mode: page === "main" || previous?.page === "main" ? "slide" : "fade-through",
    };
  });
  const [powerMenuOpen, setPowerMenuOpen] = createSignal(false);
  const [profileMenuOpen, setProfileMenuOpen] = createSignal(false);

  createEffect(
    () => Boolean(power.data()?.profiles.available && power.data()?.profiles.profiles.length),
    (available) => {
      if (!available && profileMenuOpen()) setProfileMenuOpen(false);
    },
  );

  const togglePowerMenu = () => {
    setPowerMenuOpen((open) => {
      const next = !open;
      if (next) setProfileMenuOpen(false);
      return next;
    });
  };

  const toggleProfileMenu = () => {
    setProfileMenuOpen((open) => {
      const next = !open;
      if (next) setPowerMenuOpen(false);
      return next;
    });
  };

  return (
    <Transition
      value={navigation().page}
      mode={navigation().mode}
      direction={navigation().page === "main" ? "right" : "left"}
      distance={24}
      duration={M3_DURATIONS.short4}
      layout="size"
      class={cx("zs-quick-settings", styles.pageSlot)}
    >
      {(page) => {
        if (page !== "main") {
          const Subpage = quickSettingsSubpages[page];
          return <Subpage onBack={() => setQuickSettingsPage("main")} />;
        }
        return (
          <MainPage
            navigate={setQuickSettingsPage}
            powerMenuOpen={powerMenuOpen()}
            togglePowerMenu={togglePowerMenu}
            closePowerMenu={() => setPowerMenuOpen(false)}
            profileMenuOpen={profileMenuOpen()}
            toggleProfileMenu={toggleProfileMenu}
          />
        );
      }}
    </Transition>
  );
}
