import { For, Show, createMemo, type NativeChild } from "@hewel/zgui";
import { M3Button, M3IconButton, M3SegmentedControl } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  BAR_PLUGIN_ZONES,
  barPluginZoneOptions,
  type BarPluginZoneOption,
  type PluginBarWidgetRow,
} from "../../topics.ts";
import { barEditor } from "../bar-customize/editor.ts";
import { pluginWidgetEdit } from "../bar-customize/model.ts";
import styles from "./PluginWidgetsView.module.css";
import { SettingsCloseButton } from "./SettingsCloseButton.tsx";

function PluginWidgetRow(props: {
  readonly widget: PluginBarWidgetRow;
  readonly options: readonly BarPluginZoneOption[];
  readonly disabled: boolean;
}): NativeChild {
  const editor = barEditor(useShellStore());
  const title = () => props.widget.title ?? props.widget.entry;
  const scope = createMemo(() => {
    const { output, instance, explicitInstance } = props.widget;
    return [output, explicitInstance || instance !== "default" ? instance : undefined]
      .filter(Boolean)
      .join(" · ");
  });
  const label = () => (scope() ? `${title()} (${scope()})` : title());
  const peers = createMemo(() =>
    editor.state().draft.plugins[props.widget.zone].filter((row) => row.mounted),
  );
  const index = () => peers().findIndex(({ key }) => key === props.widget.key);
  function edit(change: Parameters<typeof pluginWidgetEdit>[2]) {
    const action = pluginWidgetEdit(editor.state().draft, props.widget, change);
    if (action) editor.apply(action);
  }
  return (
    <column
      testId={`bar-plugins-row-${props.widget.key}`}
      layout="position"
      class={styles.widgetRow}
    >
      <row class={styles.rowTop}>
        <box ariaHidden class={styles.widgetIcon}>
          <ShellIcon name="extension" size={16} />
        </box>
        <column class={styles.identity}>
          <text class={styles.widgetTitle}>{title()}</text>
          <text class={styles.entryId}>
            {props.widget.entry}
            {scope() ? ` · ${scope()}` : ""}
          </text>
        </column>
        <row class={styles.actions}>
          <box class={styles.badge} data-mounted={props.widget.mounted ? "true" : null}>
            <text>{props.widget.mounted ? "Mounted" : "Not mounted"}</text>
          </box>
          <Show when={props.widget.mounted && props.widget.zone !== "hidden"}>
            <M3IconButton
              size="sm"
              variant="standard"
              testId={`bar-plugins-up-${props.widget.key}`}
              ariaLabel={`Move ${label()} up`}
              disabled={props.disabled || index() <= 0}
              onClick={() => edit({ by: -1 })}
            >
              <ShellIcon name="expandLess" size={16} />
            </M3IconButton>
            <M3IconButton
              size="sm"
              variant="standard"
              testId={`bar-plugins-down-${props.widget.key}`}
              ariaLabel={`Move ${label()} down`}
              disabled={props.disabled || index() === peers().length - 1}
              onClick={() => edit({ by: 1 })}
            >
              <ShellIcon name="expandMore" size={16} />
            </M3IconButton>
          </Show>
          <Show
            when={props.widget.saved && (!props.widget.mounted || props.widget.zone === "hidden")}
          >
            <M3IconButton
              size="sm"
              variant="standard"
              testId={`bar-plugins-reset-${props.widget.key}`}
              ariaLabel={`Remove saved rule for ${label()}`}
              disabled={props.disabled}
              onClick={() =>
                editor.apply({ kind: "remove_plugin_rule", pluginKey: props.widget.key })
              }
            >
              <ShellIcon name="trash" size={16} color="var(--color-error)" />
            </M3IconButton>
          </Show>
        </row>
      </row>
      <M3SegmentedControl
        compact
        class={styles.zones}
        ariaLabel={`Placement for ${label()}`}
        options={props.options.map((option) => ({
          ...option,
          label:
            option.id === "hidden"
              ? "Hidden"
              : option.id === props.widget.zone && index() >= 0
                ? `${option.label} · #${index() + 1}`
                : option.label,
          testId: `bar-plugins-set-${props.widget.key}-${option.id}`,
          disabled: props.disabled,
        }))}
        value={props.widget.zone}
        onChange={(zone) => edit({ zone })}
      />
    </column>
  );
}

export function PluginWidgetsView(props: {
  readonly onBack: () => void;
  readonly onOpenBarLayout: () => void;
  readonly onClose?: () => void;
}): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
  const rows = createMemo(() =>
    BAR_PLUGIN_ZONES.flatMap((zone) => editor.state().draft.plugins[zone]),
  );
  const saved = createMemo(() => rows().filter((widget) => widget.saved));
  const options = createMemo(() => barPluginZoneOptions(editor.state().settings.position));
  const disabled = () => store.settings.data() === undefined || editor.error() !== null;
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
        <column class={styles.identity}>
          <row class={styles.headingRow}>
            <text role="heading" class={styles.heading}>
              Plugin widgets
            </text>
            <text class={styles.entryId}>[bar.plugins]</text>
          </row>
          <text class={styles.hint}>
            Choose placement and order for mounted and saved bar widgets.
          </text>
        </column>
        <SettingsCloseButton onClose={() => (props.onClose ?? store.closeSettingsWindow)()} />
      </row>

      <row class={styles.banner}>
        <ShellIcon name="gridView" size={16} color="var(--color-on-primary-container)" />
        <text class={styles.bannerCopy}>
          Arrange built-in modules, spacers, and plugin widgets together.
        </text>
        <M3Button
          size="sm"
          variant="filled"
          testId="settings-bar-plugins-customize"
          onClick={props.onOpenBarLayout}
        >
          <text>Bar layout</text>
        </M3Button>
      </row>

      <Show when={editor.error()}>
        {(message) => (
          <row class={styles.error}>
            <text role="alert" class={styles.identity}>
              {message()}
            </text>
            <Show when={editor.canRetry()}>
              <M3Button size="sm" variant="neutral-tonal" onClick={editor.retry}>
                <text>Retry</text>
              </M3Button>
            </Show>
            <M3Button size="sm" variant="text" onClick={editor.discard}>
              <text>{editor.canRetry() ? "Discard unsaved changes" : "Dismiss"}</text>
            </M3Button>
          </row>
        )}
      </Show>

      <scroll layout class={styles.scrollArea}>
        <Show
          when={store.settings.data() !== undefined}
          fallback={<text class={styles.hint}>Loading…</text>}
        >
          <column layout="size" class={styles.rulesCard}>
            <For
              each={rows()}
              keyed={(widget) => widget.key}
              fallback={<text class={styles.empty}>No plugin widgets or saved rules.</text>}
            >
              {(widget) => (
                <PluginWidgetRow widget={widget()} options={options()} disabled={disabled()} />
              )}
            </For>
          </column>
        </Show>
      </scroll>

      <row class={styles.footer}>
        <column class={styles.identity}>
          <text class={styles.hint}>
            {editor.saving() ? "Saving…" : "Changes apply live and save to settings.toml."}
          </text>
          <text class={styles.hint}>Removing a rule also removes its instance settings.</text>
        </column>
        <M3Button
          size="sm"
          variant="neutral-tonal"
          testId="bar-plugins-reset-all"
          ariaLabel="Clear saved rules"
          disabled={disabled() || saved().length === 0}
          onClick={() =>
            editor.apply(
              ...saved().map(({ key }) => ({
                kind: "remove_plugin_rule" as const,
                pluginKey: key,
              })),
            )
          }
        >
          <text>Clear saved rules</text>
        </M3Button>
      </row>
    </column>
  );
}
