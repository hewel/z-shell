import {
  createCanvasBuffer,
  createCanvasScene,
  createEffect,
  type CanvasCommandBuffer,
  type CanvasTransform,
} from "@hewel/zgui";
import type { ResolvedPolarity } from "../../appearance/appearance.ts";
import type { ClockTimeV1, Readout } from "../contracts.ts";

type Ink = ResolvedPolarity["canvas"];
const turn = 2 * Math.PI;
const signal = { fill: [215, 25, 33, 255] } as const;

/** Each mounted layer retains its encoder. Only the effect commits to the native scene. */
export function createDrawing(draw: (buffer: CanvasCommandBuffer) => CanvasTransform | void) {
  const scene = createCanvasScene();
  const buffer = createCanvasBuffer();
  createEffect(
    () => {
      buffer.reset();
      const transform = draw(buffer);
      return { commands: buffer.finish(), transform };
    },
    ({ commands, transform }) => scene.update(commands, transform ?? undefined),
  );
  return scene;
}
export function analogAngles(time: Pick<ClockTimeV1, "hours" | "minutes" | "seconds">) {
  return {
    hour: ((time.hours % 12) + time.minutes / 60) * 30,
    minute: time.minutes * 6,
    second: time.seconds * 6,
  };
}
export function drawDial(buf: CanvasCommandBuffer, size: number, ink: Ink) {
  const r = size / 2,
    tick = { fill: ink.mutedInk };
  for (let i = 0; i < 60; i++) {
    const a = (i * turn) / 60;
    buf.circle(
      r + r * 0.92 * Math.sin(a),
      r - r * 0.92 * Math.cos(a),
      r * (i % 5 === 0 ? 0.033 : 0.012),
      tick,
    );
  }
}
// A local, upward-pointing capsule, rotated about its base by the scene matrix.
export function drawHand(
  buf: CanvasCommandBuffer,
  size: number,
  ink: Ink,
  degrees: number,
  hour: boolean,
  weight: number,
): CanvasTransform {
  const r = size / 2,
    width = r * (hour ? 0.19 : 0.125) * weight,
    length = r * (hour ? 0.57 : 0.81);
  buf.roundedRect(-width / 2, -length, width, length + width / 2, width / 2, { fill: ink.ink });
  const a = (degrees * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  return [c, s, -s, c, r, r];
}
export function drawHub(buf: CanvasCommandBuffer, size: number, ink: Ink, second: number) {
  const r = size / 2,
    a = (second * Math.PI) / 180;
  buf.circle(r, r, r * 0.105, { fill: ink.ink });
  buf.circle(r, r, r * 0.036, { fill: ink.surface });
  buf.circle(r + r * 0.92 * Math.sin(a), r - r * 0.92 * Math.cos(a), r * 0.073, signal);
}
export function drawTelemetry(
  buf: CanvasCommandBuffer,
  width: number,
  height: number,
  ink: Ink,
  history: Readout<"telemetry.v1">["history"],
) {
  const cols = Math.min(history.length, Math.max(1, Math.floor(width / 9)));
  if (!cols) return;
  const start = history.length - cols,
    step = width / (cols * 2),
    rows = Math.max(1, Math.floor(height / step)),
    dy = height / rows;
  const radius = Math.min(step, dy) * 0.36,
    cpu = { fill: ink.ink },
    mem = { fill: ink.mutedInk };
  let peak = 0;
  for (let i = start; i < history.length; i++) peak = Math.max(peak, history[i]!.cpu);
  for (let i = 0; i < cols; i++) {
    const sample = history[start + i]!;
    const a = Math.round((sample.cpu * rows) / 100),
      b = Math.round((sample.mem * rows) / 100);
    for (let j = 0; j < rows; j++) {
      const y = height - (j + 0.5) * dy;
      if (j < a) buf.circle((2 * i + 0.5) * step, y, radius, sample.cpu === peak ? signal : cpu);
      if (j < b) buf.circle((2 * i + 1.5) * step, y, radius, mem);
    }
  }
}
export function drawBattery(
  buf: CanvasCommandBuffer,
  size: number,
  ink: Ink,
  percent: number,
  charging: boolean,
) {
  const r = size / 2,
    on = { fill: ink.ink },
    off = { fill: ink.border };
  for (let i = 0; i < 40; i++) {
    const a = (i * turn) / 40;
    buf.circle(
      r + r * 0.91 * Math.sin(a),
      r - r * 0.91 * Math.cos(a),
      r * 0.05,
      i < Math.round(percent * 0.4) ? on : off,
    );
  }
  if (charging) buf.circle(r, r * 1.5, r * 0.085, signal);
}
export function drawVinyl(buf: CanvasCommandBuffer, size: number, ink: Ink) {
  const r = size / 2;
  buf.circle(r, r, r, { fill: ink.ink });
  const groove = { stroke: { color: ink.surface, width: Math.max(0.65, r * 0.026) } };
  for (let i = 4; i <= 9; i++) buf.circle(r, r, (r * i) / 10, groove);
  buf.circle(r, r, r * 0.31, signal);
  buf.circle(r, r, r * 0.075, { fill: ink.surface });
}
export function drawProgress(buf: CanvasCommandBuffer, width: number, ink: Ink, ratio: number) {
  const count = Math.max(1, Math.floor((width - 10) / 6)),
    on = { fill: ink.ink },
    off = { fill: ink.border };
  for (let i = 0; i <= count; i++)
    buf.circle(5 + ((width - 10) * i) / count, 12, 1.75, i / count <= ratio ? on : off);
  buf.circle(5 + (width - 10) * ratio, 12, 4.5, signal);
}
