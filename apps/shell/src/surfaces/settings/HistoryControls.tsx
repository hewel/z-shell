import {
  Button,
  For,
  Show,
  TextField,
  createEffect,
  createSignal,
  cx,
  type NativeChild,
} from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import type { PersistenceBadgeCopy } from "../../topics.ts";
import styles from "./HistorySettings.module.css";

type HistoryDomain = "clipboard" | "notifications";

const RETENTION_PRESETS = [25, 50, 100, 250, 500] as const;

export function HistoryHeader(props: {
  readonly domain: HistoryDomain;
  readonly title?: string | undefined;
  readonly badge: PersistenceBadgeCopy;
  readonly count: number;
  readonly max: number;
  readonly countSuffix?: string | undefined;
}): NativeChild {
  const heading = () =>
    props.title ?? (props.domain === "clipboard" ? "Encrypted storage" : "Notification history");

  return (
    <column class={cx(styles.headerBlock)}>
      <row class={cx(styles.headerRow)}>
        <row class={cx(styles.titleRow)}>
          <text role="heading" class={cx(styles.sectionTitle)}>
            {heading()}
          </text>
          <Show
            when={props.badge.encrypted}
            fallback={
              <row
                testId={`settings-privacy-${props.domain}-status`}
                class={cx(styles.statusBadge, styles.statusBadgeMuted)}
              >
                <box ariaHidden class={cx(styles.statusDot)} />
                <text class={cx(styles.statusBadgeText)}>{props.badge.label}</text>
              </row>
            }
          >
            <row
              testId={`settings-privacy-${props.domain}-status`}
              data-encrypted="true"
              class={cx(styles.statusBadge, styles.statusBadgeEncrypted)}
            >
              <ShellIcon name="shieldLock" size={12} color="var(--color-on-primary-container)" />
              <text class={cx(styles.statusBadgeText)}>{props.badge.label}</text>
            </row>
          </Show>
        </row>
        <row class={cx(styles.countGroup)}>
          <text
            testId={`settings-privacy-${props.domain}-count`}
            data-tabular="true"
            class={cx(styles.countBadge)}
          >
            {`${props.count} / ${props.max} kept`}
          </text>
          <Show when={props.countSuffix}>
            {(suffix) => (
              <text data-tabular="true" class={cx(styles.countSuffix)}>
                {`· ${suffix()}`}
              </text>
            )}
          </Show>
        </row>
      </row>
      <text testId={`settings-privacy-${props.domain}-detail`} class={cx(styles.cardSubtitle)}>
        {props.badge.detail}
      </text>
    </column>
  );
}

function parseBoundedMaxEntries(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 500) return null;
  return parsed;
}

export function RetentionRow(props: {
  readonly domain: HistoryDomain;
  readonly inputLabel: string;
  readonly hint: string;
  readonly currentMax: number;
  readonly onCommit: (maxEntries: number) => void;
}): NativeChild {
  const [draft, setDraft] = createSignal("");
  createEffect(
    () => props.currentMax,
    (max) => {
      setDraft(String(max));
    },
  );

  function commitDraft(): void {
    const parsed = parseBoundedMaxEntries(draft());
    if (parsed === null) {
      setDraft(String(props.currentMax));
      return;
    }
    if (parsed !== props.currentMax) {
      props.onCommit(parsed);
    }
  }

  return (
    <column testId={`settings-privacy-${props.domain}-retention`} class={cx(styles.retentionBlock)}>
      <row class={cx(styles.retentionHeaderRow)}>
        <text class={cx(styles.fieldLabel)}>Maximum entries</text>
        <text data-tabular="true" class={cx(styles.retentionRange)}>
          {props.hint}
        </text>
      </row>
      <row class={cx(styles.retentionControlsRow)}>
        <row class={cx(styles.presetsGroup)}>
          <For each={RETENTION_PRESETS} keyed={(v) => v}>
            {(preset) => {
              const active = () => props.currentMax === preset();
              return (
                <Button
                  testId={`settings-privacy-${props.domain}-max-${preset()}`}
                  selected={active()}
                  data-active={active() ? "true" : null}
                  onClick={() => props.onCommit(preset())}
                  class={cx(styles.presetButton)}
                >
                  <box class={cx(styles.presetButtonInner)}>
                    <text data-tabular="true" class={cx(styles.tabularText)}>
                      {preset()}
                    </text>
                  </box>
                </Button>
              );
            }}
          </For>
        </row>
        <box>
          <TextField
            testId={`settings-privacy-${props.domain}-max-input`}
            ariaLabel={props.inputLabel}
            value={draft()}
            onInput={(ev) => setDraft(ev.value)}
            onBlur={commitDraft}
            onKeyDown={(ev) => {
              if (ev.key === "Enter") commitDraft();
            }}
            class={cx(styles.maxInput)}
          />
        </box>
      </row>
    </column>
  );
}
