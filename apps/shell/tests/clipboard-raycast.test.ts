import { describe, expect, test } from "bun:test";
import { tokenizeCodeLine } from "../src/panels/clipboard/code-tokens.ts";
import {
  buildClipboardActions,
  computeClipboardHighlightY,
  filterClipboardEntriesClient,
  formatByteSize,
  formatCopiedTime,
  groupClipboardSections,
  hasCompleteDetailText,
  resolveSecondaryActionId,
  rowDisplayTitle,
} from "../src/panels/clipboard/model.ts";
import {
  MAX_QR_INPUT_BYTES,
  encodeQrMatrix,
  parseSchemeHexToRgba,
} from "../src/panels/clipboard/qr.ts";
import type { ClipboardEntryDetail, ClipboardEntrySummary } from "../src/topics.ts";

function makeEntry(
  id: number,
  overrides: Partial<ClipboardEntrySummary> = {},
): ClipboardEntrySummary {
  return {
    id,
    kind: "text",
    content_type: "text",
    mime: "text/plain;charset=utf-8",
    preview: `Entry ${id}`,
    pinned: false,
    byte_len: 12,
    ...overrides,
  };
}

describe("Raycast clipboard model, tokenizer, and QR encoder", () => {
  test("groups entries into Pinned, Today, Yesterday, and Earlier with deterministic highlight Y", () => {
    const now = new Date(2026, 11, 12, 10, 30, 0).getTime();
    const todayMs = new Date(2026, 11, 12, 9, 0, 0).getTime();
    const yesterdayMs = new Date(2026, 11, 11, 15, 0, 0).getTime();
    const olderMs = new Date(2026, 11, 8, 12, 0, 0).getTime();

    const entries = [
      makeEntry(1, { pinned: true, copied_at_ms: olderMs }),
      makeEntry(2, { copied_at_ms: todayMs }),
      makeEntry(3, { copied_at_ms: yesterdayMs }),
      makeEntry(4, { copied_at_ms: olderMs }),
      makeEntry(5, { copied_at_ms: undefined }),
    ];

    const sections = groupClipboardSections(entries, now);
    expect(sections.map((s) => s.id)).toEqual(["pinned", "today", "yesterday", "earlier"]);
    expect(sections[0]!.items.map((e) => e.id)).toEqual([1]);
    expect(sections[1]!.items.map((e) => e.id)).toEqual([2]);
    expect(sections[2]!.items.map((e) => e.id)).toEqual([3]);
    expect(sections[3]!.items.map((e) => e.id)).toEqual([4, 5]);

    const y1 = computeClipboardHighlightY(sections, 1);
    const y2 = computeClipboardHighlightY(sections, 2);
    const y5 = computeClipboardHighlightY(sections, 5);
    expect(y1).not.toBeNull();
    expect(y2!).toBeGreaterThan(y1!);
    expect(y5!).toBeGreaterThan(y2!);
    expect(computeClipboardHighlightY(sections, 999)).toBeNull();
  });

  test("filters by content type, tag, title, source_app_id, and hex color", () => {
    const entries = [
      makeEntry(1, {
        content_type: "color",
        preview: "#2f81f7",
        color_hex: "#2f81f7",
        source_app_id: "firefox",
        tag: "blue",
      }),
      makeEntry(2, {
        content_type: "code",
        preview: "fn main() {}",
        language_hint: "rust",
        title: "Bootstrap",
      }),
      makeEntry(3, {
        kind: "files",
        content_type: "files",
        mime: "text/uri-list",
        preview: "report.pdf",
        file_count: 1,
      }),
    ];

    expect(filterClipboardEntriesClient(entries, "color", null, "").map((e) => e.id)).toEqual([1]);
    expect(filterClipboardEntriesClient(entries, "tagged", null, "").map((e) => e.id)).toEqual([1]);
    expect(filterClipboardEntriesClient(entries, "all", null, "firefox").map((e) => e.id)).toEqual([
      1,
    ]);
    expect(
      filterClipboardEntriesClient(entries, "all", null, "bootstrap").map((e) => e.id),
    ).toEqual([2]);
    expect(filterClipboardEntriesClient(entries, "all", null, "rust").map((e) => e.id)).toEqual([
      2,
    ]);
    expect(rowDisplayTitle(entries[1]!)).toBe("Bootstrap");
  });

  test("builds context-aware primary, secondary, and Ctrl+K actions per content type", () => {
    const link = makeEntry(1, { content_type: "link", preview: "https://example.com" });
    expect(resolveSecondaryActionId(link)).toBe("open");
    const linkActions = buildClipboardActions(link, null, false);
    expect(linkActions.some((a) => a.id === "open")).toBe(true);

    const files = makeEntry(2, { kind: "files", content_type: "files", preview: "a.txt" });
    expect(resolveSecondaryActionId(files)).toBe("copy-paths");
    const fileActions = buildClipboardActions(files, null, true);
    expect(fileActions.some((a) => a.id === "reveal")).toBe(true);
    expect(fileActions.find((a) => a.id === "toggle-incognito")?.title).toBe("Resume Capture");

    const color = makeEntry(3, { content_type: "color", preview: "#ff00aa", color_hex: "#ff00aa" });
    expect(resolveSecondaryActionId(color)).toBe("copy-hex");
    expect(buildClipboardActions(color, null, false).some((a) => a.id === "copy-oklch")).toBe(true);

    // Legacy v1 daemon gating hides v2-only actions and secondary shortcuts.
    expect(resolveSecondaryActionId(link, false)).toBeNull();
    const v1Actions = buildClipboardActions(link, null, false, false).map((a) => a.id);
    expect(v1Actions).toEqual(["copy", "toggle-pin", "delete", "clear-unpinned", "open-settings"]);

    // Edit & QR require matching, complete, non-truncated detail text.
    const textEntry = makeEntry(4, { content_type: "text", preview: "hello..." });
    const fullDetail: ClipboardEntryDetail = {
      summary: textEntry,
      text: "hello full body",
      text_truncated: false,
    };
    const truncatedDetail: ClipboardEntryDetail = {
      summary: textEntry,
      text: "hello truncated",
      text_truncated: true,
    };
    const mismatchedDetail: ClipboardEntryDetail = {
      summary: makeEntry(99),
      text: "other entry",
      text_truncated: false,
    };
    expect(hasCompleteDetailText(textEntry, null)).toBe(false);
    expect(hasCompleteDetailText(textEntry, mismatchedDetail)).toBe(false);
    expect(hasCompleteDetailText(textEntry, truncatedDetail)).toBe(false);
    expect(hasCompleteDetailText(textEntry, fullDetail)).toBe(true);

    expect(
      buildClipboardActions(textEntry, truncatedDetail, false, true).find((a) => a.id === "edit")
        ?.disabled,
    ).toBe(true);
    expect(
      buildClipboardActions(textEntry, fullDetail, false, true).find((a) => a.id === "edit")
        ?.disabled,
    ).toBe(false);
  });

  test("formats byte sizes, unknown legacy timestamps, and code tokens", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(formatCopiedTime(undefined, Date.now())).toBeNull();

    const tokens = tokenizeCodeLine("pub const X = 42; // answer");
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "pub")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(tokens.some((t) => t.kind === "comment" && t.text.includes("answer"))).toBe(true);
  });

  test("encodes QR matrices within capacity and rejects empty or oversized input", () => {
    const qr = encodeQrMatrix("https://github.com/hewel/z-shell");
    expect(qr).not.toBeNull();
    expect(qr!.size).toBeGreaterThanOrEqual(21);
    expect(qr!.modules.length).toBe(qr!.size * qr!.size);
    // Top-left finder pattern center (3, 3) is always dark.
    expect(qr!.modules[3 * qr!.size + 3]).toBe(1);

    expect(encodeQrMatrix("")).toBeNull();
    expect(encodeQrMatrix("a".repeat(MAX_QR_INPUT_BYTES + 1))).toBeNull();

    expect(parseSchemeHexToRgba("#2f81f7", [0, 0, 0, 255])).toEqual([0x2f, 0x81, 0xf7, 255]);
    expect(parseSchemeHexToRgba("invalid", [1, 2, 3, 255])).toEqual([1, 2, 3, 255]);
  });

  test("preserves QR v7+ alignment patterns on timing row/col 6 and consistent redundant format bits", () => {
    // 140 bytes selects version 7 (size 45, alignment centers [6, 22, 38]).
    const v7 = encodeQrMatrix("x".repeat(140));
    expect(v7).not.toBeNull();
    expect(v7!.size).toBe(45);
    const mod = (r: number, c: number) => v7!.modules[r * v7!.size + c];

    // All 6 valid v7 alignment centers (including (6, 22) and (22, 6) on the timing line)
    // must have a dark center surrounded by a light 3x3 ring and dark 5x5 outer border.
    for (const [ar, ac] of [
      [6, 22],
      [22, 6],
      [22, 22],
      [22, 38],
      [38, 22],
      [38, 38],
    ] as const) {
      expect(mod(ar, ac)).toBe(1);
      expect(mod(ar - 1, ac)).toBe(0);
      expect(mod(ar + 1, ac)).toBe(0);
      expect(mod(ar - 2, ac)).toBe(1);
      expect(mod(ar + 2, ac)).toBe(1);
    }

    // Both redundant format information copies must match bit-for-bit (bits 14..0).
    const s = v7!.size;
    const copy1 = [
      mod(8, 0),
      mod(8, 1),
      mod(8, 2),
      mod(8, 3),
      mod(8, 4),
      mod(8, 5),
      mod(8, 7),
      mod(8, 8),
      mod(7, 8),
      mod(5, 8),
      mod(4, 8),
      mod(3, 8),
      mod(2, 8),
      mod(1, 8),
      mod(0, 8),
    ];
    const copy2 = [
      mod(s - 1, 8),
      mod(s - 2, 8),
      mod(s - 3, 8),
      mod(s - 4, 8),
      mod(s - 5, 8),
      mod(s - 6, 8),
      mod(s - 7, 8),
      mod(8, s - 8),
      mod(8, s - 7),
      mod(8, s - 6),
      mod(8, s - 5),
      mod(8, s - 4),
      mod(8, s - 3),
      mod(8, s - 2),
      mod(8, s - 1),
    ];
    expect(copy2).toEqual(copy1);

    // Max capacity (271 bytes) encodes to version 10 (size 57).
    const v10 = encodeQrMatrix("z".repeat(MAX_QR_INPUT_BYTES));
    expect(v10).not.toBeNull();
    expect(v10!.size).toBe(57);
  });
});
