import {
  Button,
  For,
  Show,
  createEffect,
  cx,
  scrollIntoView,
  type Accessor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import { ShellIcon } from "../../icons.tsx";
import { dialogMotionStyle, useMotionScheme, type M3Spring } from "../../motion.ts";
import {
  CLIPBOARD_FILTER_OPTIONS,
  type ClipboardActionId,
  type ClipboardFilterKey,
  type ClipboardMenuAction,
} from "./model.ts";
import styles from "./ActionPanel.module.css";

export function TypeFilterDropdown(props: {
  readonly open: Accessor<boolean>;
  readonly progress: M3Spring;
  readonly opacity: M3Spring;
  readonly activeFilter: Accessor<ClipboardFilterKey>;
  readonly highlightIndex: Accessor<number>;
  readonly onSelect: (key: ClipboardFilterKey) => void;
  readonly onClose: () => void;
}): NativeChild {
  const scheme = useMotionScheme();
  const rowNodes = new Map<ClipboardFilterKey, NativeNode>();

  createEffect(
    () => [props.open(), props.highlightIndex()] as const,
    ([isOpen, idx]) => {
      if (!isOpen) return;
      const opt = CLIPBOARD_FILTER_OPTIONS[idx];
      const node = opt ? rowNodes.get(opt.key) : undefined;
      if (node) scrollIntoView(node, { block: "nearest" });
    },
  );

  return (
    <>
      <box
        testId="clipboard-dropdown-scrim"
        inert={!props.open()}
        onClick={() => props.onClose()}
        class={styles.dismissLayer}
      />
      <column
        testId="clipboard-type-dropdown"
        role="menu"
        ariaLabel="Filter clipboard by type"
        inert={!props.open()}
        onClick={(event) => event.stopPropagation()}
        class={styles.dropdownPanel}
        style={{
          ...dialogMotionStyle(props.progress(), {
            opacity: props.opacity(),
            reduced: scheme() === "reduced",
            fromScale: 0.96,
            fromY: -6,
          }),
        }}
      >
        <scroll class={styles.dropdownScroll}>
          <column class={styles.menuList}>
            <For each={CLIPBOARD_FILTER_OPTIONS} keyed={(opt) => opt.key}>
              {(opt, idx) => {
                const selected = () => props.highlightIndex() === idx();
                const current = () => props.activeFilter() === opt().key;
                const iconColor = () =>
                  selected()
                    ? "var(--color-on-primary-container)"
                    : "var(--color-on-surface-variant)";
                return (
                  <box
                    class={styles.menuRowWrap}
                    ref={(node) => {
                      rowNodes.set(opt().key, node);
                    }}
                  >
                    <Button
                      testId={opt().testId}
                      tabIndex={-1}
                      selected={selected()}
                      onClick={() => props.onSelect(opt().key)}
                      class={cx(styles.menuRow, selected() && styles.menuRowSelected)}
                    >
                      <row data-press-visual="compact" class={styles.menuRowInner}>
                        <ShellIcon name={opt().icon} size={14} color={iconColor()} />
                        <text class={styles.menuRowTitle}>{opt().label}</text>
                        <Show when={current()}>
                          <ShellIcon name="check" size={14} color={iconColor()} />
                        </Show>
                      </row>
                    </Button>
                  </box>
                );
              }}
            </For>
          </column>
        </scroll>
      </column>
    </>
  );
}

export function ClipboardActionPanel(props: {
  readonly open: Accessor<boolean>;
  readonly progress: M3Spring;
  readonly opacity: M3Spring;
  readonly headerTitle: Accessor<string>;
  readonly actions: Accessor<readonly ClipboardMenuAction[]>;
  readonly selectedIndex: Accessor<number>;
  readonly onExecute: (action: ClipboardMenuAction) => void;
  readonly onClose: () => void;
}): NativeChild {
  const scheme = useMotionScheme();
  const rowNodes = new Map<ClipboardActionId, NativeNode>();

  createEffect(
    () => [props.open(), props.selectedIndex(), props.actions()] as const,
    ([isOpen, idx, actions]) => {
      if (!isOpen) return;
      const action = actions[idx];
      const node = action ? rowNodes.get(action.id) : undefined;
      if (node) scrollIntoView(node, { block: "nearest" });
    },
  );

  return (
    <>
      <box
        testId="clipboard-actions-scrim"
        inert={!props.open()}
        onClick={() => props.onClose()}
        class={styles.dismissLayer}
      />
      <column
        testId="clipboard-actions-panel"
        layout
        role="menu"
        ariaLabel={`Actions for ${props.headerTitle()}`}
        inert={!props.open()}
        onClick={(event) => event.stopPropagation()}
        class={styles.actionsPanel}
        style={{
          ...dialogMotionStyle(props.progress(), {
            opacity: props.opacity(),
            reduced: scheme() === "reduced",
            fromScale: 0.96,
            fromY: 6,
          }),
        }}
      >
        <box class={styles.actionsHeader}>
          <text class={styles.actionsHeaderTitle}>{props.headerTitle()}</text>
        </box>
        <scroll class={styles.actionsScroll}>
          <column class={styles.menuList}>
            <For each={props.actions()} keyed={(action) => action.id}>
              {(action, idx) => {
                const selected = () => props.selectedIndex() === idx();
                const showDivider = () => {
                  const i = idx();
                  if (i === 0) return false;
                  const prev = props.actions()[i - 1];
                  return prev !== undefined && prev.section !== action().section;
                };
                const iconColor = () => {
                  if (action().destructive) {
                    return selected() ? "var(--color-on-error-container)" : "var(--color-error)";
                  }
                  return selected()
                    ? "var(--color-on-primary-container)"
                    : "var(--color-on-surface-variant)";
                };
                return (
                  <>
                    <Show when={showDivider()}>
                      <box ariaHidden class={styles.menuDivider} />
                    </Show>
                    <box
                      layout="position"
                      class={styles.menuRowWrap}
                      ref={(node) => {
                        rowNodes.set(action().id, node);
                      }}
                    >
                      <Button
                        testId={`clipboard-action-${action().id}`}
                        tabIndex={-1}
                        disabled={action().disabled}
                        selected={selected()}
                        onClick={() => {
                          if (!action().disabled) props.onExecute(action());
                        }}
                        class={cx(
                          styles.menuRow,
                          action().destructive && styles.menuRowDestructive,
                          selected() &&
                            (action().destructive
                              ? styles.menuRowDestructiveSelected
                              : styles.menuRowSelected),
                        )}
                      >
                        <row data-press-visual="compact" class={styles.menuRowInner}>
                          <Show
                            when={action().tagColor}
                            fallback={
                              <ShellIcon name={action().icon} size={14} color={iconColor()} />
                            }
                          >
                            {(swatch) => (
                              <box class={styles.tagDot} style={{ backgroundColor: swatch() }} />
                            )}
                          </Show>
                          <text class={styles.menuRowTitle}>{action().title}</text>
                          <Show when={action().active}>
                            <ShellIcon name="check" size={14} color={iconColor()} />
                          </Show>
                          <Show when={(action().shortcut?.length ?? 0) > 0}>
                            <row ariaHidden class={styles.shortcutGroup}>
                              <For
                                each={(action().shortcut ?? []).map((k, i) => ({
                                  id: `${i}-${k}`,
                                  label: k,
                                }))}
                                keyed={(entry) => entry.id}
                              >
                                {(key) => (
                                  <box class={styles.keycap}>
                                    <text class={styles.keycapText}>{key().label}</text>
                                  </box>
                                )}
                              </For>
                            </row>
                          </Show>
                        </row>
                      </Button>
                    </box>
                  </>
                );
              }}
            </For>
          </column>
        </scroll>
      </column>
    </>
  );
}
