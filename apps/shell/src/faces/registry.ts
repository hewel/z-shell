import { Errored, type NativeChild } from "@hewel/zgui";
import type { FaceDefinition, FacePropsMap, FaceSlot } from "./contracts.ts";
import {
  MaterialClock,
  MaterialMedia,
  MaterialReadout,
  MaterialTile,
} from "./material/Material.tsx";
import { AnalogClock, DotStack, ModularClock } from "./nothing/Clocks.tsx";
import { BentoControl } from "./nothing/BentoControl.tsx";
import { DotTelemetry, PhotoSticker, SerifDate } from "./nothing/Readouts.tsx";
import { MediaCard } from "./nothing/MediaCard.tsx";

const small = { w: 1, h: 1 },
  row = { w: 2, h: 1 },
  column = { w: 1, h: 2 },
  square = { w: 2, h: 2 },
  wide = { w: 4, h: 2 };
const all = [small, row, column, square, wide];
const faces: { readonly [S in FaceSlot]: readonly [FaceDefinition<S>, ...FaceDefinition<S>[]] } = {
  clock: [
    {
      slot: "clock",
      id: "material:clock",
      label: "Material clock",
      designSystem: "material",
      supportedSpans: all,
      render: MaterialClock,
    },
    {
      slot: "clock",
      id: "nothing:analog",
      label: "Analog",
      designSystem: "nothing",
      supportedSpans: [small, square],
      render: AnalogClock,
    },
    {
      slot: "clock",
      id: "nothing:dot-stack",
      label: "Dot stack",
      designSystem: "nothing",
      supportedSpans: [column, square, row],
      render: DotStack,
    },
    {
      slot: "clock",
      id: "nothing:modular-clock",
      label: "Modular",
      designSystem: "nothing",
      supportedSpans: [row, square, wide],
      render: ModularClock,
    },
  ],
  "control.tile": [
    {
      slot: "control.tile",
      id: "material:control-tile",
      label: "Material control",
      designSystem: "material",
      supportedSpans: [small, row, column, square],
      render: MaterialTile,
    },
    {
      slot: "control.tile",
      id: "nothing:bento-tile",
      label: "Bento control",
      designSystem: "nothing",
      supportedSpans: [small, row, column, square],
      render: BentoControl,
    },
  ],
  readout: [
    {
      slot: "readout",
      id: "material:readout",
      label: "Material readout",
      designSystem: "material",
      supportedSpans: all,
      render: MaterialReadout,
    },
    {
      slot: "readout",
      id: "nothing:serif-date",
      label: "Serif date",
      designSystem: "nothing",
      supportedSpans: [small, row, square, wide],
      render: SerifDate,
    },
    {
      slot: "readout",
      id: "nothing:dot-telemetry",
      label: "Dot telemetry",
      designSystem: "nothing",
      supportedSpans: [row, square, wide],
      render: DotTelemetry,
    },
    {
      slot: "readout",
      id: "nothing:photo-sticker",
      label: "Photo or sticker",
      designSystem: "nothing",
      supportedSpans: all,
      render: PhotoSticker,
    },
  ],
  media: [
    {
      slot: "media",
      id: "material:media",
      label: "Material player",
      designSystem: "material",
      supportedSpans: [square, wide, row],
      render: MaterialMedia,
    },
    {
      slot: "media",
      id: "nothing:media-card",
      label: "Vinyl player",
      designSystem: "nothing",
      supportedSpans: [square, wide, row],
      render: MediaCard,
    },
  ],
};
type RegisteredFace = { [S in FaceSlot]: FaceDefinition<S> }[FaceSlot];
const catalog: readonly RegisteredFace[] = Object.values(faces).flat();
export function listFaces<S extends FaceSlot>(slot: S): readonly FaceDefinition<S>[];
export function listFaces(slot?: FaceSlot): readonly RegisteredFace[];
export function listFaces(slot?: FaceSlot): readonly RegisteredFace[] {
  return slot ? faces[slot] : catalog;
}
export function resolveFace<S extends FaceSlot>(
  slot: S,
  requestedId?: string | null,
): FaceDefinition<S> {
  const options: readonly FaceDefinition<S>[] = faces[slot];
  return options.find((face) => face.id === requestedId) ?? faces[slot][0];
}
export function renderFaceSafely<S extends FaceSlot>(
  slot: S,
  requestedId: string | null | undefined,
  props: FacePropsMap[S],
): NativeChild {
  const face = resolveFace(slot, requestedId),
    material: FaceDefinition<S> = faces[slot][0];
  const fallback = () => (face === material ? null : material.render(props));
  // The getter mounts under the boundary so later reactive updates are also isolated.
  return Errored({
    fallback,
    get children() {
      try {
        return face.render(props);
      } catch {
        return fallback();
      }
    },
  });
}
