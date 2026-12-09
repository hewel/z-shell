import { afterAll, beforeAll, describe, expect } from "bun:test";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildShellApplication } from "@z-shell/composer";
import {
  buildShellPreviewFixture,
  makeBlobHandle,
  makeMonitor,
  makeNotification,
  makeSolidPngBytes,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  pixel,
  previewAvailable,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

const PREVIEW_ASSET = "assets/preview-media-blue.png";
const bluePngBytes = Buffer.from(makeSolidPngBytes(320, 180, 28, 124, 240));

let stagedDist = "";
let cleanStage: (() => void) | undefined;

describe("apps/shell binary media socket preview", () => {
  beforeAll(async () => {
    if (!previewAvailable) return;
    const { workspace, cleanup } = createPreviewWorkspace("z-shell-media-socket-stage-");
    cleanStage = cleanup;
    const staged = join(workspace, "shell");
    mkdirSync(staged);
    for (const entry of ["package.json", "tsconfig.json", "assets", "src", "preview"]) {
      cpSync(join(shellDir, entry), join(staged, entry), { recursive: true });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(staged, "node_modules"), "dir");
    writeFileSync(join(staged, PREVIEW_ASSET), bluePngBytes);

    const published = await buildShellApplication({ app: "shell", appDirectory: staged });
    expect(published.manifest.assets).toContain(PREVIEW_ASSET);
    expect(published.manifest.capabilities?.unixSockets).toContain(
      "$XDG_RUNTIME_DIR/z-shell/media-${WAYLAND_DISPLAY}.sock",
    );
    stagedDist = published.dist;
  }, 30_000);

  afterAll(() => cleanStage?.());

  previewTest(
    "fetches notification attachment over length-framed media socket (0x00/0x01) with zero host fetch-blob traffic and zero leaked handles",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-media-socket-run-");
      try {
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1280, 720)]);
        t.click("bar-dp-1", "bar-clock");
        t.advance("open-calendar", 150);
        const notifAt = t.after(10);
        const metaAt = t.after(30);
        const imageAt = t.after(31);
        t.capture("panel-calendar", "cal-media-0x01", 250);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "media-socket-0x01",
          {
            topicUpdates: [
              {
                topic: "desktop.notifications",
                atMs: notifAt,
                revision: 2,
                data: {
                  available: true,
                  dnd: false,
                  paused: false,
                  locked: "unlocked",
                  unread_count: 1,
                  history_count: 1,
                  popups: [],
                  history: [
                    makeNotification(301, {
                      app_name: "Screenshot",
                      summary: "Binary media frame",
                      body: "Delivered over media-wayland-1.sock",
                      attachment: makeBlobHandle("media-preview-shot", bluePngBytes.length, {
                        width: 320,
                        height: 180,
                      }),
                    }),
                  ],
                },
              },
            ],
            mediaSocket: {
              ticket: "preview-media-ticket-1",
              helloAtMs: 5,
              send: [
                JSON.stringify({
                  type: "fetch",
                  id: 1,
                  domain: "notifications",
                  token: "media-preview-shot",
                }),
              ],
              events: [
                {
                  kind: "message",
                  atMs: metaAt,
                  text: JSON.stringify({
                    type: "image",
                    id: 1,
                    mime: "image/png",
                    byte_len: bluePngBytes.length,
                  }),
                },
                {
                  kind: "image",
                  atMs: imageAt,
                  asset: PREVIEW_ASSET,
                },
              ],
            },
          },
          t.steps,
        );

        // Sanity-check that host socket expects zero legacy notifications.fetch-blob sends.
        const built = buildShellPreviewFixture({
          mediaSocket: { ticket: "preview-media-ticket-1" },
        });
        expect(
          built.services.sockets[1]?.send.some((s) => s.includes("notifications.fetch-blob")),
        ).toBe(false);

        expectCleanPreview(runPreview(stagedDist, fixture, scenario, out), 1, 0);

        const cap = readCapture(out, "panel-calendar", "cal-media-0x01");
        const previewBounds = treeNode(cap.tree, "cal-notif-preview-301").boundsDevice!;
        expect(Math.round(previewBounds.height)).toBe(104);
        const sample = pixel(
          cap.image,
          Math.round(previewBounds.x + previewBounds.width / 2),
          Math.round(previewBounds.y + previewBounds.height / 2),
        );
        // Bright blue PNG (28, 124, 240) rendered via zgui-host's 0x01 SocketEncoded path.
        expect(sample[2]).toBeGreaterThan(180);
        expect(sample[0]).toBeLessThan(80);
      } finally {
        cleanup();
      }
    },
  );
});
