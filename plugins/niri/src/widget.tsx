import { Button, Show, type NativeChild } from "@hewel/zgui";
import { useTopic, type PluginWidgetProps } from "@z-shell/sdk/zgui";
import { commandPrefix, stateTopic, type NiriSnapshot } from "./service.ts";
import styles from "./widget.module.css";

export default function NiriWidget(props: PluginWidgetProps): NativeChild {
  const { data } = useTopic<NiriSnapshot>(() => props.client(), stateTopic);
  const primary = () => data()?.floating ? "Floating" : data()?.focusedColumn != null ? `Column ${data()!.focusedColumn}` : "Niri";
  const compact = () => data()?.floating ? "F" : data()?.focusedColumn ?? "—";
  return (
    <Button testId="plugin-niri-widget" class={styles.widgetButton} data-vertical={props.vertical ? "true" : null}
      ariaLabel={`Niri: ${primary()}${data()?.urgent ? ", urgent window" : ""}${data()?.configFailed ? ", config reload failed; open Settings" : ""}`}
      onClick={event => {
        event.stopPropagation();
        if (data()?.configFailed) props.onOpenSettings?.();
        else void props.client()?.invokeCommand(`${commandPrefix}toggle-overview`).catch(() => undefined);
      }}>
      <row class={styles.visual} data-press-visual="compact">
        <text class={styles.readout} data-tabular="true">{props.vertical ? compact() : primary()}</text>
        <Show when={data()?.urgent}><box testId="niri-widget-urgent" ariaHidden class={styles.urgent} /></Show>
        <Show when={data()?.configFailed}><box testId="niri-widget-config-error" ariaHidden class={styles.error} /></Show>
      </row>
    </Button>
  );
}
