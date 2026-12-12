import { Button, For, Show, createMemo, createSignal, type NativeChild } from "@hewel/zgui";
import { M3Button, M3IconButton } from "@z-shell/sdk/primitives";
import {
  BAR_BUILTINS,
  BAR_ZONES,
  type BarItemOccurrence,
  type BarLayoutItem,
  type BarZone,
} from "../../bar-items.ts";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import { barEditor } from "../bar-customize/editor.ts";
import {
  BUILTIN_DESCRIPTORS,
  SPACERS,
  itemDetail,
  itemIcon,
  itemLabel,
  moveToZoneEdit,
  placedItem,
  pluginScopeLabel,
  zoneLabel,
  zoneShortLabel,
} from "../bar-customize/model.ts";
import styles from "./BarLayoutEditorView.module.css";
import { SettingsCloseButton } from "./SettingsCloseButton.tsx";

function PreviewChip(props: {
  readonly item: BarLayoutItem;
  readonly vertical: boolean;
  readonly active: boolean;
}): NativeChild {
  const item = () => props.item;
  const blankWidth = () => {
    const current = item();
    return current.kind === "blank_spacer" ? current.width : 0;
  };
  const isSpacer = () => item().kind === "blank_spacer" || item().kind === "flex_spacer";
  return (
    <Show
      when={item().kind !== "separator"}
      fallback={<box ariaHidden class={styles.previewSeparator} />}
    >
      <box
        ariaHidden
        data-active={props.active ? "true" : null}
        data-spacer={isSpacer() ? "true" : null}
        class={styles.previewChip}
      >
        <Show
          when={blankWidth() > 0}
          fallback={
            <ShellIcon
              name={itemIcon(item(), props.vertical)}
              size={11}
              color={
                isSpacer()
                  ? props.active
                    ? "var(--color-on-primary-container)"
                    : "var(--color-on-surface-variant)"
                  : "var(--color-on-surface)"
              }
            />
          }
        >
          <text data-tabular="true" class={styles.previewChipText}>
            {blankWidth()}
          </text>
        </Show>
      </box>
    </Show>
  );
}

function ZoneItemRow(props: {
  readonly occurrence: BarItemOccurrence;
  readonly zone: BarZone;
  readonly index: number;
  readonly count: number;
  readonly vertical: boolean;
  readonly disabled: boolean;
}): NativeChild {
  const editor = barEditor(useShellStore());
  const draft = () => editor.state().draft;
  const item = () => props.occurrence.item;
  const key = () => props.occurrence.key;
  const label = () => itemLabel(item(), draft());
  const detail = () => itemDetail(item(), draft());
  const isSpacer = () =>
    item().kind === "blank_spacer" || item().kind === "flex_spacer" || item().kind === "separator";
  const blankWidth = () => {
    const current = item();
    return current.kind === "blank_spacer" ? current.width : 0;
  };

  function shift(by: -1 | 1) {
    editor.apply({
      kind: "move",
      key: key(),
      zone: props.zone,
      index: props.index + by,
    });
  }

  function moveZone(destination: BarZone) {
    const edit = moveToZoneEdit(draft(), key(), destination);
    if (edit) editor.apply(edit);
  }

  return (
    <row testId={`bar-layout-item-${key()}`} class={styles.itemRow}>
      <box ariaHidden data-spacer={isSpacer() ? "true" : null} class={styles.itemIconWell}>
        <ShellIcon
          name={itemIcon(item(), props.vertical)}
          size={15}
          color={isSpacer() ? "var(--color-on-surface-variant)" : "var(--color-on-surface)"}
        />
      </box>
      <column class={styles.itemMeta}>
        <text class={styles.itemTitle}>{label()}</text>
        <Show when={detail()}>{(text) => <text class={styles.itemDetail}>{text()}</text>}</Show>
      </column>
      <row class={styles.itemControls}>
        <Show when={blankWidth() > 0}>
          <Button
            testId={`bar-layout-width-${key()}`}
            ariaLabel={`Blank space width ${blankWidth()} pixels, click to cycle`}
            disabled={props.disabled}
            class={styles.widthButton}
            onClick={() => editor.apply({ kind: "cycle_width", key: key() })}
          >
            <text data-tabular="true" class={styles.widthButtonText}>
              {blankWidth()}px
            </text>
          </Button>
        </Show>
        <row class={styles.zoneMiniGroup}>
          <For each={BAR_ZONES} keyed={(zone) => zone}>
            {(zone) => {
              const active = () => props.zone === zone();
              return (
                <Button
                  testId={`bar-layout-move-${key()}-${zone()}`}
                  ariaLabel={`Move ${label()} to ${zoneLabel(zone(), props.vertical)}`}
                  selected={active()}
                  data-active={active() ? "true" : null}
                  disabled={props.disabled}
                  class={styles.zoneMiniButton}
                  onClick={() => moveZone(zone())}
                >
                  <text class={styles.zoneMiniText}>{zoneShortLabel(zone(), props.vertical)}</text>
                </Button>
              );
            }}
          </For>
        </row>
        <M3IconButton
          size="sm"
          variant="standard"
          testId={`bar-layout-up-${key()}`}
          ariaLabel={`Move ${label()} earlier`}
          disabled={props.disabled || props.index <= 0}
          onClick={() => shift(-1)}
        >
          <ShellIcon name="expandLess" size={16} color="currentColor" />
        </M3IconButton>
        <M3IconButton
          size="sm"
          variant="standard"
          testId={`bar-layout-down-${key()}`}
          ariaLabel={`Move ${label()} later`}
          disabled={props.disabled || props.index >= props.count - 1}
          onClick={() => shift(1)}
        >
          <ShellIcon name="expandMore" size={16} color="currentColor" />
        </M3IconButton>
        <M3IconButton
          size="sm"
          variant="standard"
          testId={`bar-layout-remove-${key()}`}
          ariaLabel={`Remove ${label()} from bar`}
          disabled={props.disabled}
          onClick={() => editor.apply({ kind: "remove", key: key() })}
        >
          <ShellIcon name="close" size={15} color="currentColor" />
        </M3IconButton>
      </row>
    </row>
  );
}

export function BarLayoutEditorView(props: {
  readonly onBack: () => void;
  readonly onClose?: () => void;
}): NativeChild {
  const store = useShellStore();
  const editor = barEditor(store);
  const [activeZone, setActiveZone] = createSignal<BarZone>("left");

  const barSettings = () => editor.state().settings;
  const draft = () => editor.state().draft;
  const vertical = () => barSettings().position !== "top";
  const isCustom = () => barSettings().layout !== undefined;
  const disabled = () =>
    store.settings.data() === undefined ||
    store.hostStatus() !== "ready" ||
    editor.error() !== null;

  const totalItems = createMemo(
    () => draft().zones.left.length + draft().zones.center.length + draft().zones.right.length,
  );
  const activeItems = createMemo(() => draft().zones[activeZone()]);
  const availableBuiltins = createMemo(() =>
    BAR_BUILTINS.filter((id) => !placedItem(draft(), { kind: "builtin", id })),
  );
  const hiddenPlugins = createMemo(() => draft().plugins.hidden);

  const positionLabel = () => {
    const pos = barSettings().position;
    return pos === "left" ? "Left edge" : pos === "right" ? "Right edge" : "Top edge";
  };
  const styleLabel = () => (barSettings().style === "floating" ? "Floating" : "Docked");

  function appendItem(item: BarLayoutItem) {
    const zone = activeZone();
    editor.apply({ kind: "place", item, zone, index: draft().zones[zone].length });
  }

  return (
    <column testId="settings-bar-layout-view" class={styles.view}>
      <row class={styles.header}>
        <M3IconButton
          size="sm"
          testId="settings-bar-layout-back"
          ariaLabel="Back to Bar and layout"
          onClick={props.onBack}
        >
          <ShellIcon name="arrowLeft" size={16} color="currentColor" />
        </M3IconButton>
        <column class={styles.identity}>
          <row class={styles.headingRow}>
            <text role="heading" class={styles.heading}>
              Bar layout
            </text>
            <box class={styles.sectionBadge}>
              <text class={styles.sectionBadgeText}>[bar.layout]</text>
            </box>
          </row>
          <text class={styles.subtitle}>
            Arrange modules, spacers, and plugin widgets across bar zones
          </text>
        </column>
        <SettingsCloseButton onClose={() => (props.onClose ?? store.closeSettingsWindow)()} />
      </row>

      <Show when={editor.error()}>
        {(message) => (
          <row testId="bar-layout-error" class={styles.error}>
            <ShellIcon name="warning" size={15} color="var(--color-on-error-container)" />
            <text role="alert" class={styles.errorText}>
              Could not save bar layout: {message()}
            </text>
            <Show when={editor.canRetry()}>
              <M3Button
                size="sm"
                variant="neutral-tonal"
                testId="bar-layout-retry"
                onClick={editor.retry}
              >
                <text>Retry</text>
              </M3Button>
            </Show>
            <M3Button size="sm" variant="text" testId="bar-layout-discard" onClick={editor.discard}>
              <text>{editor.canRetry() ? "Discard" : "Dismiss"}</text>
            </M3Button>
          </row>
        )}
      </Show>

      <column class={styles.previewCard}>
        <row class={styles.cardHeader}>
          <row class={styles.cardHeaderLead}>
            <text class={styles.sectionTitle}>Bar zones</text>
            <box class={styles.metaChip}>
              <text class={styles.metaChipText}>
                {positionLabel()} · {styleLabel()}
              </text>
            </box>
          </row>
          <text data-tabular="true" class={styles.countText}>
            {totalItems()} {totalItems() === 1 ? "item" : "items"} ·{" "}
            {isCustom() ? "Custom" : "Default"}
          </text>
        </row>
        <row testId="bar-layout-preview" class={styles.previewTrack}>
          <For each={BAR_ZONES} keyed={(zone) => zone}>
            {(zone) => {
              const items = () => draft().zones[zone()];
              const active = () => activeZone() === zone();
              return (
                <Button
                  testId={`bar-layout-zone-${zone()}`}
                  ariaLabel={`${zoneLabel(zone(), vertical())} zone, ${items().length} items`}
                  selected={active()}
                  data-active={active() ? "true" : null}
                  class={styles.previewZone}
                  onClick={() => setActiveZone(zone())}
                >
                  <row class={styles.previewZoneHeader}>
                    <text class={styles.previewZoneLabel}>{zoneLabel(zone(), vertical())}</text>
                    <text data-tabular="true" class={styles.previewZoneCount}>
                      {items().length}
                    </text>
                  </row>
                  <row ariaHidden class={styles.previewChips}>
                    <For
                      each={items()}
                      keyed={(occurrence) => occurrence.key}
                      fallback={<text class={styles.previewEmpty}>Empty</text>}
                    >
                      {(occurrence) => (
                        <PreviewChip
                          item={occurrence().item}
                          vertical={vertical()}
                          active={active()}
                        />
                      )}
                    </For>
                  </row>
                </Button>
              );
            }}
          </For>
        </row>
      </column>

      <scroll layout class={styles.scrollArea}>
        <column class={styles.scrollContent}>
          <column testId="bar-layout-zone-items" layout="size" class={styles.card}>
            <row class={styles.cardHeader}>
              <text class={styles.sectionTitle}>{zoneLabel(activeZone(), vertical())} zone</text>
              <text data-tabular="true" class={styles.countText}>
                {activeItems().length} {activeItems().length === 1 ? "item" : "items"}
              </text>
            </row>
            <column class={styles.itemList}>
              <For
                each={activeItems()}
                keyed={(occurrence) => occurrence.key}
                fallback={
                  <box class={styles.emptyZone}>
                    <text class={styles.emptyZoneText}>
                      No items in {zoneLabel(activeZone(), vertical())}. Add a module or spacer
                      below, or move one from another zone.
                    </text>
                  </box>
                }
              >
                {(occurrence, index) => (
                  <ZoneItemRow
                    occurrence={occurrence()}
                    zone={activeZone()}
                    index={index()}
                    count={activeItems().length}
                    vertical={vertical()}
                    disabled={disabled()}
                  />
                )}
              </For>
            </column>
          </column>

          <column testId="bar-layout-add-card" layout class={styles.card}>
            <row class={styles.cardHeader}>
              <text class={styles.sectionTitle}>Add to {zoneLabel(activeZone(), vertical())}</text>
              <text class={styles.countText}>Click to append</text>
            </row>

            <text class={styles.subSectionLabel}>Spacers &amp; dividers</text>
            <box class={styles.spacerRow}>
              <For each={SPACERS} keyed={({ item }) => item.kind}>
                {(spacer) => (
                  <Button
                    testId={`bar-layout-add-${spacer().item.kind}`}
                    ariaLabel={`Add ${spacer().label} to ${zoneLabel(activeZone(), vertical())}`}
                    disabled={disabled()}
                    class={styles.addTile}
                    onClick={() => appendItem(spacer().item)}
                  >
                    <row data-press-visual="compact" ariaHidden class={styles.addTileVisual}>
                      <ShellIcon
                        name={itemIcon(spacer().item, vertical())}
                        size={15}
                        color="var(--color-on-surface-variant)"
                      />
                      <column class={styles.addTileText}>
                        <text class={styles.addTileTitle}>{spacer().label}</text>
                        <text class={styles.addTileDetail}>{spacer().detail}</text>
                      </column>
                      <ShellIcon name="add" size={14} color="var(--color-primary)" />
                    </row>
                  </Button>
                )}
              </For>
            </box>

            <text class={styles.subSectionLabel}>Available modules</text>
            <Show
              when={availableBuiltins().length > 0}
              fallback={
                <text class={styles.allPlacedHint}>
                  All built-in modules are already placed on the bar.
                </text>
              }
            >
              <box class={styles.addGrid}>
                <For each={availableBuiltins()} keyed={(id) => id}>
                  {(id) => {
                    const item = () => ({ kind: "builtin", id: id() }) as const;
                    const label = () => BUILTIN_DESCRIPTORS[id()][0];
                    return (
                      <Button
                        testId={`bar-layout-add-${id()}`}
                        ariaLabel={`Add ${label()} to ${zoneLabel(activeZone(), vertical())}`}
                        disabled={disabled()}
                        class={styles.addTile}
                        onClick={() => appendItem(item())}
                      >
                        <row data-press-visual="compact" ariaHidden class={styles.addTileVisual}>
                          <ShellIcon
                            name={BUILTIN_DESCRIPTORS[id()][1]}
                            size={15}
                            color="var(--color-on-surface)"
                          />
                          <column class={styles.addTileText}>
                            <text class={styles.addTileTitle}>{label()}</text>
                            <Show when={itemDetail(item(), draft())}>
                              {(hint) => <text class={styles.addTileDetail}>{hint()}</text>}
                            </Show>
                          </column>
                          <ShellIcon name="add" size={14} color="var(--color-primary)" />
                        </row>
                      </Button>
                    );
                  }}
                </For>
              </box>
            </Show>

            <Show when={hiddenPlugins().length > 0}>
              <text class={styles.subSectionLabel}>Hidden plugin widgets</text>
              <box class={styles.addGrid}>
                <For each={hiddenPlugins()} keyed={(row) => row.key}>
                  {(row) => {
                    const title = () => row().title ?? row().entry;
                    const scope = () => pluginScopeLabel(row());
                    const subtitle = () => {
                      const base = scope() ? `${row().entry} · ${scope()}` : row().entry;
                      return row().mounted ? base : `${base} · Not mounted`;
                    };
                    return (
                      <Button
                        testId={`bar-layout-add-plugin-${row().key}`}
                        ariaLabel={`Add ${title()} to ${zoneLabel(activeZone(), vertical())}`}
                        disabled={disabled()}
                        class={styles.addTile}
                        onClick={() => {
                          const { entry, instance, output } = row();
                          appendItem({
                            kind: "plugin",
                            entry,
                            instance,
                            ...(output === undefined ? {} : { output }),
                          });
                        }}
                      >
                        <row data-press-visual="compact" ariaHidden class={styles.addTileVisual}>
                          <ShellIcon name="extension" size={15} color="var(--color-on-surface)" />
                          <column class={styles.addTileText}>
                            <text class={styles.addTileTitle}>{title()}</text>
                            <text class={styles.addTileDetail}>{subtitle()}</text>
                          </column>
                          <ShellIcon name="add" size={14} color="var(--color-primary)" />
                        </row>
                      </Button>
                    );
                  }}
                </For>
              </box>
            </Show>
          </column>
        </column>
      </scroll>

      <row class={styles.footer}>
        <text class={styles.footerHint}>
          {editor.saving() ? "Saving…" : "Applies live to bar · Saves to [bar.layout]"}
        </text>
        <M3Button
          size="sm"
          variant="neutral-tonal"
          testId="bar-layout-reset"
          disabled={disabled() || !isCustom()}
          onClick={editor.reset}
        >
          <ShellIcon name="restore" size={14} color="currentColor" />
          <text>Reset defaults</text>
        </M3Button>
      </row>
    </column>
  );
}
