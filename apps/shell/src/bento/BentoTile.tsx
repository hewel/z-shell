import { Button, Image, Show, createMemo, cx, type NativeChild } from "@hewel/zgui";
import {
  resolvePolarity,
  resolveShapeStyle,
  type ResolvedShellAppearance,
} from "../appearance/appearance.ts";
import type { BentoTilePolarity, BentoTileShape, LogicalSize } from "../topics.ts";
import { resolveBentoSafeInset } from "./grid.ts";
import styles from "./BentoTile.module.css";

export interface BentoTileProps {
  readonly shape: BentoTileShape;
  readonly polarity: BentoTilePolarity;
  readonly appearance: ResolvedShellAppearance;
  readonly box: LogicalSize;
  readonly align?: "center" | "stretch";
  readonly inset?: "outer" | "none";
  readonly interactive?: boolean;
  readonly onClick?: () => void;
  readonly ariaLabel?: string;
  readonly imageSrc?: string;
  readonly class?: string;
  readonly children: NativeChild;
}

export function BentoTile(props: BentoTileProps): NativeChild {
  const style = createMemo(() => {
    const { width, height } = props.box;
    const shape = resolveShapeStyle(props.shape);
    const palette = resolvePolarity(props.polarity, props.appearance);
    const cutout = props.shape === "cutout";
    return {
      width: `${width}px`,
      height: `${height}px`,
      padding:
        props.inset === "none" ? "0px" : `${resolveBentoSafeInset(props.shape, width, height)}px`,
      "--radius-bento": shape.radius,
      "--zgui-corner-shape": shape.cornerShape,
      backgroundColor: cutout ? "transparent" : palette.surface,
      borderColor: cutout ? "transparent" : palette.border,
      color: palette.ink,
      "--_tile-scrim": palette.scrim,
      "--_tile-ring": palette.ink,
    };
  });
  const content = () => (
    <>
      <Show when={props.imageSrc}>
        {(src) => <Image ariaHidden src={src()} class={styles.image} />}
      </Show>
      <Show when={props.polarity === "image" && props.shape !== "cutout"}>
        <box ariaHidden class={styles.scrim} />
      </Show>
      <box class={cx(styles.content, props.align !== "stretch" && styles.center)}>
        {props.children}
      </box>
    </>
  );
  return (
    <Show
      when={props.interactive}
      fallback={
        <box class={cx(styles.tile, props.class)} style={style()}>
          {content()}
        </box>
      }
    >
      <Button
        class={cx(styles.tile, props.class)}
        ariaLabel={props.ariaLabel ?? null}
        onClick={() => props.onClick?.()}
        style={style()}
      >
        {content()}
      </Button>
    </Show>
  );
}
