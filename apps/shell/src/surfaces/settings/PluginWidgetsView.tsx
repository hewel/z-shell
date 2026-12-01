import { For, Show, createMemo, createSignal, type NativeChild } from "@hewel/zgui";
import { M3Button, M3IconButton, M3SegmentedControl } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  BAR_PLUGIN_ZONES,
  barPluginZoneOptions,
  buildPluginBarWidgetRows,
  patchPluginBarWidgetLayout,
  type BarPluginsSettings,
  type BarPluginZoneOption,
  type PluginBarWidgetChange,
  type PluginBarWidgetRow,
} from "../../topics.ts";
import styles from "./PluginWidgetsView.module.css";

function PluginWidgetRow(props: {
  readonly widget: PluginBarWidgetRow;
  readonly options: readonly BarPluginZoneOption[];
  readonly mountedIndex: number;
  readonly mountedCount: number;
  readonly disabled: boolean;
  readonly onEdit: (change: PluginBarWidgetChange) => void;
}): NativeChild {
  const scope = createMemo(() => {
    const { output, instance, explicitInstance } = props.widget;
    return [output, explicitInstance || instance !== "default" ? instance : undefined]
      .filter(Boolean)
      .join(" · ");
  });
  const title = () => props.widget.title ?? props.widget.entry;
  const label = () => (scope() ? `${title()} (${scope()})` : title());
  const canReorder = () =>
    props.widget.zone !== "hidden" && props.mountedIndex >= 0 && props.mountedCount > 1;
  const zoneLabel = () =>
    props.widget.zone === "hidden"
      ? "Hidden"
      : props.options.find((option) => option.id === props.widget.zone)?.label;
  return (
    <row testId={`bar-plugins-row-${props.widget.key}`} class={styles.widgetRow}>
      <column class={styles.identity}>
        <text class={styles.widgetTitle}>{title()}</text>
        <Show when={props.widget.title}>
          <text class={styles.entryId}>{props.widget.entry}</text>
        </Show>
        <row class={styles.badges}>
          <box class={styles.badge}>
            <text class={styles.hint}>{zoneLabel()}</text>
          </box>
          <Show when={scope()}>
            {(value) => (
              <box class={styles.badge}>
                <text class={styles.hint}>{value()}</text>
              </box>
            )}
          </Show>
        </row>
      </column>
      <row class={styles.actions}>
        <Show
          when={props.widget.mounted}
          fallback={
            <box class={styles.badge}>
              <text class={styles.hint}>Not mounted</text>
            </box>
          }
        >
          <box class={styles.zones}>
            <M3SegmentedControl
              compact
              ariaLabel={`Placement for ${label()}`}
              options={props.options.map((option) => ({
                ...option,
                testId: `bar-plugins-set-${props.widget.key}-${option.id}`,
              }))}
              value={props.widget.zone}
              onChange={(zone) => props.onEdit({ kind: "move", zone })}
            />
          </box>
          <row class={styles.orderActions}>
            <Show when={canReorder()}>
              <M3IconButton
                size="sm"
                variant="standard"
                testId={`bar-plugins-up-${props.widget.key}`}
                ariaLabel={`Move ${label()} up`}
                disabled={props.disabled || props.mountedIndex === 0}
                onClick={() => props.onEdit({ kind: "reorder", by: -1 })}
              >
                <ShellIcon name="expandLess" size={16} />
              </M3IconButton>
              <M3IconButton
                size="sm"
                variant="standard"
                testId={`bar-plugins-down-${props.widget.key}`}
                ariaLabel={`Move ${label()} down`}
                disabled={props.disabled || props.mountedIndex === props.mountedCount - 1}
                onClick={() => props.onEdit({ kind: "reorder", by: 1 })}
              >
                <ShellIcon name="expandMore" size={16} />
              </M3IconButton>
            </Show>
          </row>
        </Show>
        <box class={styles.removeSlot}>
          <Show when={props.widget.saved}>
            <M3Button
              size="sm"
              variant="text"
              testId={`bar-plugins-reset-${props.widget.key}`}
              ariaLabel={`Remove saved rule for ${label()}`}
              disabled={props.disabled}
              onClick={() => props.onEdit({ kind: "reset" })}
            >
              <text>Remove saved rule</text>
            </M3Button>
          </Show>
        </box>
      </row>
    </row>
  );
}

export function PluginWidgetsView(props: { readonly onBack: () => void }): NativeChild {
  const { settings, monitors, pluginBarWidgets, invokeHostResult } = useShellStore();
  const rows = createMemo(() =>
    buildPluginBarWidgetRows(pluginBarWidgets(), settings.data()?.bar.plugins, monitors()),
  );
  const flatRows = createMemo(() => BAR_PLUGIN_ZONES.flatMap((zone) => rows()[zone]));
  const mountedByZone = createMemo(
    () =>
      new Map(
        BAR_PLUGIN_ZONES.map((zone) => [zone, rows()[zone].filter((widget) => widget.mounted)]),
      ),
  );
  const options = createMemo(() => barPluginZoneOptions(settings.data()?.bar.position ?? "top"));
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let writePending = false;
  const disabled = () => saving() || settings.data() === undefined;
  const hasSavedRules = () => flatRows().some((widget) => widget.saved);

  const patchBar = async (plugins: Partial<BarPluginsSettings> | null) => {
    // The radio can select on both focus and click before reactive disabled state takes effect.
    if (writePending || disabled()) return;
    writePending = true;
    setSaving(true);
    setError(null);
    const result = await invokeHostResult("settings.patch", { bar: { plugins } });
    if (!result.ok) setError(result.error);
    writePending = false;
    setSaving(false);
  };

  return (
    <column testId="settings-bar-plugins-view" class={styles.view}>
      <row class={styles.header}>
        <M3IconButton
          size="sm"
          testId="settings-bar-plugins-back"
          ariaLabel="Back to Bar and layout"
          onClick={props.onBack}
        >
          <ShellIcon name="arrowLeft" size={16} />
        </M3IconButton>
        <column>
          <row class={styles.headingRow}>
            <text role="heading" class={styles.heading}>
              Plugin widgets
            </text>
            <text class={styles.entryId}>[bar.plugins]</text>
          </row>
          <text class={styles.hint}>Move, reorder, or hide widgets on the bar.</text>
        </column>
      </row>

      <Show when={error()}>
        {(message) => (
          <text role="alert" class={styles.error}>
            {message()}
          </text>
        )}
      </Show>

      <scroll class={styles.scrollArea}>
        <Show
          when={settings.data() !== undefined}
          fallback={<text class={styles.hint}>Loading…</text>}
        >
          <column class={styles.rulesCard}>
            <For
              each={flatRows()}
              keyed={(widget) => widget.key}
              fallback={<text class={styles.empty}>No plugin widgets or saved rules.</text>}
            >
              {(widget) => {
                const mounted = () => mountedByZone().get(widget().zone)!;
                return (
                  <PluginWidgetRow
                    widget={widget()}
                    options={options()}
                    mountedIndex={mounted().findIndex(
                      (candidate) => candidate.key === widget().key,
                    )}
                    mountedCount={mounted().length}
                    disabled={disabled()}
                    onEdit={(change) => {
                      const patch = patchPluginBarWidgetLayout(rows(), widget(), change);
                      if (patch !== undefined) void patchBar(patch);
                    }}
                  />
                );
              }}
            </For>
          </column>
        </Show>
      </scroll>

      <row class={styles.footer}>
        <column>
          <text class={styles.hint}>Changes apply live and save to settings.toml.</text>
          <text class={styles.hint}>Removing a rule also removes its instance settings.</text>
        </column>
        <M3Button
          size="sm"
          variant="text"
          testId="bar-plugins-reset-all"
          ariaLabel="Clear saved rules"
          disabled={disabled() || !hasSavedRules()}
          onClick={() => void patchBar(null)}
        >
          <text>Clear saved rules</text>
        </M3Button>
      </row>
    </column>
  );
}
