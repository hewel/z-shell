import { For, Show, createMemo, getBackgroundBlurSupported, type NativeChild } from "@hewel/zgui";
import { M3Button, M3SegmentedControl, M3Switch } from "@z-shell/sdk/primitives";
import {
  DESKTOP_WIDGET_IDS,
  applyDesktopWidgetEdit,
  effectiveWidgetLayout,
  findWidgetCell,
  widgetColumnSpan,
  type DesktopWidgetEdit,
  type DesktopWidgetId,
  type DesktopWidgetMaterial,
} from "../../desktop-widget-layout.ts";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import { WIDGETS } from "../desktop-widgets/catalog.ts";
import styles from "./DesktopWidgetsPane.module.css";
import { SettingsSwitch, muted, primary } from "./shared.tsx";

const MATERIALS: readonly {
  readonly id: DesktopWidgetMaterial;
  readonly label: string;
  readonly testId: string;
}[] = [
  { id: "tonal", label: "Tonal", testId: "settings-widgets-material-tonal" },
  { id: "frosted", label: "Frosted", testId: "settings-widgets-material-frosted" },
  { id: "minimal", label: "Minimal", testId: "settings-widgets-material-minimal" },
];

export function DesktopWidgetsPane(): NativeChild {
  const store = useShellStore();
  const widgetSettings = () => store.desktopWidgetSettings();
  const activeMonitor = () => store.activeMonitor();
  const connector = () => activeMonitor()?.name ?? "";
  const items = createMemo(() => {
    const name = connector();
    return name ? effectiveWidgetLayout(widgetSettings(), name) : widgetSettings().items;
  });
  const hasOutputOverride = createMemo(() => {
    const name = connector();
    return Boolean(name && Object.hasOwn(widgetSettings().outputs, name));
  });
  const hostReady = () => store.hostStatus() === "ready";
  const blurAvailable = () => store.backdropBlurEnabled() && getBackgroundBlurSupported();

  const applyEdit = (edit: DesktopWidgetEdit) => {
    const next = applyDesktopWidgetEdit(widgetSettings(), edit);
    if (!next) return;
    void store.invokeHost("settings.patch", next.patch);
  };

  const toggleWidget = (id: DesktopWidgetId) => {
    const name = connector();
    if (!name) return;
    const placed = items().some((item) => item.id === id);
    if (placed) {
      applyEdit({ kind: "remove", connector: name, id });
      return;
    }
    const preferred =
      id === "system-telemetry" || id === "calendar-agenda" || id === "quick-tasks"
        ? "right"
        : "left";
    const cell = findWidgetCell(items(), id, preferred);
    if (cell) {
      applyEdit({ kind: "place", connector: name, placement: { ...cell, id } });
    }
  };

  return (
    <column testId="settings-widgets-pane" class={styles.pane}>
      <column class={styles.card}>
        <SettingsSwitch
          testId="settings-widgets-enabled"
          label="Show desktop widgets"
          detail={
            widgetSettings().enabled
              ? `${items().length} active on ${connector() || "active display"} · Bottom Wayland layer`
              : "Hidden on all displays · Toggle on or customize directly on the desktop"
          }
          checked={widgetSettings().enabled}
          disabled={!hostReady()}
          onToggle={() => applyEdit({ kind: "enabled", enabled: !widgetSettings().enabled })}
        />
        <row class={styles.actionRow}>
          <M3Button
            size="sm"
            variant="filled"
            testId="settings-widgets-customize"
            disabled={!activeMonitor() || !hostReady()}
            onClick={() => {
              const monitor = activeMonitor();
              if (monitor && store.openLayoutEditor({ kind: "widgets", monitorId: monitor.id })) {
                store.closeSettingsWindow();
              }
            }}
          >
            <ShellIcon name="desktop" size={15} color="currentColor" />
            <text>Customize layout on desktop</text>
          </M3Button>
          <Show when={hasOutputOverride()}>
            <M3Button
              size="sm"
              variant="neutral-tonal"
              testId="settings-widgets-reset-output"
              disabled={!hostReady()}
              onClick={() => applyEdit({ kind: "inherit", connector: connector() })}
            >
              <ShellIcon name="restore" size={14} />
              <text>Reset {connector()}</text>
            </M3Button>
          </Show>
        </row>
      </column>

      <column class={styles.card}>
        <row class={styles.sectionHeader}>
          <text class={styles.sectionTitle}>Surface material</text>
          <Show when={widgetSettings().material === "frosted" && !blurAvailable()}>
            <text class={styles.hint}>Backdrop blur is off · showing tonal fallback</text>
          </Show>
        </row>
        <M3SegmentedControl
          ariaLabel="Desktop widget material"
          options={MATERIALS}
          value={widgetSettings().material}
          onChange={(material) => applyEdit({ kind: "material", material })}
        />
      </column>

      <column class={styles.card}>
        <row class={styles.sectionHeader}>
          <text class={styles.sectionTitle}>Widgets {connector() ? `on ${connector()}` : ""}</text>
          <text data-tabular="true" class={styles.countBadge}>
            {items().length} / {DESKTOP_WIDGET_IDS.length}
          </text>
        </row>
        <box class={styles.widgetGrid}>
          <For each={DESKTOP_WIDGET_IDS}>
            {(id) => {
              const placed = () => items().some((item) => item.id === id);
              const meta = WIDGETS[id];
              return (
                <row class={styles.widgetRow} data-active={placed() ? "true" : null}>
                  <ShellIcon name={meta.icon} size={16} color={placed() ? primary : muted} />
                  <column class={styles.widgetInfo}>
                    <text class={styles.widgetLabel}>{meta.label}</text>
                    <text data-tabular="true" class={styles.widgetSpan}>
                      {widgetColumnSpan(id)}×1 card
                    </text>
                  </column>
                  <M3Switch
                    ariaLabel={`Show ${meta.label} widget`}
                    testId={`settings-widget-toggle-${id}`}
                    checked={placed()}
                    disabled={!hostReady() || !connector()}
                    onToggle={() => toggleWidget(id)}
                  />
                </row>
              );
            }}
          </For>
        </box>
      </column>
    </column>
  );
}
