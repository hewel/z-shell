import { For, Show } from "@hewel/zgui";
import { M3Button } from "@z-shell/sdk/primitives";
import {
  DESKTOP_WIDGET_IDS,
  widgetColumnSpan,
  type DesktopWidgetId,
  type WidgetPlacement,
} from "../../desktop-widget-layout.ts";
import { ShellIcon } from "../../icons.tsx";
import { WIDGETS } from "./catalog.ts";
import styles from "./Editor.module.css";

export function AddWidgetPicker(props: {
  readonly items: readonly WidgetPlacement[];
  readonly saving: boolean;
  readonly onAdd: (id: DesktopWidgetId) => void;
}) {
  const available = () =>
    DESKTOP_WIDGET_IDS.filter((id) => !props.items.some((item) => item.id === id));
  return (
    <column class={styles.drawerContent}>
      <text class={styles.heading} role="heading">
        Add widget
      </text>
      <Show
        when={available().length > 0}
        fallback={<text class={styles.note}>All widgets are placed on this output.</text>}
      >
        <For each={available()}>
          {(id) => (
            <column layout="position">
              <M3Button
                size="sm"
                variant="neutral-tonal"
                class={styles.pickerItem}
                testId={`widget-picker-${id}`}
                disabled={props.saving}
                onClick={() => props.onAdd(id)}
              >
                <ShellIcon name={WIDGETS[id].icon} size={16} />
                <text>{WIDGETS[id].label}</text>
                <text data-tabular="true" class={styles.note}>
                  {widgetColumnSpan(id)}×1
                </text>
              </M3Button>
            </column>
          )}
        </For>
      </Show>
    </column>
  );
}
