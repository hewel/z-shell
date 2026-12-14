import { beforeAll, describe, expect } from "bun:test";
import type { PublishedApplication } from "@z-shell/composer";
import {
  makeAudioSink,
  makeAudioTopic,
  makeIdleTopic,
  makeImeTopic,
  makeMediaPlayer,
  makeMediaTopic,
  makeMonitor,
  makeNetworkTopic,
  makeNotification,
  makeNotificationsTopic,
  makeOutput,
  makeOutputsTopic,
  makePowerTopic,
  makeSampleTelemetrySnapshot,
  makeSettings,
  makeWifiAp,
  writePreviewScenario,
} from "./fixture-builder.ts";
import {
  assertMinHitTargets,
  assertPopupChrome,
  assertRoundedBlurStrips,
  blurRegionCoversPoint,
  blurRegionIntersectsRect,
  buildPublishedShell,
  createBlurProfile,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  maxColAlpha,
  maxRowAlpha,
  pixel,
  previewStep,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
} from "./preview-harness.ts";

let published: PublishedApplication;

beforeAll(async () => {
  published = await buildPublishedShell();
}, 60_000);

for (const position of ["top-right", "bottom-right", "top-left", "bottom-left"] as const) {
  for (const material of ["glass", "solid", "binary"] as const) {
    const bottom = position.startsWith("bottom");
    if (position.endsWith("left") && material !== "solid") continue;
    if (bottom && material === "binary") continue;
    previewTest(
      `toast shell stays attached through interrupted ${position} ${material} motion`,
      () => {
        const { workspace, out, cleanup } = createPreviewWorkspace(
          `z-shell-toast-${position}-${material}-`,
        );
        try {
          const surface = "notification-toasts";
          const scale = 1.75;
          const settings = (motion_scheme: "standard" | "expressive" | "reduced") =>
            makeSettings({
              notifications: { position },
              theme: { motion_scheme, backdrop_blur: material !== "solid" },
            });
          const t = createVirtualTimeline();
          t.boot([makeMonitor("dp-1", "DP-1", 1440 * scale, 900 * scale, { scale })]);
          t.capture(surface, "entering", 32);
          t.capture(surface, "closed", 800);
          const pauseAt = t.after(10);
          const toggle = () => t.click(surface, "toast-group-toggle-101");
          toggle();
          t.capture(surface, "opening", 48);
          t.capture(surface, "open", 650);
          toggle();
          t.capture(surface, "closing", 48);
          const tailY = bottom ? 700 : 140;
          t.step({
            id: "tail",
            op: "pointer.click",
            surface,
            position: { x: 180, y: tailY },
            button: "primary",
          });
          t.capture(surface, "settled", 650);
          toggle();
          t.advance("start-open", 64);
          toggle();
          t.capture(surface, "reversing", 48);
          toggle();
          t.capture(surface, "reopening", 48);
          // Interrupt opposite directions so reduced motion must also release the deck gate.
          if (bottom) {
            toggle();
            t.advance("start-close", 32);
          }
          const reduceAt = t.after(5);
          t.capture(surface, bottom ? "reduced-closed" : "reduced-open", 24);
          toggle();
          t.capture(surface, bottom ? "reduced-open" : "reduced-closed", 16);
          const { fixture, scenario } = writePreviewScenario(
            workspace,
            "toast-motion",
            {
              initialTopics: {
                settings: settings(material === "solid" ? "standard" : "expressive"),
                "desktop.notifications": makeNotificationsTopic(
                  [101, 102, 103].map((id) =>
                    makeNotification(id, {
                      app_name: "Chat",
                      summary: `Message ${id}`,
                      body: "Hello",
                    }),
                  ),
                ),
              },
              topicUpdates: [
                { topic: "settings", revision: 2, atMs: reduceAt, data: settings("reduced") },
              ],
              commands: [
                { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseAt },
              ],
            },
            t.steps,
          );
          expectCleanPreview(
            runPreview(published.dist, fixture, scenario, out, {
              profile: createBlurProfile(workspace, { blurShapes: material === "glass" }),
            }),
            10,
            0,
          );
          const capture = (id: string) => readCapture(out, surface, id);
          const entry = capture("entering").image;
          expect(maxColAlpha(entry, 0)).toBeLessThanOrEqual(2);
          expect(maxColAlpha(entry, entry.width - 1)).toBeLessThanOrEqual(2);
          const closed = treeNode(capture("closed").tree, "toast-expanded-scroll").boundsLogical!;
          const open = treeNode(capture("open").tree, "toast-expanded-scroll").boundsLogical!;
          expect(previewStep(out, "tail").result?.inputRegionAccepted).toBe(false);
          for (const id of [
            "closed",
            "opening",
            "open",
            "closing",
            "reversing",
            "reopening",
            "settled",
            "reduced-open",
            "reduced-closed",
          ]) {
            const { tree, frame, image } = capture(id);
            expect(maxColAlpha(image, 0), `${id} left shadow bleed`).toBeLessThanOrEqual(8);
            expect(
              maxColAlpha(image, image.width - 1),
              `${id} right shadow bleed`,
            ).toBeLessThanOrEqual(8);
            expect(maxRowAlpha(image, 0), `${id} top shadow bleed`).toBeLessThanOrEqual(8);
            expect(
              maxRowAlpha(image, image.height - 1),
              `${id} bottom shadow bleed`,
            ).toBeLessThanOrEqual(8);
            expect(image.width).toBe(Math.round(416 * scale));
            expect(image.height).toBe(Math.round(854 * scale));
            const group = treeNode(tree, "toast-group-101").boundsLogical!;
            const head = treeNode(tree, "toast-shell-101").boundsLogical!;
            const deck = ["closed", "settled", "reduced-closed"].includes(id);
            const expanded = ["opening", "open", "reopening", "reduced-open"].includes(id);
            const fullyOpen = id === "open" || id === "reduced-open";
            const scroll = treeNode(tree, "toast-expanded-scroll").boundsLogical!;
            // The bottom header occupies the shadow inset; the head stays pinned above it.
            expect(group.y - scroll.y, id).toBeCloseTo(20, 0);
            if (bottom) expect(Math.abs(head.y + head.height - 816), id).toBeLessThanOrEqual(1);
            else expect(group.y, id).toBeCloseTo(20, 0);
            expect(hasNode(tree, "toast-group-header-101"), id).toBe(expanded);
            for (const part of ["peek", "layer-1", "layer-2"])
              expect(hasNode(tree, `toast-deck-${part}-101`), id).toBe(deck);
            if (deck || fullyOpen) {
              expect(scroll.height, id).toBeCloseTo(deck ? closed.height : open.height, 0);
            } else {
              expect(scroll.height, id).toBeGreaterThan(closed.height);
              expect(scroll.height, id).toBeLessThan(open.height);
            }
            if (id === "closing") {
              expect(tailY).toBeGreaterThan(bottom ? group.y : head.y + head.height);
              expect(tailY).toBeLessThan(bottom ? head.y : scroll.height - 38);
              expect(hasNode(tree, "toast-card-102")).toBe(false);
            }
            const cards = [{ box: head, radius: 22, clipped: false }];
            if (expanded) {
              const header = treeNode(tree, "toast-group-header-101").boundsLogical!;
              cards.push({ box: header, radius: 14, clipped: false });
              const tail = treeNode(tree, "toast-shell-102");
              const rest = tree.nodes.find((node) => node.token === tail.parent)!;
              const clip = tree.nodes.find((node) => node.token === rest.parent)!.boundsLogical!;
              for (const card of [tail, treeNode(tree, "toast-shell-103")]) {
                const box = card.boundsLogical!;
                const height = Math.min(box.height, clip.y + clip.height - box.y);
                if (height > 0)
                  cards.push({
                    box: { ...box, height },
                    radius: 22,
                    clipped: height < box.height - 0.5,
                  });
              }
              if (fullyOpen) expect(cards).toHaveLength(4);
            }
            const alpha = (x: number, y: number) =>
              pixel(image, Math.floor(x * scale), Math.floor(y * scale))[3]!;
            const center = head.x + head.width / 2;
            expect(
              alpha(head.x - 2, head.y + head.height / 2),
              `${id} side shadow`,
            ).toBeGreaterThan(0);
            expect(
              alpha(head.x + head.width + 2, head.y + head.height / 2),
              `${id} side shadow`,
            ).toBeGreaterThan(0);
            const edge = bottom ? group.y : scroll.height - 38;
            expect(alpha(center, edge + (bottom ? -40 : 40)), `${id} detached shadow`).toBe(0);
            if (material === "solid") {
              expect(frame.blurRegion).toBe("none");
              continue;
            }
            const regions = material === "glass" ? frame.blurShapes : frame.blurRegion;
            if (!regions || typeof regions === "string") throw new Error(`${id}: missing blur`);
            let covered = 0;
            for (const { box, radius, clipped } of cards) {
              const inside = (s: { y: number }) => s.y >= box.y - 1 && s.y < box.y + box.height;
              // A reveal shorter than the corner radius is rasterized as strips even on glass.
              if (material === "glass" && box.height >= radius) {
                const shape = frame.blurShapes!.find(inside)!;
                covered++;
                for (const dimension of ["x", "y", "width", "height"] as const)
                  expect(shape[dimension], id).toBeCloseTo(box[dimension], 0);
                expect(shape.cornerExponent).toBeCloseTo(2.83);
                expect(shape.radii).toHaveLength(4);
                shape.radii.forEach((r, i) =>
                  expect(r).toBeCloseTo(clipped && i >= 2 ? 0 : radius),
                );
                continue;
              }
              const own = regions.filter(inside);
              covered += own.length;
              if (box.height < radius) {
                for (let y = Math.ceil(box.y); y < Math.floor(box.y + box.height); y++)
                  expect(blurRegionCoversPoint(own, center, y), id).toBe(true);
                for (const strip of own) {
                  expect(strip.x).toBeGreaterThanOrEqual(box.x);
                  expect(strip.x + strip.width).toBeLessThanOrEqual(box.x + box.width);
                  expect(strip.y + strip.height).toBeLessThanOrEqual(box.y + box.height + 1);
                }
              } else {
                assertRoundedBlurStrips(own, box, clipped ? 0 : radius, id);
                if (clipped) {
                  expect(blurRegionCoversPoint(own, box.x, Math.floor(box.y))).toBe(false);
                  expect(
                    blurRegionCoversPoint(own, center, Math.floor(box.y + box.height) - 1),
                  ).toBe(true);
                }
              }
            }
            expect(covered, `${id}: detached blur`).toBe(regions.length);
          }
        } finally {
          cleanup();
        }
      },
      30_000,
    );
  }
}

previewTest(
  "expanded notification stack grows beyond 760px up to availableHeight without clipping",
  () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-toast-available-height-");
    try {
      const surface = "notification-toasts";
      const popups = Array.from({ length: 9 }, (_, i) =>
        makeNotification(401 + i, {
          app_name: "Workspace",
          summary: `Notification ${i + 1}`,
          body: "System notification delivered.",
        }),
      );
      const t = createVirtualTimeline();
      t.boot([makeMonitor("dp-1", "DP-1", 1440, 1080)]);
      t.advance("settled", 250);
      const pauseAt = t.after(10);
      t.click(surface, "toast-group-toggle-401");
      t.capture(surface, "tall-expanded", 300);
      const { fixture, scenario } = writePreviewScenario(
        workspace,
        "toast-available-height",
        {
          initialTopics: {
            "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 1080)),
            settings: makeSettings({
              notifications: { position: "top-right" },
              theme: { motion_scheme: "reduced" },
            }),
            "desktop.notifications": makeNotificationsTopic(popups),
          },
          commands: [
            { name: "notifications.set-paused", payload: { paused: true }, atMs: pauseAt },
          ],
        },
        t.steps,
      );
      expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 1, 0);
      const { tree, image } = readCapture(out, surface, "tall-expanded");
      const scroll = treeNode(tree, "toast-expanded-scroll").scrollMetrics!;
      const group = treeNode(tree, "toast-group-401").boundsLogical!;
      expectNodes(tree, ["toast-group-header-401", "toast-card-409"]);
      expect(image.width).toBe(416);
      expect(image.height).toBe(1034);
      expect(group.height).toBeGreaterThan(760);
      expect(scroll.overflowY).toBe(false);
      expect(maxColAlpha(image, 0)).toBeLessThanOrEqual(8);
      expect(maxColAlpha(image, image.width - 1)).toBeLessThanOrEqual(8);
      expect(maxRowAlpha(image, 0)).toBeLessThanOrEqual(8);
      expect(maxRowAlpha(image, image.height - 1)).toBeLessThanOrEqual(8);
    } finally {
      cleanup();
    }
  },
  30_000,
);

describe("Wave 2 Track A — popovers, layered toast deck, telemetry, and OSD", () => {
  previewTest(
    "MediaPanel handles 5 sources, mutually exclusive drawers, wheel coalescing, disappearing player, 1 source, and 0 sources",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-a-media-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const fivePlayers = [
          makeMediaPlayer("zen", {
            identity: "Mozilla zen",
            playback_status: "playing",
            metadata: { title: "Wayland Talk", artists: ["Design Lead"], album: "Conf 2026" },
          }),
          makeMediaPlayer("spotify", {
            identity: "Spotify",
            playback_status: "paused",
            metadata: { title: "Feather", artists: ["Nujabes"], album: "Modal Soul" },
          }),
          makeMediaPlayer("jellypilot", {
            identity: "JellyPilot",
            playback_status: "paused",
            metadata: { title: "Midnight City", artists: ["M83"], album: "FLAC" },
          }),
          makeMediaPlayer("helium", {
            identity: "Helium",
            playback_status: "paused",
            metadata: { title: "Compositor Walkthrough", artists: ["niri"] },
          }),
          makeMediaPlayer("chrome", {
            identity: "Chrome",
            playback_status: "stopped",
            metadata: { title: "Design Systems", artists: ["YouTube"] },
          }),
        ];
        const twoSinks = makeAudioTopic(0.68, {
          default_sink: "sink-xm5",
          sinks: [
            makeAudioSink(10, "sink-xm5", "WH-1000XM5 (LDAC)", 0.68),
            makeAudioSink(11, "sink-speakers", "Ryzen HD Audio Speakers", 0.42),
          ],
        });

        const t = createVirtualTimeline();
        t.boot([dp1]);

        const refreshZenAt = t.after(20);
        t.click("bar-dp-1", "bar-media");
        t.capture("panel-media", "media-5-closed", 260);

        // Open sources drawer
        t.click("panel-media", "media-source-toggle");
        t.capture("panel-media", "media-5-sources-open", 260);

        // Switch directly to sinks drawer (mutually exclusive — never both open)
        t.click("panel-media", "media-sink-toggle");
        t.capture("panel-media", "media-5-sinks-open", 260);

        // Switch back to sources drawer and select Spotify
        t.click("panel-media", "media-source-toggle");
        t.advance("reopen-sources", 240);
        const selectSpotifyAt = t.after(10);
        const refreshSpotifyAt = t.after(30);
        t.click("panel-media", "media-source-spotify");
        const spotifySelectedTopicAt = t.after(20);
        t.capture("panel-media", "media-5-spotify-selected", 140);

        // Rapid small touchpad deltas on source pill must coalesce into a single next-player switch
        const wheelNextAt = t.after(10);
        const refreshJellyAt = t.after(20);
        t.wheel("panel-media", "media-source-toggle", 12);
        t.advance("tp-1", 16);
        t.wheel("panel-media", "media-source-toggle", 14);
        t.advance("tp-2", 16);
        t.wheel("panel-media", "media-source-toggle", 14);
        t.advance("tp-3", 16);
        t.wheel("panel-media", "media-source-toggle", 18);
        const jellySelectedTopicAt = t.after(10);
        t.advance("jelly-selected-wait", 180);

        // Disappearing active player reconciliation: remove jellypilot while active -> reconciles to zen
        const disappearedTopicAt = t.after(10);
        const refreshAfterDisappearAt = t.after(20);
        t.capture("panel-media", "media-after-disappear", 140);

        // Backward wheel from index 0 (zen) wraps around to last player (chrome)
        t.advance("wheel-cooldown-wait", 60);
        const wheelWrapBackAt = t.after(10);
        const refreshChromeAt = t.after(20);
        t.wheel("panel-media", "media-source-toggle", -48);
        t.advance("wrap-back-settle", 40);

        // Transition to 1 player (calm pill without switcher chevron or count badge)
        const onePlayerTopicAt = t.after(10);
        const refreshSingleAt = t.after(20);
        t.capture("panel-media", "media-1-source", 220);

        // Transition to 0 players (idle state with usable sink picker)
        const zeroPlayersTopicAt = t.after(10);
        t.capture("panel-media", "media-0-idle", 220);
        t.click("panel-media", "media-sink-toggle");
        t.capture("panel-media", "media-0-sink-open", 240);
        const selectSinkAt = t.after(10);
        t.click("panel-media", "media-sink-11");
        t.advance("sink-click-settle", 40);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-a-media",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "system.audio": twoSinks,
              "desktop.media": makeMediaTopic(fivePlayers, "zen"),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
            },
            topicUpdates: [
              {
                atMs: spotifySelectedTopicAt,
                topic: "desktop.media",
                revision: 2,
                data: makeMediaTopic(fivePlayers, "spotify"),
              },
              {
                atMs: jellySelectedTopicAt,
                topic: "desktop.media",
                revision: 3,
                data: makeMediaTopic(fivePlayers, "jellypilot"),
              },
              {
                atMs: disappearedTopicAt,
                topic: "desktop.media",
                revision: 4,
                data: makeMediaTopic(
                  fivePlayers.filter((p) => p.id !== "jellypilot"),
                  "jellypilot",
                ),
              },
              {
                atMs: onePlayerTopicAt,
                topic: "desktop.media",
                revision: 5,
                data: makeMediaTopic([fivePlayers[1]!], "spotify"),
              },
              {
                atMs: zeroPlayersTopicAt,
                topic: "desktop.media",
                revision: 6,
                data: makeMediaTopic([], null),
              },
            ],
            commands: [
              { name: "media.refresh", payload: { player_id: "zen" }, atMs: refreshZenAt },
              {
                name: "media.select-player",
                payload: { player_id: "spotify" },
                atMs: selectSpotifyAt,
              },
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: refreshSpotifyAt },
              {
                name: "media.select-player",
                payload: { player_id: "jellypilot" },
                atMs: wheelNextAt,
              },
              {
                name: "media.refresh",
                payload: { player_id: "jellypilot" },
                atMs: refreshJellyAt,
              },
              {
                name: "media.refresh",
                payload: { player_id: "zen" },
                atMs: refreshAfterDisappearAt,
              },
              {
                name: "media.select-player",
                payload: { player_id: "chrome" },
                atMs: wheelWrapBackAt,
              },
              { name: "media.refresh", payload: { player_id: "chrome" }, atMs: refreshChromeAt },
              { name: "media.refresh", payload: { player_id: "spotify" }, atMs: refreshSingleAt },
              {
                name: "audio.set-default",
                payload: { kind: "sink", index: 11 },
                atMs: selectSinkAt,
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 8, 0);

        const cap = (id: string) => readCapture(out, "panel-media", id);

        // 5 sources closed: single compact header row with switcher pill, count badge, sink pill
        const closed = cap("media-5-closed");
        assertPopupChrome(closed, "panel-root-media", "media-5-closed", { width: 396 });
        assertMinHitTargets(closed.tree, "media-5-closed");
        expectNodes(closed.tree, [
          "media-source-toggle",
          "media-source-count",
          "media-player-eq-zen",
          "media-sink-toggle",
          "media-progress",
          "media-play-pause",
        ]);
        expect(treeNode(closed.tree, "media-source-count").text).toBe("5");
        expect(hasNode(closed.tree, "media-sources-drawer")).toBe(false);
        expect(hasNode(closed.tree, "media-sink-drawer")).toBe(false);
        // Header stays on a single compact row (source pill & sink pill share the same vertical band)
        const srcBtn = treeNode(closed.tree, "media-source-toggle").boundsLogical!;
        const sinkBtn = treeNode(closed.tree, "media-sink-toggle").boundsLogical!;
        expect(Math.abs(srcBtn.y - sinkBtn.y)).toBeLessThanOrEqual(2);
        expect(srcBtn.x + srcBtn.width).toBeLessThanOrEqual(sinkBtn.x);

        // Sources drawer open: all 5 sources keyed, statuses visible, sink drawer closed
        const sourcesOpen = cap("media-5-sources-open");
        expectNodes(sourcesOpen.tree, [
          "media-sources-drawer",
          "media-source-zen",
          "media-source-spotify",
          "media-source-jellypilot",
          "media-source-helium",
          "media-source-chrome",
        ]);
        expect(hasNode(sourcesOpen.tree, "media-sink-drawer")).toBe(false);
        expect(hasText(sourcesOpen.tree, "Playing")).toBe(true);
        expect(hasText(sourcesOpen.tree, "Paused")).toBe(true);
        expect(hasText(sourcesOpen.tree, "Stopped")).toBe(true);

        // Sinks drawer open: mutually exclusive — sources drawer unmounted
        const sinksOpen = cap("media-5-sinks-open");
        expectNodes(sinksOpen.tree, ["media-sink-drawer", "media-sink-10", "media-sink-11"]);
        expect(hasNode(sinksOpen.tree, "media-sources-drawer")).toBe(false);

        // Spotify selected
        const spotifySelected = cap("media-5-spotify-selected");
        expect(treeNode(spotifySelected.tree, "media-title").text).toBe("Feather");

        // Disappeared active player reconciles cleanly to first remaining playing player (zen)
        const afterDisappear = cap("media-after-disappear");
        expect(treeNode(afterDisappear.tree, "media-title").text).toBe("Wayland Talk");
        expect(treeNode(afterDisappear.tree, "media-source-count").text).toBe("4");

        // 1 source: calm pill without switcher chevron or count badge
        const single = cap("media-1-source");
        expectNodes(single.tree, ["media-player-spotify", "media-player-eq-spotify"]);
        expect(hasNode(single.tree, "media-source-toggle")).toBe(false);
        expect(hasNode(single.tree, "media-source-count")).toBe(false);
        expect(hasNode(single.tree, "media-sources-drawer")).toBe(false);

        // 0 sources: idle state + usable sink drawer
        const idle = cap("media-0-idle");
        expectNodes(idle.tree, ["media-idle-title", "media-idle-empty", "media-sink-toggle"]);
        expect(hasText(idle.tree, "Nothing playing")).toBe(true);
        const idleSink = cap("media-0-sink-open");
        expectNodes(idleSink.tree, ["media-sink-drawer", "media-sink-10", "media-sink-11"]);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "NotificationToasts renders full-height layered 2/3-card decks for top & bottom anchors, separated expanded groups, and urgency-2 critical cards",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-a-toasts-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const popups = [
          makeNotification(101, {
            app_name: "Discord",
            summary: "QuickFlash (#mobile)",
            body: "Unified visual language across panels and alerts.",
          }),
          makeNotification(102, {
            app_name: "Discord",
            summary: "mika (#design)",
            body: "Tabler 2px stroke audit merged.",
          }),
          makeNotification(103, {
            app_name: "Discord",
            summary: "kai (#wayland)",
            body: "Layer-shell blur shape patch merged.",
          }),
          makeNotification(201, {
            app_name: "Build",
            summary: "CI passed",
            body: "All checks green on main.",
          }),
          makeNotification(202, {
            app_name: "Build",
            summary: "Artifact uploaded",
            body: "Release bundle ready.",
          }),
          makeNotification(301, {
            app_name: "Power",
            summary: "Battery critically low (5%)",
            body: "Connect a charger soon.",
            urgency: 2,
            actions: [
              { key: "saver", label: "Power saver" },
              { key: "later", label: "Later" },
            ],
          }),
        ];

        const t = createVirtualTimeline();
        t.boot([dp1]);
        t.capture("notification-toasts", "top-collapsed", 260);

        // Expand 3-card group via the narrow deck peek hit strip
        const pauseOnExpandAt = t.after(10);
        t.click("notification-toasts", "toast-deck-peek-101");
        t.capture("notification-toasts", "top-expanded", 260);

        // Re-collapse via the group header
        t.click("notification-toasts", "toast-group-toggle-101");
        t.advance("recollapse-wait", 220);

        // Switch notification anchor to bottom-right to verify mirrored upward deck reveal
        const bottomSettingsAt = t.after(10);
        t.capture("notification-toasts", "bottom-collapsed", 260);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-a-toasts",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "desktop.notifications": makeNotificationsTopic(popups),
              settings: makeSettings({
                theme: { backdrop_blur: true, motion_scheme: "reduced" },
                notifications: { position: "top-right", show_over_fullscreen: "none" },
              }),
            },
            topicUpdates: [
              {
                atMs: bottomSettingsAt,
                topic: "settings",
                revision: 2,
                data: makeSettings({
                  theme: { backdrop_blur: true, motion_scheme: "reduced" },
                  notifications: { position: "bottom-right", show_over_fullscreen: "none" },
                }),
              },
            ],
            commands: [
              {
                name: "notifications.set-paused",
                payload: { paused: true },
                atMs: pauseOnExpandAt,
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);

        // Top-anchored collapsed stream: 3-card deck, 2-card deck, and urgency=2 critical card
        const topCol = readCapture(out, "notification-toasts", "top-collapsed");
        assertMinHitTargets(topCol.tree, "top-collapsed");
        expectNodes(topCol.tree, [
          "toast-card-101",
          "toast-deck-layer-1-101",
          "toast-deck-layer-2-101",
          "toast-deck-peek-101",
          "toast-card-201",
          "toast-deck-layer-1-201",
          "toast-deck-peek-201",
          "toast-card-301",
          "toast-critical-tag-301",
        ]);
        expect(hasNode(topCol.tree, "toast-deck-layer-2-201")).toBe(false);
        expect(hasNode(topCol.tree, "toast-deck-layer-1-301")).toBe(false);
        expect(hasNode(topCol.tree, "toast-card-102")).toBe(false);
        for (const [id, count] of [
          [101, "3"],
          [201, "2"],
        ] as const) {
          const badge = treeNode(topCol.tree, `toast-group-count-${id}`);
          expect(badge.text).toBe(count);
          const icon = treeNode(topCol.tree, `toast-leading-${id}`).boundsLogical!;
          const corner = badge.boundsLogical!;
          expect(corner.x).toBeWithin(icon.x + icon.width / 2, icon.x + icon.width);
          expect(corner.x + corner.width).toBeGreaterThan(icon.x + icon.width);
          expect(corner.y).toBeLessThan(icon.y);
          expect(corner.y + corner.height).toBeGreaterThan(icon.y);
        }
        expect(treeNode(topCol.tree, "toast-critical-tag-301").text).toBe("· Critical");

        // Full-height layered card geometry (11px/22px horizontal insets, 6px/12px downward offset)
        const head3 = treeNode(topCol.tree, "toast-shell-101").boundsLogical!;
        const mid3 = treeNode(topCol.tree, "toast-deck-layer-1-101").boundsLogical!;
        const back3 = treeNode(topCol.tree, "toast-deck-layer-2-101").boundsLogical!;
        const peek3 = treeNode(topCol.tree, "toast-deck-peek-101").boundsLogical!;
        expect(mid3.height).toBeCloseTo(head3.height, 0);
        expect(back3.height).toBeCloseTo(head3.height, 0);
        expect(mid3.x - head3.x).toBeCloseTo(11, 0);
        expect(head3.width - mid3.width).toBeCloseTo(22, 0);
        expect(mid3.y - head3.y).toBeCloseTo(6, 0);
        expect(back3.x - head3.x).toBeCloseTo(22, 0);
        expect(head3.width - back3.width).toBeCloseTo(44, 0);
        expect(back3.y - head3.y).toBeCloseTo(12, 0);

        // Flow reservation & non-overlapping peek hit strip outside blurRegion
        expect(peek3.height).toBeCloseTo(12, 0);
        expect(peek3.y).toBeGreaterThanOrEqual(head3.y + head3.height - 1);
        expect(
          blurRegionCoversPoint(
            topCol.frame.blurRegion,
            head3.x + head3.width / 2,
            head3.y + head3.height / 2,
          ),
        ).toBe(true);
        expect(
          blurRegionIntersectsRect(topCol.frame.blurRegion, {
            x: peek3.x,
            y: peek3.y + 1,
            width: peek3.width,
            height: Math.max(1, peek3.height),
          }),
        ).toBe(false);

        // 2-card group reserves 6px and backing card matches head height exactly
        const head2 = treeNode(topCol.tree, "toast-shell-201").boundsLogical!;
        const mid2 = treeNode(topCol.tree, "toast-deck-layer-1-201").boundsLogical!;
        const peek2 = treeNode(topCol.tree, "toast-deck-peek-201").boundsLogical!;
        expect(mid2.height).toBeCloseTo(head2.height, 0);
        expect(mid2.y - head2.y).toBeCloseTo(6, 0);
        expect(peek2.height).toBeCloseTo(6, 0);
        expect(peek2.y).toBeGreaterThanOrEqual(head2.y + head2.height - 1);

        // True 24px circular dismiss button
        const dismissBtn = treeNode(topCol.tree, "toast-dismiss-101").boundsLogical!;
        expect(dismissBtn.width).toBeCloseTo(24, 0);
        expect(dismissBtn.height).toBeCloseTo(24, 0);

        // Each message has its own rounded shell below the group header.
        const topExp = readCapture(out, "notification-toasts", "top-expanded");
        expectNodes(topExp.tree, [
          "toast-card-101",
          "toast-card-102",
          "toast-card-103",
          "toast-critical-tag-301",
          "toast-action-301-saver",
          "toast-action-301-later",
        ]);
        expect(hasNode(topExp.tree, "toast-group-count-101")).toBe(false);
        expect(hasNode(topExp.tree, "toast-deck-layer-1-101")).toBe(false);
        expect(hasNode(topExp.tree, "toast-deck-layer-2-101")).toBe(false);
        expect(hasNode(topExp.tree, "toast-deck-peek-101")).toBe(false);
        const expGroup = treeNode(topExp.tree, "toast-group-101").boundsLogical!;
        const header = treeNode(topExp.tree, "toast-group-header-101").boundsLogical!;
        expect(header.y).toBeCloseTo(expGroup.y, 0);
        let previous = header;
        for (const id of [101, 102, 103]) {
          const card = treeNode(topExp.tree, `toast-shell-${id}`).boundsLogical!;
          expect(card.y - previous.y - previous.height).toBeCloseTo(id === 101 ? 6 : 8, 0);
          previous = card;
        }

        // Bottom-anchored collapsed stream mirrors deck layers upward
        const botCol = readCapture(out, "notification-toasts", "bottom-collapsed");
        const bHead = treeNode(botCol.tree, "toast-shell-101").boundsLogical!;
        const bMid = treeNode(botCol.tree, "toast-deck-layer-1-101").boundsLogical!;
        const bBack = treeNode(botCol.tree, "toast-deck-layer-2-101").boundsLogical!;
        const bPeek = treeNode(botCol.tree, "toast-deck-peek-101").boundsLogical!;
        expect(bHead.y - bMid.y).toBeCloseTo(6, 0);
        expect(bHead.y - bBack.y).toBeCloseTo(12, 0);
        expect(bPeek.y + bPeek.height).toBeLessThanOrEqual(bHead.y + 1);
        const bHead2 = treeNode(botCol.tree, "toast-shell-201").boundsLogical!;
        const bMid2 = treeNode(botCol.tree, "toast-deck-layer-1-201").boundsLogical!;
        expect(bMid2.height).toBeCloseTo(bHead2.height, 0);
        expect(bHead2.y - bMid2.y).toBeCloseTo(6, 0);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "SystemMonitorPanel renders icon-first telemetry with binary GiB, actual cadence, and stable 2x2 matrix under missing sensors",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-a-sysmon-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const fullTelemetry = {
          ...makeSampleTelemetrySnapshot(),
          poll_interval_ms: 2000,
          memory: {
            total_bytes: 32 * 1024 ** 3,
            used_bytes: Math.round(11.4 * 1024 ** 3),
            available_bytes: Math.round(20.6 * 1024 ** 3),
            cached_bytes: Math.round(5.1 * 1024 ** 3),
            buffers_bytes: 0,
            reclaimable_bytes: 0,
          },
          swap: {
            total_bytes: 8 * 1024 ** 3,
            used_bytes: Math.round(0.4 * 1024 ** 3),
          },
        };
        const missingSensorsTelemetry = {
          cpu_usage_percent: 18,
          memory: {
            total_bytes: 16 * 1024 ** 3,
            used_bytes: 4 * 1024 ** 3,
            available_bytes: 12 * 1024 ** 3,
          },
          temperatures: [],
          poll_interval_ms: null,
          cpu: { core_count: 8, frequency_mhz: null, load_average: null, uptime_seconds: null },
          swap: null,
          gpus: [],
          network: null,
          storage: null,
          sensors: [],
          history: null,
        };

        const t = createVirtualTimeline();
        t.boot([dp1]);
        t.click("bar-dp-1", "bar-sysmon");
        t.capture("panel-system-monitor", "sysmon-full", 240);

        const noCpuAt = t.after(20);
        t.capture("panel-system-monitor", "sysmon-no-cpu", 160);
        const missingSensorsAt = t.after(20);
        t.capture("panel-system-monitor", "sysmon-missing", 160);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-a-sysmon",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "system.telemetry": fullTelemetry,
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
            },
            topicUpdates: [
              {
                atMs: noCpuAt,
                topic: "system.telemetry",
                revision: 2,
                data: {
                  ...missingSensorsTelemetry,
                  sensors: [
                    {
                      label: "NVMe",
                      category: "nvme",
                      source: "nvme",
                      temperature_millicelsius: 38_000,
                    },
                  ],
                },
              },
              {
                atMs: missingSensorsAt,
                topic: "system.telemetry",
                revision: 3,
                data: missingSensorsTelemetry,
              },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);

        const full = readCapture(out, "panel-system-monitor", "sysmon-full");
        assertPopupChrome(full, "panel-root-system-monitor", "sysmon-full", { width: 396 });
        expectNodes(full.tree, [
          "sysmon-header-load",
          "sysmon-header-uptime",
          "sysmon-poll-pill",
          "sysmon-popout",
          "sysmon-cpu-cores",
          "sysmon-cpu-freq",
          "sysmon-cpu-temp",
          "sysmon-memory-ratio",
          "sysmon-memory-swap",
          "sysmon-tile-gpu",
          "sysmon-tile-thermal",
          "sysmon-tile-network",
          "sysmon-tile-disk",
        ]);
        // Cadence comes from live poll_interval_ms (2000ms -> 2s), never hardcoded 1s
        expect(hasText(full.tree, "2s")).toBe(true);
        // Binary GiB on BOTH used and total
        expect(hasText(full.tree, "11.4 / 32.0 GiB")).toBe(true);
        expect(hasText(full.tree, "0.4 / 8.0 GiB")).toBe(true);
        // Accessible names on icon-only chips
        expect(treeNode(full.tree, "sysmon-header-load").name).toContain("load");
        expect(treeNode(full.tree, "sysmon-header-uptime").name).toContain("uptime");

        // Stable 2x2 Hardware Matrix positions
        const assert2x2Grid = (tree: ReturnType<typeof readCapture>["tree"]) => {
          const gpu = treeNode(tree, "sysmon-tile-gpu").boundsLogical!;
          const thermal = treeNode(tree, "sysmon-tile-thermal").boundsLogical!;
          const net = treeNode(tree, "sysmon-tile-network").boundsLogical!;
          const disk = treeNode(tree, "sysmon-tile-disk").boundsLogical!;
          expect(Math.abs(gpu.y - thermal.y)).toBeLessThanOrEqual(2);
          expect(gpu.x).toBeLessThan(thermal.x);
          expect(Math.abs(net.y - disk.y)).toBeLessThanOrEqual(2);
          expect(net.x).toBeLessThan(disk.x);
          expect(net.y).toBeGreaterThan(gpu.y);
          expect(disk.y).toBeGreaterThan(thermal.y);
        };
        assert2x2Grid(full.tree);
        const readings = full.tree.nodes.filter((node) => node.kind === "text");
        for (const reading of ["52°", "46°", "11.4"]) {
          expect(readings.filter((node) => node.text?.includes(reading))).toHaveLength(1);
        }
        expect(hasText(full.tree, "NVMe") && hasText(full.tree, "Battery")).toBe(true);

        const noCpu = readCapture(out, "panel-system-monitor", "sysmon-no-cpu");
        expect(treeNode(noCpu.tree, "sysmon-cpu-temp").name).toBe("CPU temperature —");
        expect(treeNode(noCpu.tree, "sysmon-thermal-value").text).toBe("38°C");

        // Missing sensors: no poll pill, tiles stay in fixed 2x2 slots, unavailable values show "—"
        const missing = readCapture(out, "panel-system-monitor", "sysmon-missing");
        expect(hasNode(missing.tree, "sysmon-poll-pill")).toBe(false);
        assert2x2Grid(missing.tree);
        expect(treeNode(missing.tree, "sysmon-gpu-value").text).toBe("—");
        expect(treeNode(missing.tree, "sysmon-thermal-value").text).toBe("—");
        expect(treeNode(missing.tree, "sysmon-net-rx").text).toBe("—");
        expect(treeNode(missing.tree, "sysmon-disk-read").text).toBe("—");
        expect(hasText(missing.tree, "4.0 / 16.0 GiB")).toBe(true);
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "Quick Settings keeps distinct battery and Bluetooth information without repeating labels",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-qs-detail-");
      try {
        const surface = "panel-quick-settings";
        const adapter = "/org/bluez/hci0";
        const devices = [
          { name: "Headphones", paired: true, connected: true, battery: 70 },
          { name: "Speaker", paired: true, connected: false, battery: null },
          { name: "Keyboard", paired: false, connected: false, battery: null },
        ].map((device, index) => ({
          ...device,
          path: `${adapter}/dev_${index}`,
          adapter,
          address: `00:11:22:33:44:0${index}`,
          icon: null,
          trusted: device.paired,
        }));
        const power = makePowerTopic();
        const t = createVirtualTimeline();
        t.boot([makeMonitor("dp-1", "DP-1", 1440, 900)]);
        t.click("bar-dp-1", "bar-quick-settings");
        t.capture(surface, "battery-with-details", 260);
        const noEstimateAt = t.after(15);
        t.capture(surface, "battery-without-details", 100);
        t.click(surface, "qs-open-bluetooth");
        t.capture(surface, "bluetooth-devices", 260);
        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-qs-detail",
          {
            initialTopics: {
              "system.power": power,
              "system.bluetooth": {
                available: true,
                adapters: [{ path: adapter, powered: true, discovering: false }],
                devices,
              },
            },
            topicUpdates: [
              {
                topic: "system.power",
                atMs: noEstimateAt,
                revision: 2,
                data: makePowerTopic({
                  battery: {
                    ...power.battery,
                    time_to_empty_seconds: null,
                    energy_rate_watts: null,
                  },
                }),
              },
            ],
          },
          t.steps,
        );
        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);
        const batteryDetail = readCapture(out, surface, "battery-with-details").tree;
        expect(treeNode(batteryDetail, "qs-battery-detail").text).toBe("4h 10m remaining · 12.0 W");
        const batteryOnly = readCapture(out, surface, "battery-without-details").tree;
        expect(hasText(batteryOnly, "Discharging")).toBe(true);
        expect(hasNode(batteryOnly, "qs-battery-detail")).toBe(false);

        const bluetooth = readCapture(out, surface, "bluetooth-devices").tree;
        for (const device of devices) expectNodes(bluetooth, [`bt-dev-${device.address}`]);
        for (const text of ["Connected", "70%", "Connect", "Pair", "Remove"]) {
          expect(hasText(bluetooth, text)).toBe(true);
        }
        expect(bluetooth.nodes.some((node) => node.name === "Disconnect")).toBe(true);
        for (const text of ["Click to connect", "Click to pair"]) {
          expect(hasText(bluetooth, text)).toBe(false);
        }
      } finally {
        cleanup();
      }
    },
    30_000,
  );

  previewTest(
    "OsdOverlay renders distinct Muted/Volume/Brightness/IME modes, Idle Fade Warning legibility, and QuickSettings drawer/network polish",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-preview-track-a-osd-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const t = createVirtualTimeline();
        t.boot([dp1]);

        // 1. Live audio mute -> distinct Muted presentation (no percentage slider)
        const muteAt = t.after(20);
        t.capture("osd-overlay", "osd-muted", 120);

        // 2. Live audio unmute + volume change -> percentage slider restored
        const unmuteAt = t.after(20);
        t.capture("osd-overlay", "osd-volume", 120);

        // 3. Live brightness change -> percentage slider
        const brightnessAt = t.after(20);
        t.capture("osd-overlay", "osd-brightness", 120);

        // 4. Live IME change -> IME label
        const imeAt = t.after(20);
        t.capture("osd-overlay", "osd-ime", 120);

        // 5. Idle fade warning with multi-rule label & cancellation guidance
        const idleWarnAt = t.after(20);
        t.capture("idle-fade-dp-1", "idle-warning", 120);

        // Repeat same token 2s later: countdown must continue (not restart back to 12s)
        t.advance("idle-tick-2s", 2_000);
        const idleRepeatTokenAt = t.after(10);
        t.capture("idle-fade-dp-1", "idle-warning-continued", 120);

        // Clear idle warning & inspect Quick Settings Power Profile drawer + Network Wired/VPN page
        const idleClearAt = t.after(20);
        t.click("bar-dp-1", "bar-quick-settings");
        t.advance("qs-open-wait", 220);
        t.click("panel-quick-settings", "qs-open-profile");
        t.capture("panel-quick-settings", "qs-profile-drawer", 220);

        const setPerfAt = t.after(10);
        t.click("panel-quick-settings", "qs-profile-option-performance");
        t.advance("qs-profile-settle", 40);

        t.click("panel-quick-settings", "qs-open-wifi");
        t.capture("panel-quick-settings", "qs-network-subpage", 240);

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-track-a-osd",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              "system.audio": makeAudioTopic(0.68),
              "system.brightness": {
                available: true,
                devices: [
                  {
                    device: "intel_backlight",
                    subsystem: "backlight",
                    brightness: 50,
                    max_brightness: 100,
                    controllable: true,
                  },
                ],
              },
              "desktop.ime": makeImeTopic({
                switch_osd: true,
                active_im: { unique_name: "keyboard-us", label: "English (US)", short_label: "EN" },
                input_methods: [
                  { unique_name: "keyboard-us", label: "English (US)", short_label: "EN" },
                  { unique_name: "rime", label: "Rime", short_label: "中" },
                ],
              }),
              "system.power": makePowerTopic(),
              "system.network": makeNetworkTopic({
                activeSsid: "HomeNet-5G",
                activeApId: "ap-home",
                aps: [
                  makeWifiAp("ap-home", "HomeNet-5G", { active: true, strength: 88 }),
                  makeWifiAp("ap-lab", "Shoji-Lab", { security: "wpa_psk", strength: 76 }),
                ],
                ethernet: [
                  {
                    id: "eth-0",
                    interface: "enp4s0",
                    carrier: true,
                    speed_mbps: 1000,
                    ipv4: "192.168.1.42",
                    active_connection: { id: "conn-eth", name: "enp4s0", profile_id: "prof-eth" },
                    available_profiles: [{ id: "prof-eth", name: "Wired", kind: "ethernet" }],
                  },
                ],
                vpn: [],
                vpn_profiles: [{ id: "wg-tokyo", name: "wg-tokyo", kind: "wireguard" }],
              }),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
            },
            topicUpdates: [
              {
                atMs: muteAt,
                topic: "system.audio",
                revision: 2,
                data: makeAudioTopic(0.68, {
                  sinks: [makeAudioSink(7, "sink-1", "Speakers", 0.68, { muted: true })],
                }),
              },
              {
                atMs: unmuteAt,
                topic: "system.audio",
                revision: 3,
                data: makeAudioTopic(0.72, {
                  sinks: [makeAudioSink(7, "sink-1", "Speakers", 0.72, { muted: false })],
                }),
              },
              {
                atMs: brightnessAt,
                topic: "system.brightness",
                revision: 2,
                data: {
                  available: true,
                  devices: [
                    {
                      device: "intel_backlight",
                      subsystem: "backlight",
                      brightness: 64,
                      max_brightness: 100,
                      controllable: true,
                    },
                  ],
                },
              },
              {
                atMs: imeAt,
                topic: "desktop.ime",
                revision: 2,
                data: makeImeTopic({
                  switch_osd: true,
                  active_im: { unique_name: "rime", label: "Rime", short_label: "中" },
                  input_methods: [
                    { unique_name: "keyboard-us", label: "English (US)", short_label: "EN" },
                    { unique_name: "rime", label: "Rime", short_label: "中" },
                  ],
                }),
              },
              {
                atMs: idleWarnAt,
                topic: "session.idle",
                revision: 2,
                data: makeIdleTopic({
                  warning: { token: 42, fade_seconds: 12, rules: ["Lock", "Screen off"] },
                }),
              },
              {
                atMs: idleRepeatTokenAt,
                topic: "session.idle",
                revision: 3,
                data: makeIdleTopic({
                  caffeine: false,
                  warning: { token: 42, fade_seconds: 12, rules: ["Lock", "Screen off"] },
                }),
              },
              {
                atMs: idleClearAt,
                topic: "session.idle",
                revision: 4,
                data: makeIdleTopic({ warning: null }),
              },
            ],
            commands: [
              { name: "power.set-profile", payload: { profile: "performance" }, atMs: setPerfAt },
            ],
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 8, 0);

        // 1. Muted OSD: distinct Muted text, no percentage slider
        const mutedCap = readCapture(out, "osd-overlay", "osd-muted");
        expect(treeNode(mutedCap.tree, "osd-muted-label").text).toBe("Muted");
        expect(hasNode(mutedCap.tree, "osd-value")).toBe(false);

        // 2. Volume OSD: percentage restored, Muted gone
        const volCap = readCapture(out, "osd-overlay", "osd-volume");
        expect(treeNode(volCap.tree, "osd-value").text).toBe("72%");
        expect(hasNode(volCap.tree, "osd-muted-label")).toBe(false);

        // 3. Brightness OSD
        const brightCap = readCapture(out, "osd-overlay", "osd-brightness");
        expect(treeNode(brightCap.tree, "osd-value").text).toBe("64%");

        // 4. IME OSD
        const imeCap = readCapture(out, "osd-overlay", "osd-ime");
        expect(treeNode(imeCap.tree, "osd-label").text).toBe("Rime");
        expect(hasText(imeCap.tree, "Input method")).toBe(true);

        // 5. Idle warning: separate scrim & legible card, rule name, hint, non-restarting countdown
        const idleCap = readCapture(out, "idle-fade-dp-1", "idle-warning");
        expect(idleCap.frame.layer?.namespace).toBe("z-shell-backdrop");
        expect(idleCap.frame.layer?.keyboard).toBe("none");
        expect(treeNode(idleCap.tree, "idle-warning-rules-dp-1").text).toBe("Lock + Screen off");
        expect(treeNode(idleCap.tree, "idle-warning-seconds-dp-1").text).toBe("12s");
        expect(treeNode(idleCap.tree, "idle-warning-hint-dp-1").text).toBe(
          "Move pointer or press any key to cancel",
        );
        const scrimAlpha = pixel(idleCap.image, 0, 0)[3]!;
        expect(scrimAlpha).toBeGreaterThan(0);
        expect(scrimAlpha).toBeLessThan(255);
        const cardBounds = treeNode(idleCap.tree, "idle-warning-dp-1").boundsDevice!;
        expect(
          pixel(
            idleCap.image,
            Math.round(cardBounds.x + 8),
            Math.round(cardBounds.y + cardBounds.height / 2),
          )[3]!,
        ).toBeGreaterThan(scrimAlpha);

        const idleContinued = readCapture(out, "idle-fade-dp-1", "idle-warning-continued");
        expect(treeNode(idleContinued.tree, "idle-warning-seconds-dp-1").text).toBe("10s");

        // 6. QuickSettings Power Profile drawer & Network subpage polish
        const qsProfile = readCapture(out, "panel-quick-settings", "qs-profile-drawer");
        expectNodes(qsProfile.tree, [
          "qs-profile-menu",
          "qs-profile-option-performance",
          "qs-profile-option-balanced",
          "qs-profile-option-power-saver",
        ]);
        const qsNet = readCapture(out, "panel-quick-settings", "qs-network-subpage");
        expectNodes(qsNet.tree, [
          "qs-page-wifi",
          "net-eth-enp4s0",
          "net-eth-disconnect-enp4s0",
          "net-vpn-profile-wg-tokyo",
          "wifi-ap-Shoji-Lab",
        ]);
        expect(hasText(qsNet.tree, "1000 Mb/s · 192.168.1.42")).toBe(true);
        expect(hasText(qsNet.tree, "WireGuard · Saved profile")).toBe(true);
      } finally {
        cleanup();
      }
    },
    30_000,
  );
});
