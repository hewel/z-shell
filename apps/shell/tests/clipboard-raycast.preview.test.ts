import { beforeAll, describe, expect } from "bun:test";
import type { PublishedApplication } from "@z-shell/composer";
import {
  makeBlobHandle,
  makeMonitor,
  makeOutput,
  makeOutputsTopic,
  makeSettings,
  makeTinyPngBytes,
  writePreviewScenario,
  type FixtureCommandExpectation,
  type FixtureTopicUpdate,
} from "./fixture-builder.ts";
import {
  assertMinHitTargets,
  buildPublishedShell,
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  expectNodes,
  hasNode,
  hasText,
  previewTest,
  readCapture,
  runPreview,
  treeNode,
} from "./preview-harness.ts";

let published: PublishedApplication;

beforeAll(async () => {
  published = await buildPublishedShell();
}, 60_000);

describe("Raycast ClipboardOverlay headless preview", () => {
  previewTest(
    "renders 760x520 split-pane preview, Information table, Type Dropdown, Ctrl+K Action Panel, QR sub-view, and Incognito state",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-raycast-clipboard-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const nowMs = Date.now();
        const codeEntry = {
          id: 201,
          kind: "text",
          content_type: "code",
          mime: "text/plain;charset=utf-8",
          preview: "pub fn decode_snapshot(bytes: &[u8]) {}",
          title: "Snapshot decoder",
          pinned: true,
          tag: "blue",
          copied_at_ms: nowMs - 60_000,
          source_app_id: "ghostty",
          byte_len: 52,
          language_hint: "rust",
        };
        const colorEntry = {
          id: 202,
          kind: "text",
          content_type: "color",
          mime: "text/plain;charset=utf-8",
          preview: "#2f81f7",
          pinned: false,
          copied_at_ms: nowMs - 30_000,
          source_app_id: "firefox",
          byte_len: 7,
          color_hex: "#2f81f7",
        };
        const filesEntry = {
          id: 203,
          kind: "files",
          content_type: "files",
          mime: "x-special/gnome-copied-files",
          preview: "2 files · notes.md",
          pinned: false,
          copied_at_ms: nowMs - 10_000,
          source_app_id: "org.gnome.Nautilus",
          byte_len: 64,
          file_count: 2,
        };
        const imageEntry = {
          id: 204,
          kind: "image",
          content_type: "image",
          mime: "image/png",
          preview: "",
          pinned: false,
          copied_at_ms: nowMs - 5_000,
          byte_len: 70,
          dimensions: { width: 1, height: 1 },
          thumb_media: makeBlobHandle("clip-thumb-204", 70),
          media: makeBlobHandle("clip-preview-204", 70),
        };

        const codeDetail = {
          summary: codeEntry,
          text: "pub fn decode_snapshot(bytes: &[u8]) {\n  let x = 42;\n}",
          text_truncated: false,
          code: { language_hint: "rust", char_count: 52, line_count: 3 },
          text_info: { char_count: 52, word_count: 9, line_count: 3 },
        };
        const colorDetail = {
          summary: colorEntry,
          text: "#2f81f7",
          text_truncated: false,
          color: {
            rgba: [47, 129, 247, 255],
            hex: "#2f81f7",
            rgb: "rgb(47, 129, 247)",
            hsl: "hsl(215 93% 58%)",
            oklch: "oklch(61.5% 0.197 259.2)",
            is_light: false,
          },
          text_info: { char_count: 7, word_count: 1, line_count: 1 },
        };
        const filesDetail = {
          summary: filesEntry,
          text_truncated: false,
          files: {
            operation: "copy",
            count: 2,
            common_dir: "/home/hewel/docs",
            items: [
              {
                path: "/home/hewel/docs/notes.md",
                name: "notes.md",
                exists: true,
                is_dir: false,
                size_bytes: 2048,
              },
              {
                path: "/home/hewel/docs/archive/removed.txt",
                name: "removed.txt",
                exists: false,
                is_dir: false,
              },
            ],
            truncated: false,
          },
        };

        const commands: FixtureCommandExpectation[] = [];
        const t = createVirtualTimeline();
        t.boot([dp1]);

        commands.push({
          socket: "host",
          name: "clipboard.fetch-blob",
          payload: { token: "clip-thumb-204" },
          atMs: t.after(5),
          result: { data: { bytes: makeTinyPngBytes(0x22, 0xc5, 0x5e) } },
        });
        commands.push({
          name: "clipboard.get",
          payload: { id: 201 },
          atMs: t.after(5),
          result: { data: codeDetail },
        });
        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.capture("clipboard-overlay", "raycast-code", 320);

        // Move down to Color entry -> fetches color detail and displays swatch + OKLCH row.
        commands.push({
          name: "clipboard.get",
          payload: { id: 202 },
          atMs: t.after(5),
          result: { data: colorDetail },
        });
        t.key("clipboard-overlay", "ArrowDown");
        t.capture("clipboard-overlay", "raycast-color", 120);

        // Move down to Files entry -> displays file list & Missing badge.
        commands.push({
          name: "clipboard.get",
          payload: { id: 203 },
          atMs: t.after(5),
          result: { data: filesDetail },
        });
        t.key("clipboard-overlay", "ArrowDown");
        t.capture("clipboard-overlay", "raycast-files", 120);

        // Open Ctrl+K Action Panel on Files entry.
        t.click("clipboard-overlay", "clipboard-actions-toggle");
        t.capture("clipboard-overlay", "raycast-actions", 220);

        // Close Action Panel with Escape, open Type Dropdown, filter to Colors, open QR on Code.
        t.key("clipboard-overlay", "Escape");
        t.advance("close-actions", 120);
        t.click("clipboard-overlay", "clipboard-type-trigger");
        t.capture("clipboard-overlay", "raycast-dropdown", 220);
        t.click("clipboard-overlay", "clipboard-filter-color");
        t.advance("filtered-color", 80);
        t.assert("clipboard-overlay", "clip-entry-202", { property: "exists", equals: true });
        t.assert("clipboard-overlay", "clip-entry-201", { property: "exists", equals: false });

        // Click OKLCH row in Color preview -> copies with transform: "oklch" and closes overlay.
        commands.push({
          name: "clipboard.copy",
          payload: { id: 202, transform: "oklch" },
          atMs: t.after(5),
          result: { data: { id: 202, request: 1 } },
        });
        t.click("clipboard-overlay", "clipboard-color-copy-oklch");
        t.advance("after-copy", 320);
        t.settle();

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-raycast-clipboard",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
              clipboard: {
                persistence: { mode: "encrypted" },
                transport: { status: "ready" },
                locked: "unlocked",
                incognito: false,
                revision: 1,
                entry_count: 4,
                pinned_count: 1,
                entries: [codeEntry, colorEntry, filesEntry, imageEntry],
              },
            },
            commands,
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 5, 2);

        const capCode = readCapture(out, "clipboard-overlay", "raycast-code");
        expect(Math.round(treeNode(capCode.tree, "clipboard-card").boundsLogical!.width)).toBe(760);
        expect(Math.round(treeNode(capCode.tree, "clipboard-card").boundsLogical!.height)).toBe(
          520,
        );
        expectNodes(capCode.tree, [
          "clipboard-list-pane",
          "clipboard-preview-pane",
          "clipboard-preview-code",
          "clipboard-info-panel",
          "clipboard-section-pinned",
          "clipboard-section-today",
        ]);
        expect(hasText(capCode.tree, "Snapshot decoder")).toBe(true);
        expect(hasText(capCode.tree, "ghostty")).toBe(true);
        expect(hasText(capCode.tree, "Code (rust)")).toBe(true);
        assertMinHitTargets(capCode.tree, "raycast-code");

        // Pixel regression guard: selected row text/icons must paint ABOVE the sliding highlight
        // pill (not get occluded by `.highlight` z-index stacking).
        const selectedRowBounds = treeNode(capCode.tree, "clip-copy-201").boundsDevice!;
        const x0 = Math.max(0, Math.floor(selectedRowBounds.x) + 6);
        const y0 = Math.max(0, Math.floor(selectedRowBounds.y) + 6);
        const x1 = Math.min(
          capCode.image.width,
          Math.ceil(selectedRowBounds.x + selectedRowBounds.width) - 6,
        );
        const y1 = Math.min(
          capCode.image.height,
          Math.ceil(selectedRowBounds.y + selectedRowBounds.height) - 6,
        );
        // Sample the fill background from a quiet interior pixel near the top-center of the pill.
        const bgOff = (y0 * capCode.image.width + Math.floor((x0 + x1) / 2)) * 4;
        const bgR = capCode.image.data[bgOff]!;
        const bgG = capCode.image.data[bgOff + 1]!;
        const bgB = capCode.image.data[bgOff + 2]!;
        let contrastingPixels = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const off = (y * capCode.image.width + x) * 4;
            const diff =
              Math.abs(capCode.image.data[off]! - bgR) +
              Math.abs(capCode.image.data[off + 1]! - bgG) +
              Math.abs(capCode.image.data[off + 2]! - bgB);
            if (diff >= 120) contrastingPixels += 1;
          }
        }
        expect(contrastingPixels).toBeGreaterThan(100);

        const capColor = readCapture(out, "clipboard-overlay", "raycast-color");
        expectNodes(capColor.tree, [
          "clipboard-preview-color-swatch",
          "clipboard-color-copy-hex",
          "clipboard-color-copy-rgb",
          "clipboard-color-copy-hsl",
          "clipboard-color-copy-oklch",
        ]);
        expect(hasText(capColor.tree, "oklch(61.5% 0.197 259.2)")).toBe(true);
        const swatch = treeNode(capColor.tree, "clipboard-preview-color-swatch");
        expect(capColor.tree.nodes.some((node) => node.parent === swatch.token && node.text)).toBe(
          false,
        );
        expect(treeNode(capColor.tree, "clip-copy-202").name).toBe(colorEntry.preview);
        expect(treeNode(capColor.tree, "clipboard-color-copy-hex").name).toBe("Copy HEX color");

        const capFiles = readCapture(out, "clipboard-overlay", "raycast-files");
        // Selection changes must never expand unselected row wrappers or shift row y-positions.
        for (const id of [201, 202, 203, 204]) {
          expect(Math.round(treeNode(capCode.tree, `clip-entry-${id}`).boundsLogical!.height)).toBe(
            38,
          );
          expect(
            Math.round(treeNode(capColor.tree, `clip-entry-${id}`).boundsLogical!.height),
          ).toBe(38);
          expect(treeNode(capCode.tree, `clip-copy-${id}`).boundsLogical!.y).toBe(
            treeNode(capColor.tree, `clip-copy-${id}`).boundsLogical!.y,
          );
          expect(treeNode(capColor.tree, `clip-copy-${id}`).boundsLogical!.y).toBe(
            treeNode(capFiles.tree, `clip-copy-${id}`).boundsLogical!.y,
          );
        }
        expect(
          Math.round(
            treeNode(capCode.tree, "clip-entry-203").boundsLogical!.y -
              treeNode(capCode.tree, "clip-entry-202").boundsLogical!.y,
          ),
        ).toBe(40);
        expectNodes(capFiles.tree, ["clipboard-preview-files"]);
        expect(hasText(capFiles.tree, "notes.md")).toBe(true);
        expect(hasText(capFiles.tree, "archive")).toBe(true);
        const visiblePaths = capFiles.tree.nodes.filter(
          (node) => node.kind === "text" && node.text?.includes("/home/hewel/docs"),
        );
        expect(visiblePaths).toHaveLength(1);
        expect(hasText(capFiles.tree, "Missing")).toBe(true);
        expect(treeNode(capFiles.tree, "clip-copy-203").name).toBe(filesEntry.preview);
        expect(hasText(capFiles.tree, "Files")).toBe(true);
        expect(hasText(capFiles.tree, "Files (2)")).toBe(false);
        const items = capFiles.tree.nodes.find((node) => node.text === "Items");
        expect(items?.parent).toBeDefined();
        expect(
          capFiles.tree.nodes.find((node) => node.parent === items?.parent && node.text === "2"),
        ).toBeDefined();

        const capActions = readCapture(out, "clipboard-overlay", "raycast-actions");
        expectNodes(capActions.tree, [
          "clipboard-actions-panel",
          "clipboard-action-copy",
          "clipboard-action-copy-paths",
          "clipboard-action-open",
          "clipboard-action-reveal",
          "clipboard-action-toggle-incognito",
        ]);

        const capDropdown = readCapture(out, "clipboard-overlay", "raycast-dropdown");
        expectNodes(capDropdown.tree, [
          "clipboard-type-dropdown",
          "clipboard-filter-all",
          "clipboard-filter-color",
          "clipboard-filter-files",
        ]);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "renders QR sub-view, latches edit target across background eviction, and clamps PageUp on short lists",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-raycast-subviews-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const nowMs = Date.now();
        const textEntry = {
          id: 201,
          kind: "text",
          content_type: "text",
          mime: "text/plain;charset=utf-8",
          preview: "https://z-shell.dev/clipboard",
          pinned: false,
          copied_at_ms: nowMs - 20_000,
          source_app_id: "ghostty",
          byte_len: 29,
        };
        const replacementEntry = {
          id: 300,
          kind: "text",
          content_type: "text",
          mime: "text/plain;charset=utf-8",
          preview: "fresh entry after eviction",
          pinned: false,
          copied_at_ms: nowMs - 1_000,
          source_app_id: "ghostty",
          byte_len: 26,
        };
        const textDetail = {
          summary: textEntry,
          text: "https://z-shell.dev/clipboard",
          text_truncated: false,
          text_info: { char_count: 29, word_count: 1, line_count: 1 },
        };
        const replacementDetail = {
          summary: replacementEntry,
          text: "fresh entry after eviction",
          text_truncated: false,
          text_info: { char_count: 26, word_count: 4, line_count: 1 },
        };

        const commands: FixtureCommandExpectation[] = [];
        const topicUpdates: FixtureTopicUpdate[] = [];
        const t = createVirtualTimeline();
        t.boot([dp1]);

        commands.push({
          name: "clipboard.get",
          payload: { id: 201 },
          atMs: t.after(5),
          result: { data: textDetail },
        });
        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.advance("open-panel", 280);

        // Open Actions -> QR sub-view -> verify QR vector canvas -> Escape back to browse.
        t.click("clipboard-overlay", "clipboard-actions-toggle");
        t.advance("open-actions-for-qr", 180);
        t.click("clipboard-overlay", "clipboard-action-qr");
        t.capture("clipboard-overlay", "raycast-qr", 120);
        t.click("clipboard-overlay", "clipboard-qr-back");
        t.advance("back-from-qr", 80);

        // Open Edit sub-view on entry 201, then evict entry 201 in the background and add entry 300.
        t.click("clipboard-overlay", "clipboard-actions-toggle");
        t.advance("open-actions-for-edit", 180);
        t.click("clipboard-overlay", "clipboard-action-edit");
        t.advance("edit-open", 80);

        commands.push({
          name: "clipboard.get",
          payload: { id: 300 },
          atMs: t.after(15),
          result: { data: replacementDetail },
        });
        topicUpdates.push({
          topic: "clipboard",
          atMs: t.after(10),
          revision: 2,
          data: {
            persistence: { mode: "encrypted" },
            transport: { status: "ready" },
            locked: "unlocked",
            incognito: false,
            revision: 2,
            entry_count: 1,
            pinned_count: 0,
            entries: [replacementEntry],
          },
        });
        t.capture("clipboard-overlay", "raycast-edit-missing", 120);

        // Cancel out of Edit and press PageUp on a 1-item list -> stays safely clamped on entry 300.
        t.click("clipboard-overlay", "clipboard-edit-cancel");
        t.advance("after-cancel", 80);
        t.key("clipboard-overlay", "PageUp");
        t.capture("clipboard-overlay", "after-pageup", 80);
        t.settle();

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-raycast-subviews",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
              clipboard: {
                persistence: { mode: "encrypted" },
                transport: { status: "ready" },
                locked: "unlocked",
                incognito: false,
                revision: 1,
                entry_count: 1,
                pinned_count: 0,
                entries: [textEntry],
              },
            },
            topicUpdates,
            commands,
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 3, 0);

        const capQr = readCapture(out, "clipboard-overlay", "raycast-qr");
        expectNodes(capQr.tree, ["clipboard-qr-view", "clipboard-qr-canvas", "clipboard-qr-back"]);

        const capEditMissing = readCapture(out, "clipboard-overlay", "raycast-edit-missing");
        expectNodes(capEditMissing.tree, [
          "clipboard-edit-view",
          "clipboard-edit-error",
          "clipboard-edit-save",
        ]);
        expect(treeNode(capEditMissing.tree, "clipboard-edit-error").text).toContain(
          "removed or evicted",
        );
        expect(treeNode(capEditMissing.tree, "clipboard-edit-save").state?.enabled).toBe(false);

        const capAfterPageUp = readCapture(out, "clipboard-overlay", "after-pageup");
        expectNodes(capAfterPageUp.tree, ["clip-entry-300", "clipboard-preview-pane"]);
        expect(hasText(capAfterPageUp.tree, "fresh entry after eviction")).toBe(true);
      } finally {
        cleanup();
      }
    },
  );

  previewTest(
    "uses one full-width empty state and restores selection after resetting search and type filters",
    () => {
      const { workspace, out, cleanup } = createPreviewWorkspace("z-shell-raycast-empty-");
      try {
        const dp1 = makeMonitor("dp-1", "DP-1", 1440, 900);
        const t = createVirtualTimeline();
        t.boot([dp1]);
        t.control(["panel", "clipboard"], '{"activePanel":"clipboard"}');
        t.capture("clipboard-overlay", "raycast-empty", 320);

        // Deliver an entry, then filter to a type with 0 matches (images) -> must not loop,
        // and Reset filters restores selection cleanly.
        const textEntry = {
          id: 401,
          kind: "text",
          content_type: "text",
          mime: "text/plain;charset=utf-8",
          preview: "arrived later",
          pinned: false,
          copied_at_ms: Date.now(),
          source_app_id: "ghostty",
          byte_len: 13,
        };
        const commands: FixtureCommandExpectation[] = [
          {
            name: "clipboard.get",
            payload: { id: 401 },
            atMs: t.after(15),
            result: {
              data: {
                summary: textEntry,
                text: "arrived later",
                text_truncated: false,
              },
            },
          },
        ];
        const topicUpdates: FixtureTopicUpdate[] = [
          {
            topic: "clipboard",
            atMs: t.after(10),
            revision: 2,
            data: {
              persistence: { mode: "encrypted" },
              transport: { status: "ready" },
              locked: "unlocked",
              incognito: false,
              revision: 2,
              entry_count: 1,
              pinned_count: 0,
              entries: [textEntry],
            },
          },
        ];
        t.advance("after-entry", 120);
        t.click("clipboard-overlay", "clipboard-type-trigger");
        t.advance("dropdown-open", 180);
        t.click("clipboard-overlay", "clipboard-filter-images");
        t.text("clipboard-overlay", "unmatched");
        commands.push({
          name: "clipboard.list",
          payload: { offset: 0, limit: 50, query: "unmatched", content_type: "image" },
          atMs: t.after(150),
          result: { data: { offset: 0, limit: 50, total: 0, entries: [] } },
        });
        t.capture("clipboard-overlay", "raycast-search-pending", 100);
        t.capture("clipboard-overlay", "raycast-zero-filter", 120);
        t.click("clipboard-overlay", "clipboard-reset-filters");
        t.capture("clipboard-overlay", "raycast-restored", 120);
        t.settle();

        const { fixture, scenario } = writePreviewScenario(
          workspace,
          "z-shell-raycast-empty",
          {
            initialTopics: {
              "wayland.outputs": makeOutputsTopic(makeOutput(1, "DP-1", 1440, 900)),
              settings: makeSettings({ theme: { motion_scheme: "reduced" } }),
              clipboard: {
                persistence: { mode: "encrypted" },
                transport: { status: "ready" },
                locked: "unlocked",
                incognito: false,
                revision: 1,
                entry_count: 0,
                pinned_count: 0,
                entries: [],
              },
            },
            topicUpdates,
            commands,
          },
          t.steps,
        );

        expectCleanPreview(runPreview(published.dist, fixture, scenario, out), 4, 0);

        const capEmpty = readCapture(out, "clipboard-overlay", "raycast-empty");
        const capZero = readCapture(out, "clipboard-overlay", "raycast-zero-filter");
        for (const { tree } of [capEmpty, capZero]) {
          expect(treeNode(tree, "clipboard-empty").boundsLogical?.width).toBe(
            treeNode(tree, "panel-clipboard").boundsLogical?.width,
          );
          expect(hasNode(tree, "clipboard-list-pane")).toBe(false);
          expect(hasNode(tree, "clipboard-preview-pane")).toBe(false);
          expect(hasText(tree, "Nothing selected")).toBe(false);
          expect(hasNode(tree, "clipboard-count")).toBe(false);
          expect(hasNode(tree, "clipboard-primary-action")).toBe(false);
        }
        expect(hasText(capEmpty.tree, "Clipboard is empty")).toBe(true);
        expect(hasNode(capEmpty.tree, "clipboard-reset-filters")).toBe(false);

        const capPending = readCapture(out, "clipboard-overlay", "raycast-search-pending");
        expectNodes(capPending.tree, ["clipboard-list-status"]);
        expect(hasText(capPending.tree, "No matching entries")).toBe(false);
        expect(hasNode(capPending.tree, "clipboard-reset-filters")).toBe(false);
        expect(hasText(capZero.tree, "No matching entries")).toBe(true);
        expectNodes(capZero.tree, ["clipboard-reset-filters"]);

        const capRestored = readCapture(out, "clipboard-overlay", "raycast-restored");
        expectNodes(capRestored.tree, ["clip-entry-401", "clipboard-preview-pane"]);
        expect(treeNode(capRestored.tree, "clipboard-preview-text").text).toBe("arrived later");
        expect(treeNode(capRestored.tree, "clipboard-search").state?.focused).toBe(true);
      } finally {
        cleanup();
      }
    },
  );
});
