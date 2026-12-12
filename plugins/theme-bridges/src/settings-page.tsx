import {
  Show,
  TextField,
  createDelay,
  createEffect,
  createSignal,
  cx,
  onCleanup,
  type NativeChild,
} from "@hewel/zgui";
import { TABLER_ICON_PATHS, type TablerIconName } from "@z-shell/sdk";
import { M3Button, M3Switch } from "@z-shell/sdk/primitives";
import { useTopic, type PluginSettingsProps } from "@z-shell/sdk/zgui";
import type { BridgeTargetStatus, ThemeBridgesStatus } from "./service.ts";
import styles from "./settings-page.module.css";

const SAVED_NOTICE_MS = 2500;

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

function BridgeTargetCard(props: {
  readonly cardTestId: string;
  readonly name: string;
  readonly description: string;
  readonly icon: TablerIconName;
  readonly tone: "primary" | "tertiary";
  readonly testId: string;
  readonly fieldLabel: string;
  readonly savedTestId: string;
  readonly saveButtonTestId: string;
  readonly enabled: boolean;
  readonly pathValue: string;
  readonly pathPlaceholder: string;
  readonly status?: BridgeTargetStatus | undefined;
  readonly saving: boolean;
  readonly settingsSaved: boolean;
  readonly saveError: string | null;
  readonly onToggle: () => void;
  readonly onPathChange: (next: string) => void;
  readonly onPathSave: () => void;
}): NativeChild {
  const [pathFocused, setPathFocused] = createSignal(false);
  const state = () => props.status?.state ?? (props.enabled ? "pending" : "disabled");
  const failed = () => state() === "conflict" || state() === "error";
  const applied = () => state() === "applied";
  const iconSpec = () => TABLER_ICON_PATHS[props.icon];

  return (
    <column layout testId={props.cardTestId} class={styles.targetCard}>
      <row class={styles.targetHeader}>
        <box ariaHidden class={styles.targetIconWell} data-tone={props.tone}>
          <vector
            ariaHidden
            d={iconSpec().d}
            viewBox={iconSpec().viewBox}
            class={styles.targetIcon}
            data-tone={props.tone}
          />
        </box>
        <column class={styles.targetInfoCol}>
          <row class={styles.targetTitleRow}>
            <text role="heading" class={styles.targetName}>
              {props.name}
            </text>
            <box
              class={styles.statusBadge}
              data-state={failed() ? "failed" : applied() ? "applied" : null}
            >
              <text testId={props.testId} class={styles.statusBadgeText}>
                {state()}
              </text>
            </box>
          </row>
          <text class={styles.targetDescription}>{props.description}</text>
        </column>
        <M3Switch
          ariaLabel={`Enable ${props.name} bridge`}
          checked={props.enabled}
          onToggle={props.onToggle}
        />
      </row>

      <row class={styles.fieldHeaderRow}>
        <text class={styles.fieldLabel}>{props.fieldLabel}</text>
        <Show when={props.settingsSaved}>
          <box testId={props.savedTestId} role="status" class={styles.savedBadge}>
            <text class={styles.savedBadgeText}>Settings saved</text>
          </box>
        </Show>
      </row>

      <row
        data-composite-input="true"
        data-focused={pathFocused() ? "true" : null}
        class={styles.compositeInput}
      >
        <TextField
          class={cx("shell-composite-field", styles.pathInput)}
          ariaLabel={`${props.name} path`}
          placeholder={props.pathPlaceholder}
          value={props.pathValue}
          onFocus={() => setPathFocused(true)}
          onBlur={() => setPathFocused(false)}
          onInput={(ev) => props.onPathChange(ev.value)}
        />
        <M3Button
          testId={props.saveButtonTestId}
          variant="neutral-tonal"
          size="sm"
          disabled={props.saving}
          onClick={props.onPathSave}
          class={styles.saveBtn}
        >
          <text>Save</text>
        </M3Button>
      </row>

      <Show when={props.saveError}>
        {(message) => (
          <text role="alert" class={styles.errorText}>
            {message()}
          </text>
        )}
      </Show>

      <Show when={props.status?.target}>
        {(target) => <text class={styles.targetPath}>{`Active target: ${target()}`}</text>}
      </Show>
      <Show when={props.status?.message}>
        {(message) => (
          <text class={styles.statusMessage} data-failed={failed() ? "true" : null}>
            {message()}
          </text>
        )}
      </Show>
    </column>
  );
}

export default function ThemeBridgesSettingsPage(props: PluginSettingsProps): NativeChild {
  const { data: status } = useTopic<ThemeBridgesStatus>(
    () => props.client(),
    "plugin.z-shell.theme-bridges.status",
  );
  const [commandError, setCommandError] = createSignal<string>();
  const [enableShoji, setEnableShoji] = createSignal(false);
  const [enableZen, setEnableZen] = createSignal(false);
  const [shojiSocket, setShojiSocket] = createSignal("");
  const [zenDir, setZenDir] = createSignal("");
  const [shojiSaving, setShojiSaving] = createSignal(false);
  const [zenSaving, setZenSaving] = createSignal(false);
  const [shojiSaved, setShojiSaved] = createSignal(false);
  const [zenSaved, setZenSaved] = createSignal(false);
  const [shojiSaveError, setShojiSaveError] = createSignal<string | null>(null);
  const [zenSaveError, setZenSaveError] = createSignal<string | null>(null);

  const shojiSavedDelay = createDelay();
  const zenSavedDelay = createDelay();
  let disposed = false;
  let committedShojiEnabled = false;
  let committedZenEnabled = false;
  let shojiToggleEdit = 0;
  let shojiToggleToken = 0;
  let zenToggleEdit = 0;
  let zenToggleToken = 0;
  let shojiPathEdit = 0;
  let shojiPathToken = 0;
  let zenPathEdit = 0;
  let zenPathToken = 0;

  onCleanup(() => {
    disposed = true;
    shojiSavedDelay.cancel();
    zenSavedDelay.cancel();
  });

  createEffect(
    () => props.readSettings,
    (reader) => {
      if (!reader) return;
      let cancelled = false;
      const startShojiToggle = shojiToggleEdit;
      const startZenToggle = zenToggleEdit;
      const startShojiPath = shojiPathEdit;
      const startZenPath = zenPathEdit;
      void reader().then(
        (values) => {
          if (disposed || cancelled) return;
          if (typeof values.enable_shojiwm === "boolean") {
            committedShojiEnabled = values.enable_shojiwm;
            if (shojiToggleEdit === startShojiToggle) setEnableShoji(values.enable_shojiwm);
          }
          if (typeof values.enable_zen_browser === "boolean") {
            committedZenEnabled = values.enable_zen_browser;
            if (zenToggleEdit === startZenToggle) setEnableZen(values.enable_zen_browser);
          }
          if (typeof values.shojiwm_socket === "string" && shojiPathEdit === startShojiPath) {
            setShojiSocket(values.shojiwm_socket);
          }
          if (typeof values.zen_chrome_dir === "string" && zenPathEdit === startZenPath) {
            setZenDir(values.zen_chrome_dir);
          }
        },
        () => undefined,
      );
      return () => {
        cancelled = true;
      };
    },
  );

  function markSaved(target: "shojiwm" | "zen"): void {
    if (target === "shojiwm") {
      setShojiSaved(true);
      shojiSavedDelay.schedule(SAVED_NOTICE_MS, () => {
        if (!disposed) setShojiSaved(false);
      });
    } else {
      setZenSaved(true);
      zenSavedDelay.schedule(SAVED_NOTICE_MS, () => {
        if (!disposed) setZenSaved(false);
      });
    }
  }

  async function toggleBridge(target: "shojiwm" | "zen"): Promise<void> {
    if (target === "shojiwm") {
      const next = !enableShoji();
      const editAtStart = ++shojiToggleEdit;
      const token = ++shojiToggleToken;
      shojiSavedDelay.cancel();
      setShojiSaved(false);
      setShojiSaveError(null);
      setEnableShoji(next);
      if (!props.patchSettings) {
        setEnableShoji(committedShojiEnabled);
        setShojiSaveError("Settings service is unavailable.");
        return;
      }
      try {
        const committed = await props.patchSettings({ enable_shojiwm: next });
        if (disposed || token !== shojiToggleToken) return;
        if (!committed) {
          if (shojiToggleEdit === editAtStart) setEnableShoji(committedShojiEnabled);
          setShojiSaveError("Could not save ShojiWM bridge setting.");
          return;
        }
        const persisted =
          typeof committed.enable_shojiwm === "boolean" ? committed.enable_shojiwm : next;
        committedShojiEnabled = persisted;
        if (shojiToggleEdit === editAtStart) {
          setEnableShoji(persisted);
          markSaved("shojiwm");
        }
      } catch (error) {
        if (disposed || token !== shojiToggleToken) return;
        if (shojiToggleEdit === editAtStart) setEnableShoji(committedShojiEnabled);
        setShojiSaveError(errorMessage(error, "Could not save ShojiWM bridge setting."));
      }
      return;
    }

    const next = !enableZen();
    const editAtStart = ++zenToggleEdit;
    const token = ++zenToggleToken;
    zenSavedDelay.cancel();
    setZenSaved(false);
    setZenSaveError(null);
    setEnableZen(next);
    if (!props.patchSettings) {
      setEnableZen(committedZenEnabled);
      setZenSaveError("Settings service is unavailable.");
      return;
    }
    try {
      const committed = await props.patchSettings({ enable_zen_browser: next });
      if (disposed || token !== zenToggleToken) return;
      if (!committed) {
        if (zenToggleEdit === editAtStart) setEnableZen(committedZenEnabled);
        setZenSaveError("Could not save Zen Browser bridge setting.");
        return;
      }
      const persisted =
        typeof committed.enable_zen_browser === "boolean" ? committed.enable_zen_browser : next;
      committedZenEnabled = persisted;
      if (zenToggleEdit === editAtStart) {
        setEnableZen(persisted);
        markSaved("zen");
      }
    } catch (error) {
      if (disposed || token !== zenToggleToken) return;
      if (zenToggleEdit === editAtStart) setEnableZen(committedZenEnabled);
      setZenSaveError(errorMessage(error, "Could not save Zen Browser bridge setting."));
    }
  }

  async function saveBridgePath(target: "shojiwm" | "zen"): Promise<void> {
    if (target === "shojiwm") {
      const draft = shojiSocket().trim();
      const editAtStart = shojiPathEdit;
      const token = ++shojiPathToken;
      shojiSavedDelay.cancel();
      setShojiSaved(false);
      setShojiSaveError(null);
      if (!props.patchSettings) {
        setShojiSaveError("Settings service is unavailable.");
        return;
      }
      setShojiSaving(true);
      try {
        const committed = await props.patchSettings({ shojiwm_socket: draft });
        if (disposed || token !== shojiPathToken) return;
        setShojiSaving(false);
        if (!committed) {
          setShojiSaveError("Could not save ShojiWM socket path.");
          return;
        }
        if (shojiPathEdit !== editAtStart) return;
        const persisted =
          typeof committed.shojiwm_socket === "string" ? committed.shojiwm_socket : draft;
        setShojiSocket(persisted);
        markSaved("shojiwm");
      } catch (error) {
        if (disposed || token !== shojiPathToken) return;
        setShojiSaving(false);
        setShojiSaveError(errorMessage(error, "Could not save ShojiWM socket path."));
      }
      return;
    }

    const draft = zenDir().trim();
    const editAtStart = zenPathEdit;
    const token = ++zenPathToken;
    zenSavedDelay.cancel();
    setZenSaved(false);
    setZenSaveError(null);
    if (!props.patchSettings) {
      setZenSaveError("Settings service is unavailable.");
      return;
    }
    setZenSaving(true);
    try {
      const committed = await props.patchSettings({ zen_chrome_dir: draft });
      if (disposed || token !== zenPathToken) return;
      setZenSaving(false);
      if (!committed) {
        setZenSaveError("Could not save Zen Browser profile path.");
        return;
      }
      if (zenPathEdit !== editAtStart) return;
      const persisted =
        typeof committed.zen_chrome_dir === "string" ? committed.zen_chrome_dir : draft;
      setZenDir(persisted);
      markSaved("zen");
    } catch (error) {
      if (disposed || token !== zenPathToken) return;
      setZenSaving(false);
      setZenSaveError(errorMessage(error, "Could not save Zen Browser profile path."));
    }
  }

  async function invoke(action: "reapply" | "revert"): Promise<void> {
    const client = props.client();
    if (!client) return;
    setCommandError(undefined);
    try {
      await client.invokeCommand(`plugin.z-shell.theme-bridges.${action}`);
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error));
    }
  }

  const headerSubtitle = () => {
    const current = status();
    if (!current) return "Syncs active z-shell Material 3 palette to enabled external targets";
    const appliedCount =
      (current.shojiwm.state === "applied" ? 1 : 0) +
      (current.zenBrowser.state === "applied" ? 1 : 0);
    return `Syncs active z-shell Material 3 palette to enabled external targets · ${appliedCount} of 2 bridges applied`;
  };

  return (
    <column testId="plugin-theme-bridges-settings" class={styles.page}>
      <row class={styles.headerCard}>
        <column class={styles.growCol}>
          <text role="heading" class={styles.cardTitle}>
            Palette engine & bridge sync
          </text>
          <text class={styles.headerSubtitle}>{headerSubtitle()}</text>
        </column>
        <row class={styles.headerActions}>
          <M3Button
            testId="theme-bridges-revert"
            variant="neutral-tonal"
            size="sm"
            disabled={!props.client()}
            onClick={() => void invoke("revert")}
          >
            <text>Revert</text>
          </M3Button>
          <M3Button
            testId="theme-bridges-reapply"
            variant="filled"
            size="sm"
            disabled={!props.client()}
            onClick={() => void invoke("reapply")}
            class={styles.reapplyBtn}
          >
            <vector
              ariaHidden
              d={TABLER_ICON_PATHS.check.d}
              viewBox={TABLER_ICON_PATHS.check.viewBox}
              class={styles.reapplyBtnIcon}
            />
            <text>Reapply all</text>
          </M3Button>
        </row>
      </row>

      <Show when={commandError()}>
        {(message) => (
          <text role="alert" class={styles.errorText}>
            {message()}
          </text>
        )}
      </Show>

      <column class={styles.targetsStack}>
        <BridgeTargetCard
          cardTestId="bridge-card-shojiwm"
          name="ShojiWM"
          description="Pushes window border, focus ring, and shadow tokens over ShojiWM IPC"
          icon="layers"
          tone="primary"
          testId="bridge-shojiwm-state"
          fieldLabel="Socket path override (leave blank for $SHOJIWM_SOCKET)"
          savedTestId="bridge-shojiwm-saved"
          saveButtonTestId="bridge-shojiwm-save"
          enabled={enableShoji()}
          pathValue={shojiSocket()}
          pathPlaceholder="$XDG_RUNTIME_DIR/shojiwm-wayland-1.sock"
          status={status()?.shojiwm}
          saving={shojiSaving()}
          settingsSaved={shojiSaved()}
          saveError={shojiSaveError()}
          onToggle={() => void toggleBridge("shojiwm")}
          onPathChange={(next) => {
            shojiPathEdit++;
            shojiSavedDelay.cancel();
            setShojiSaved(false);
            setShojiSaveError(null);
            setShojiSocket(next);
          }}
          onPathSave={() => void saveBridgePath("shojiwm")}
        />
        <BridgeTargetCard
          cardTestId="bridge-card-zen"
          name="Zen Browser"
          description="Writes reversible userChrome.css palette tokens into active profile directory"
          icon="palette"
          tone="tertiary"
          testId="bridge-zen-state"
          fieldLabel="Profile chrome directory (resolved automatically when blank)"
          savedTestId="bridge-zen-saved"
          saveButtonTestId="bridge-zen-save"
          enabled={enableZen()}
          pathValue={zenDir()}
          pathPlaceholder="~/.zen/<profile>/chrome"
          status={status()?.zenBrowser}
          saving={zenSaving()}
          settingsSaved={zenSaved()}
          saveError={zenSaveError()}
          onToggle={() => void toggleBridge("zen")}
          onPathChange={(next) => {
            zenPathEdit++;
            zenSavedDelay.cancel();
            setZenSaved(false);
            setZenSaveError(null);
            setZenDir(next);
          }}
          onPathSave={() => void saveBridgePath("zen")}
        />
      </column>
    </column>
  );
}
