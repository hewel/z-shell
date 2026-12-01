import {
  Button,
  For,
  TextField,
  createEffect,
  createSignal,
  cx,
  type NativeChild,
} from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import type { PersistenceBadgeCopy } from "../../topics.ts";
import styles from "./HistorySettings.module.css";
import { primary } from "./shared.tsx";

type HistoryDomain = "clipboard" | "notifications";

const RETENTION_PRESETS = [25, 50, 100, 250, 500] as const;

export function HistoryHeader(props: {
  readonly domain: HistoryDomain;
  readonly badge: PersistenceBadgeCopy;
  readonly count: number;
  readonly max: number;
}): NativeChild {
  return (
    <row class={cx(styles.headerRow)}>
      <column class={cx(styles.titleCol)}>
        <row class={cx(styles.titleRow)}>
          <ShellIcon
            name={props.domain === "clipboard" ? "copy" : "bell"}
            size={15}
            color={primary}
          />
          <text role="heading" class={cx(styles.sectionTitle)}>
            {props.domain === "clipboard" ? "Clipboard history" : "Notification history"}
          </text>
          <row
            testId={`settings-privacy-${props.domain}-status`}
            class={cx(styles.statusBadge)}
            data-encrypted={props.badge.encrypted ? "true" : null}
          >
            <box
              ariaHidden
              class={cx(styles.statusDot)}
              data-encrypted={props.badge.encrypted ? "true" : null}
            />
            <text>{props.badge.label}</text>
          </row>
        </row>
        <text class={cx(styles.cardSubtitle)}>{props.badge.detail}</text>
      </column>
      <text
        testId={`settings-privacy-${props.domain}-count`}
        data-tabular="true"
        class={cx(styles.countBadge)}
      >
        {`${props.count} / ${props.max} kept`}
      </text>
    </row>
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
    <row class={cx(styles.retentionRow)}>
      <column class={cx(styles.retentionTextCol)}>
        <text class={cx(styles.fieldLabel)}>Max retained entries</text>
        <text class={cx(styles.fieldHint)}>{props.hint}</text>
      </column>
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
                <text data-tabular="true" class={cx(styles.tabularText)}>
                  {preset()}
                </text>
              </Button>
            );
          }}
        </For>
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
    </row>
  );
}
