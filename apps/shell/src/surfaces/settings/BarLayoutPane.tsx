import {
  Button,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  cx,
  type NativeChild,
} from "@hewel/zgui";
import { M3InteractiveCard, M3SegmentedControl, M3Slider } from "@z-shell/sdk/primitives";
import { BAR_ZONES, type BarLayoutItem } from "../../bar-items.ts";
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
  type BarSettings,
  type BarStyle,
} from "../../topics.ts";
import { barEditor } from "../bar-customize/editor.ts";
import { itemIcon, zoneLabel } from "../bar-customize/model.ts";
import styles from "./BarLayoutPane.module.css";
import { SettingsSwitch, muted, primary } from "./shared.tsx";

const BAR_STYLES: readonly {
  readonly id: BarStyle;
  readonly label: string;
  readonly testId: string;
}[] = [
  { id: "docked", label: "Docked", testId: "settings-bar-style-docked" },
  { id: "floating", label: "Floating", testId: "settings-bar-style-floating" },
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

const WORKSPACE_STYLES = [
  { id: "list", label: "List", testId: "settings-workspaces-list" },
  { id: "rail", label: "Rail", testId: "settings-workspaces-rail" },
  { id: "stack", label: "Stack", testId: "settings-workspaces-stack" },
] as const;

const WORKSPACE_DIRECTIONS = [
  { id: "vertical", label: "Vertical", testId: "settings-workspaces-vertical" },
  { id: "horizontal", label: "Horizontal", testId: "settings-workspaces-horizontal" },
] as const;

const GAP_PRESETS = [0, 8, 12, 14, 16, 24] as const;

function MiniPreviewChip(props: {
  readonly item: BarLayoutItem;
  readonly vertical: boolean;
}): NativeChild {
  const item = () => props.item;
  const blankWidth = () => {
    const current = item();
    return current.kind === "blank_spacer" ? current.width : 0;
  };
  const isSpacer = () => item().kind === "blank_spacer" || item().kind === "flex_spacer";
  return (
    <Show
      when={item().kind !== "separator"}
      fallback={<box ariaHidden class={styles.miniSeparator} />}
    >
      <box ariaHidden data-spacer={isSpacer() ? "true" : null} class={styles.miniChip}>
        <Show
          when={blankWidth() > 0}
          fallback={
            <ShellIcon
              name={itemIcon(item(), props.vertical)}
              size={10}
              color={isSpacer() ? muted : "var(--color-on-surface)"}
            />
          }
        >
          <text data-tabular="true" class={styles.miniChipText}>
            {blankWidth()}
          </text>
        </Show>
      </box>
    </Show>
  );
}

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
  readonly onOpenBarLayout: () => void;
  readonly onOpenTrayRules: () => void;
  readonly onOpenPluginWidgets: () => void;
}): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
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
  const vertical = () => position() !== "top";
  const gaps = () => bar()?.gaps ?? 14;
  const draft = () => editor.state().draft;
  const layoutItemCount = createMemo(
    () => draft().zones.left.length + draft().zones.center.length + draft().zones.right.length,
  );
  const isCustomLayout = () => editor.state().settings.layout !== undefined;
  const patchBar = (patch: Record<string, unknown>) => {
    void invokeHost("settings.patch", { bar: patch });
  };
  function workspaceChoice<K extends "workspace_style" | "workspace_direction">(
    key: K,
    fallback: NonNullable<BarSettings[K]>,
  ) {
    // Radio focus and click can both select the same option before the topic updates.
    let pending: { value: BarSettings[K] } | undefined;
    const value = () => bar()?.[key] ?? fallback;
    async function select(next: NonNullable<BarSettings[K]>) {
      if (next === (pending?.value ?? value())) return;
      const request = { value: next };
      pending = request;
      await invokeHost("settings.patch", { bar: { [key]: next === fallback ? null : next } });
      if (pending === request) pending = undefined;
    }
    return { value, select };
  }
  const workspaceStyle = workspaceChoice("workspace_style", "list");
  const workspaceDirection = workspaceChoice("workspace_direction", "vertical");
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
    formatBarClock(Date.now(), {
      clock24h: bar()?.clock_24h !== false,
      clockSeconds: bar()?.clock_seconds === true,
    }).horizontal;
  const imeEnabled = () => imeSettings()?.mode !== "disabled";

  return (
    <column testId="settings-bar-pane" class={cx(styles.pane)}>
      <M3InteractiveCard
        testId="settings-bar-layout-card"
        actionTestId="settings-customize-bar"
        ariaLabel="Edit bar layout"
        onClick={props.onOpenBarLayout}
        class={styles.layoutCard}
      >
        <row class={styles.layoutCardHeader}>
          <ShellIcon name="gridView" size={16} color={primary} />
          <text class={styles.rulesTitle}>Bar layout</text>
          <text data-tabular="true" class={styles.layoutCardMeta}>
            {layoutItemCount()} {layoutItemCount() === 1 ? "item" : "items"} ·{" "}
            {isCustomLayout() ? "Custom" : "Default"}
          </text>
          <ShellIcon name="chevronRight" size={14} color={muted} />
        </row>
        <row ariaHidden class={styles.miniPreviewBar}>
          <For each={BAR_ZONES} keyed={(zone) => zone}>
            {(zone) => {
              const items = () => draft().zones[zone()];
              const align = () =>
                zone() === "right" ? "end" : zone() === "center" ? "center" : "start";
              return (
                <row data-align={align()} class={styles.miniZone}>
                  <For
                    each={items()}
                    keyed={(occurrence) => occurrence.key}
                    fallback={<text class={styles.miniEmpty}>{zoneLabel(zone(), vertical())}</text>}
                  >
                    {(occurrence) => (
                      <MiniPreviewChip item={occurrence().item} vertical={vertical()} />
                    )}
                  </For>
                </row>
              );
            }}
          </For>
        </row>
      </M3InteractiveCard>

      <column class={cx(styles.topCard)}>
        <row class={styles.preferencesRow}>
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

          <Show when={!vertical()}>
            <column class={styles.fieldCol}>
              <text class={styles.fieldLabel}>Workspace style</text>
              <M3SegmentedControl
                ariaLabel="Workspace style"
                options={WORKSPACE_STYLES}
                value={workspaceStyle.value()}
                onChange={(next) => void workspaceStyle.select(next)}
              />
            </column>
            <column class={cx(styles.fieldCol, styles.directionField)}>
              <text class={styles.fieldLabel}>Rail &amp; stack direction</text>
              <M3SegmentedControl
                ariaLabel="Rail & stack direction"
                options={WORKSPACE_DIRECTIONS}
                value={workspaceDirection.value()}
                onChange={(next) => void workspaceDirection.select(next)}
              />
            </column>
          </Show>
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
            detail="Calendar always shows seconds"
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
            detail="Number instead of name"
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
