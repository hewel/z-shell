import { Show, createSignal, cx } from "@hewel/zgui";
import { M3Button } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  canExtendKeepAwake,
  formatKeepAwakeRemaining,
  supportsKeepAwakeExtension,
} from "../../topics.ts";
import { useWidgetClock } from "./clock.ts";
import styles from "./Widgets.module.css";

export function KeepAwake() {
  const store = useShellStore();
  const idle = store.idle.data;
  const expiry = () => idle()?.caffeine_expires_at_ms;
  const now = useWidgetClock(() => (idle()?.caffeine && expiry() != null ? 1000 : false));
  const active = () => idle()?.caffeine === true;
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const extensionReason = () => {
    if (failed()) return "Update failed";
    if (!supportsKeepAwakeExtension(idle())) return "Extension unsupported";
    if (!active()) return "Start a timed lease";
    if (expiry() == null) return "No deadline to extend";
    if (expiry()! <= now()) return "Lease expired";
    if (!canExtendKeepAwake(idle(), now())) return "At the 24h limit";
    if (idle()?.sleep_block_status?.status === "unavailable") return "Sleep block unavailable";
    return "Sleep only";
  };
  async function change(extend: boolean) {
    if (busy() || !idle() || (extend && !canExtendKeepAwake(idle(), Date.now()))) return;
    setBusy(true);
    setFailed(false);
    const result = await (extend
      ? store.extendKeepAwake(900)
      : store.invokePublic("idle.caffeine", { enabled: !active() }));
    setFailed(result === undefined);
    setBusy(false);
  }
  return (
    <column class={styles.stack}>
      <row class={cx("zs-widget-header", styles.between)}>
        <ShellIcon name="coffee" size={19} color="var(--widget-accent)" />
        <M3Button
          size="sm"
          variant="neutral-tonal"
          ariaLabel={active() ? "Turn Keep awake off" : "Turn Keep awake on"}
          testId="widget-keep-awake-toggle"
          disabled={!idle() || busy()}
          onClick={() => void change(false)}
        >
          <text>{active() ? "On" : "Off"}</text>
        </M3Button>
      </row>
      <column class={styles.lease}>
        <Show when={active()}>
          <text class={styles.leaseValue} data-tabular="true">
            {expiry() == null ? "Forever" : formatKeepAwakeRemaining(expiry(), now())}
          </text>
        </Show>
        <text class={cx("zs-widget-title", active() ? styles.secondary : styles.title)}>
          Keep awake
        </text>
      </column>
      <row class={styles.between}>
        <text role="status" class={styles.leaseReason}>
          {extensionReason()}
        </text>
        <M3Button
          size="sm"
          variant="neutral-tonal"
          ariaLabel="Extend Keep awake by 15 minutes"
          testId="widget-keep-awake-extend"
          disabled={busy() || !canExtendKeepAwake(idle(), now())}
          onClick={() => void change(true)}
        >
          <text data-tabular="true">+15m</text>
        </M3Button>
      </row>
    </column>
  );
}
