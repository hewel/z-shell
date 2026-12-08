import {
  Button,
  For,
  createEffect,
  createMemo,
  createSignal,
  cx,
  type NativeChild,
} from "@hewel/zgui";
import {
  M3Button,
  M3InteractiveCard,
  M3SegmentedControl,
  M3Slider,
  M3Switch,
} from "@z-shell/sdk/primitives";
import { ShellIcon, type ShellIconName } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  BAR_PLUGIN_ZONES,
  DEFAULT_BAR_TRAY_SETTINGS,
  buildPluginBarWidgetRows,
  formatBarClock,
  isImeTrayItem,
  partitionTrayItems,
  type BarPosition,
  type BarStyle,
} from "../../topics.ts";
import { openEditorFromSettings } from "../bar-customize/editor.ts";
import styles from "./BarLayoutPane.module.css";
import { SettingsSwitch, muted, primary } from "./shared.tsx";

const BAR_STYLES: readonly {
  readonly id: BarStyle;
  readonly label: string;
  readonly testId: string;
}[] = [
  { id: "docked", label: "Docked flush", testId: "settings-bar-style-docked" },
  { id: "floating", label: "Floating islands", testId: "settings-bar-style-floating" },
];

const BAR_POSITIONS: readonly {
  readonly id: BarPosition;
  readonly label: string;
  readonly testId: string;
}[] = [
  { id: "top", label: "Top", testId: "settings-bar-pos-top" },
  { id: "left", label: "Left", testId: "settings-bar-pos-left" },
  { id: "right", label: "Right", testId: "settings-bar-pos-right" },
];

const GAP_PRESETS = [0, 8, 12, 14, 16, 24] as const;

function BarRulesCard(props: {
  readonly id: "tray" | "plugins";
  readonly title: string;
  readonly description: string;
  readonly icon: ShellIconName;
  readonly onClick: () => void;
}): NativeChild {
  return (
    <M3InteractiveCard
      testId={`settings-bar-${props.id}-card`}
      actionTestId={`settings-bar-${props.id}-configure`}
      ariaLabel={`Configure ${props.title.toLowerCase()}`}
      onClick={props.onClick}
      class={styles.rulesCard}
    >
      <row class={styles.rulesCardHeader}>
        <ShellIcon name={props.icon} size={16} color={primary} />
        <text class={styles.rulesTitle}>{props.title}</text>
        <ShellIcon name="chevronRight" size={14} color={muted} />
      </row>
      <text data-tabular="true" class={styles.rulesCounts}>
        {props.description}
      </text>
    </M3InteractiveCard>
  );
}

export function BarLayoutPane(props: {
  readonly onOpenTrayRules: () => void;
  readonly onOpenPluginWidgets: () => void;
}): NativeChild {
  const store = useShellStore();
  const { settings, outputs, monitors, tray, ime, pluginBarWidgets, invokeHost } = store;
  const bar = () => settings.data()?.bar;
  const imeSettings = () => settings.data()?.ime;
  const [lastEnabledImeMode, setLastEnabledImeMode] = createSignal<"indicator_only" | "kimpanel">(
    "indicator_only",
  );
  createEffect(
    () => imeSettings()?.mode,
    (mode) => {
      if (mode === "indicator_only" || mode === "kimpanel") {
        setLastEnabledImeMode(mode);
      }
    },
  );
  const traySettings = () => bar()?.tray ?? DEFAULT_BAR_TRAY_SETTINGS;
  const showImeIndicator = () => Boolean(ime.data()?.available && ime.data()?.mode !== "disabled");
  const trayCounts = createMemo(() => {
    const items = (tray.data()?.items ?? []).filter(
      (item) => !(showImeIndicator() && isImeTrayItem(item)),
    );
    const partitioned = partitionTrayItems(items, traySettings());
    const savedHidden = Object.values(traySettings().rules).filter(
      (rule) => rule === "hide",
    ).length;
    return {
      visible: partitioned.visible.length,
      collapsed: partitioned.collapsed.length,
      hidden: Math.max(partitioned.hidden.length, savedHidden),
    };
  });
  const pluginDescription = createMemo(() => {
    const snapshot = bar();
    if (snapshot === undefined) return "Loading…";
    const rows = buildPluginBarWidgetRows(pluginBarWidgets(), snapshot.plugins, monitors());
    const visible = BAR_PLUGIN_ZONES.reduce(
      (count, zone) =>
        zone === "hidden" ? count : count + rows[zone].filter((row) => row.mounted).length,
      0,
    );
    return `${visible} visible · ${rows.hidden.length} hidden`;
  });
  const style = (): BarStyle => bar()?.style ?? "docked";
  const position = (): BarPosition => bar()?.position ?? "top";
  const gaps = () => bar()?.gaps ?? 14;
  const patchBar = (patch: Record<string, unknown>) => {
    void invokeHost("settings.patch", { bar: patch });
  };
  const patchIme = (patch: Record<string, unknown>) => {
    void invokeHost("settings.patch", { ime: patch });
  };
  const primaryOutput = createMemo(() => outputs.data()?.outputs[0]);
  const monitorLabel = createMemo(() => {
    const out = primaryOutput();
    if (out) {
      const hz = out.refresh_mhz ? ` @ ${Math.round(out.refresh_mhz / 1000)}Hz` : "";
      const dims = out.width && out.height ? `${out.width}×${out.height}` : "active";
      return `${out.name ?? "Output"} · ${dims}${hz}`;
    }
    const m = monitors()[0];
    return m ? `${m.name} · ${m.width}×${m.height}` : "No outputs detected";
  });
  const sampleClock = () =>
    formatBarClock(Date.now(), { clock24h: bar()?.clock_24h !== false, clockSeconds: false })
      .horizontal;
  const imeEnabled = () => imeSettings()?.mode !== "disabled";
  const widgetsEnabled = () => store.desktopWidgetSettings().enabled;

  return (
    <column testId="settings-bar-pane" class={cx(styles.pane)}>
      <row class={styles.topActionRow}>
        <row class={styles.topActionButtons}>
          <M3Button
            size="sm"
            variant="filled"
            testId="settings-customize-bar"
            disabled={!store.activeMonitor() || store.hostStatus() !== "ready"}
            onClick={() => openEditorFromSettings(store, "bar")}
          >
            <ShellIcon name="gridView" size={15} color="currentColor" />
            <text>Customize bar</text>
          </M3Button>
          <M3Button
            size="sm"
            variant="neutral-tonal"
            testId="settings-customize-desktop-widgets"
            disabled={!store.activeMonitor() || store.hostStatus() !== "ready"}
            onClick={() => openEditorFromSettings(store, "widgets")}
          >
            <ShellIcon name="desktop" size={15} />
            <text>Customize desktop widgets</text>
          </M3Button>
        </row>
        <row class={styles.widgetsInlineToggle}>
          <text class={styles.widgetsInlineLabel}>Widgets</text>
          <M3Switch
            ariaLabel="Show desktop widgets"
            testId="settings-bar-desktop-widgets-toggle"
            checked={widgetsEnabled()}
            disabled={store.hostStatus() !== "ready"}
            onToggle={() =>
              void invokeHost("settings.patch", {
                desktop_widgets: { enabled: !widgetsEnabled() },
              })
            }
          />
        </row>
      </row>
      <column class={cx(styles.topCard)}>
        <row class={cx(styles.splitRow)}>
          <column class={cx(styles.fieldCol)}>
            <text class={cx(styles.fieldLabel)}>Bar style</text>
            <M3SegmentedControl
              ariaLabel="Bar style"
              options={BAR_STYLES}
              value={style()}
              onChange={(next) => patchBar({ style: next })}
            />
          </column>

          <column class={cx(styles.fieldCol)}>
            <text class={cx(styles.fieldLabel)}>Screen edge</text>
            <M3SegmentedControl
              ariaLabel="Screen edge"
              options={BAR_POSITIONS}
              value={position()}
              onChange={(next) => patchBar({ position: next })}
            />
          </column>
        </row>

        <box ariaHidden class={cx(styles.divider)} />

        <column class={cx(styles.gapsSection)}>
          <row class={cx(styles.gapsHeaderRow)}>
            <row class={cx(styles.gapsTitleRow)}>
              <text class={cx(styles.sectionTitle)}>Outer &amp; popover gaps</text>
              <text data-tabular="true" class={cx(styles.gapsValue)}>
                {gaps()} px
              </text>
            </row>
            <row class={cx(styles.presetsRow)}>
              <For each={GAP_PRESETS} keyed={(v) => v}>
                {(preset) => {
                  const active = () => gaps() === preset();
                  return (
                    <Button
                      selected={active()}
                      data-active={active() ? "true" : null}
                      onClick={() => patchBar({ gaps: preset() })}
                      class={cx(styles.presetButton)}
                    >
                      <text data-tabular="true" class={cx(styles.tabularText)}>
                        {preset()}
                      </text>
                    </Button>
                  );
                }}
              </For>
            </row>
          </row>
          <row class={cx(styles.sliderRow)}>
            <M3Slider
              label="Outer & popover gaps"
              testId="settings-bar-gaps-slider"
              value={Math.round((gaps() / 64) * 100)}
              onChange={(pct) => patchBar({ gaps: Math.round((pct / 100) * 64) })}
            />
          </row>
        </column>
      </column>

      <column class={cx(styles.modulesCard)}>
        <text class={cx(styles.sectionTitle)}>Modules &amp; clock</text>
        <row class={cx(styles.switchRow)}>
          <SettingsSwitch
            compact
            testId="settings-bar-launcher"
            label="Launcher trigger"
            detail="Material apps grid"
            checked={bar()?.launcher_enabled !== false}
            onToggle={() => patchBar({ launcher_enabled: !(bar()?.launcher_enabled !== false) })}
          />
          <SettingsSwitch
            compact
            testId="settings-bar-dock"
            label="Bottom dock"
            detail="Auto-hide pinned apps"
            checked={bar()?.dock_enabled !== false}
            onToggle={() => patchBar({ dock_enabled: !(bar()?.dock_enabled !== false) })}
          />
        </row>
        <row class={cx(styles.switchRow)}>
          <SettingsSwitch
            compact
            testId="settings-bar-24h"
            label="24-hour clock"
            detail={sampleClock()}
            checked={bar()?.clock_24h !== false}
            onToggle={() => patchBar({ clock_24h: !(bar()?.clock_24h !== false) })}
          />
          <SettingsSwitch
            compact
            testId="settings-bar-seconds"
            label="Show seconds"
            detail="Off in bar · On in Calendar"
            checked={bar()?.clock_seconds === true}
            onToggle={() => patchBar({ clock_seconds: !(bar()?.clock_seconds === true) })}
          />
        </row>
        <row class={cx(styles.switchRow)}>
          <SettingsSwitch
            compact
            testId="settings-ime-indicator"
            label="IME indicator"
            detail="Show layout badge + OSD"
            checked={imeEnabled()}
            onToggle={() =>
              patchIme(
                imeEnabled()
                  ? { mode: "disabled", switch_osd: false }
                  : { mode: lastEnabledImeMode(), switch_osd: true },
              )
            }
          />
          <SettingsSwitch
            compact
            testId="settings-bar-workspace-numbers"
            label="Workspace numbers"
            detail="Numbered active pill"
            checked={bar()?.workspace_numbers !== false}
            onToggle={() => patchBar({ workspace_numbers: !(bar()?.workspace_numbers !== false) })}
          />
        </row>
      </column>

      <row class={styles.splitRow}>
        <BarRulesCard
          id="tray"
          title="System tray"
          icon="menu"
          description={`${trayCounts().visible} pinned · ${trayCounts().collapsed} collapsed · ${trayCounts().hidden} hidden`}
          onClick={props.onOpenTrayRules}
        />
        <BarRulesCard
          id="plugins"
          title="Plugin widgets"
          icon="extension"
          description={pluginDescription()}
          onClick={props.onOpenPluginWidgets}
        />
      </row>

      <row class={cx(styles.monitorCard)}>
        <row class={cx(styles.monitorLead)}>
          <ShellIcon name="overview" size={16} color={primary} />
          <text data-tabular="true" class={cx(styles.monitorLabel)}>
            {monitorLabel()}
          </text>
        </row>
        <box class={cx(styles.displayBadge)}>
          <text>
            {monitors().length <= 1
              ? "Primary · Bar visible"
              : `${monitors().length} displays · Bar visible`}
          </text>
        </box>
      </row>
    </column>
  );
}
