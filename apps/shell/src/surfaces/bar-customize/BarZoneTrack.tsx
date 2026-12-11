import { For, Show, createMemo, untrack, type NativeChild } from "@hewel/zgui";
import type { BarItemOccurrence, BarLayoutItem, BarZone } from "../../bar-items.ts";
import { itemIdentity } from "./model.ts";
import styles from "../StatusBar.module.css";

export interface BarTrackGroup {
  readonly key: string;
  readonly kind: "system" | "legacy-divider" | "item";
  readonly items: readonly BarItemOccurrence[];
  readonly spaced: boolean;
}

function occurrenceMountKey(occurrence: BarItemOccurrence): string {
  const { item } = occurrence;
  // Builtins and plugins are unique per bar; keep their mounted instances alive across draft renumbering.
  return item.kind === "builtin" || item.kind === "plugin"
    ? `${item.kind}:${itemIdentity(item)}`
    : `${occurrence.key}:${item.kind}`;
}

function groupMountKey(group: BarTrackGroup): string {
  return group.kind === "item" && group.items[0]
    ? `item:${occurrenceMountKey(group.items[0])}`
    : group.key;
}

export function BarZoneTrack(props: {
  readonly zone: BarZone;
  readonly vertical: boolean;
  readonly groups: readonly BarTrackGroup[];
  readonly centerFills: boolean;
  readonly isLive: (occurrence: BarItemOccurrence) => boolean;
  readonly render: (item: BarLayoutItem, joinedAfter: () => boolean) => NativeChild;
  readonly renderSystem: (items: NativeChild, hasIme: () => boolean) => NativeChild;
  readonly renderLegacyDivider: () => NativeChild;
}): NativeChild {
  const vertical = () => (props.vertical ? "true" : "false");

  function Item(itemProps: {
    readonly occurrence: BarItemOccurrence;
    readonly spaced: boolean;
    readonly joinedAfter: boolean;
  }) {
    const occurrence = () => itemProps.occurrence;
    const item = () => occurrence().item;
    const key = () => occurrence().key;
    const blankWidth = () => {
      const current = item();
      return current.kind === "blank_spacer" ? current.width : 0;
    };

    const live = createMemo(() => props.isLive(occurrence()));
    const isPrimitive = () => item().kind !== "builtin" && item().kind !== "plugin";
    const shrinkable = () => {
      const current = item();
      return (
        !props.vertical &&
        current.kind === "builtin" &&
        (current.id === "active_window" || current.id === "media")
      );
    };
    const joinedAfter = () => itemProps.joinedAfter;

    return (
      <box
        testId={`bar-item-${key()}-${item().kind}`}
        data-vertical={vertical()}
        data-spaced={itemProps.spaced ? "true" : null}
        data-kind={item().kind}
        data-shrink={shrinkable() ? "true" : null}
        data-live={live() && !isPrimitive() ? "true" : null}
        class={styles.trackItem}
      >
        <Show when={blankWidth() > 0}>
          <box
            ariaHidden
            testId={`bar-blank-${key()}`}
            class={styles.blankSpacer}
            style={
              props.vertical ? { height: `${blankWidth()}px` } : { width: `${blankWidth()}px` }
            }
          />
        </Show>
        <Show when={item().kind === "separator"}>
          <box
            ariaHidden
            testId={`bar-separator-${key()}`}
            data-vertical={vertical()}
            class={styles.layoutSeparator}
          />
        </Show>
        <Show when={live() && !isPrimitive()}>
          <box class={styles.liveModule}>{untrack(() => props.render(item(), joinedAfter))}</box>
        </Show>
      </box>
    );
  }

  return (
    <box
      testId={`bar-zone-${props.zone}`}
      data-vertical={vertical()}
      data-align={props.zone === "right" ? "end" : props.zone === "center" ? "center" : "start"}
      data-fill={props.zone !== "center" || props.centerFills ? "true" : null}
      class={styles.group}
    >
      <For each={props.groups} keyed={groupMountKey}>
        {(group) => {
          const kind = untrack(() => group().kind);
          if (kind === "legacy-divider") {
            return (
              <box data-spaced="true" data-vertical={vertical()} class={styles.trackItem}>
                {props.renderLegacyDivider()}
              </box>
            );
          }
          const members = () => (
            <For each={group().items} keyed={occurrenceMountKey}>
              {(occurrence, index) => (
                <Item
                  occurrence={occurrence()}
                  spaced={group().kind === "item" && group().spaced}
                  joinedAfter={group().kind === "system" && index() < group().items.length - 1}
                />
              )}
            </For>
          );
          if (kind === "system") {
            return (
              <box
                data-spaced={group().spaced ? "true" : null}
                data-vertical={vertical()}
                class={styles.trackItem}
              >
                {props.renderSystem(members(), () => {
                  const item = group().items[0]?.item;
                  return item?.kind === "builtin" && item.id === "ime";
                })}
              </box>
            );
          }
          return members();
        }}
      </For>
    </box>
  );
}
