import type { ShellIconName } from "../../icons.tsx";
import type {
  ClipboardContentType,
  ClipboardCopyTransform,
  ClipboardEntryDetail,
  ClipboardEntrySummary,
  ClipboardTag,
} from "../../topics.ts";

export type ClipboardUiMode = "browse" | "dropdown" | "actions" | "edit" | "rename" | "qr";

export type ClipboardFilterKey =
  | "all"
  | "pinned"
  | "text"
  | "code"
  | "link"
  | "image"
  | "files"
  | "color"
  | "character"
  | "tagged";

export interface ClipboardFilterOption {
  readonly key: ClipboardFilterKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly icon: ShellIconName;
  readonly testId: string;
}

export const CLIPBOARD_FILTER_OPTIONS: readonly ClipboardFilterOption[] = [
  {
    key: "all",
    label: "All Types",
    shortLabel: "All Types",
    icon: "apps",
    testId: "clipboard-filter-all",
  },
  {
    key: "pinned",
    label: "Pinned",
    shortLabel: "Pinned",
    icon: "pin",
    testId: "clipboard-filter-pinned",
  },
  {
    key: "text",
    label: "Text",
    shortLabel: "Text",
    icon: "fileText",
    testId: "clipboard-filter-text",
  },
  {
    key: "code",
    label: "Code",
    shortLabel: "Code",
    icon: "terminal",
    testId: "clipboard-filter-code",
  },
  {
    key: "link",
    label: "Links",
    shortLabel: "Links",
    icon: "link",
    testId: "clipboard-filter-link",
  },
  {
    key: "image",
    label: "Images",
    shortLabel: "Images",
    icon: "image",
    testId: "clipboard-filter-images",
  },
  {
    key: "files",
    label: "Files",
    shortLabel: "Files",
    icon: "folder",
    testId: "clipboard-filter-files",
  },
  {
    key: "color",
    label: "Colors",
    shortLabel: "Colors",
    icon: "palette",
    testId: "clipboard-filter-color",
  },
  {
    key: "character",
    label: "Characters",
    shortLabel: "Characters",
    icon: "autoAwesome",
    testId: "clipboard-filter-character",
  },
  {
    key: "tagged",
    label: "Tagged",
    shortLabel: "Tagged",
    icon: "layers",
    testId: "clipboard-filter-tagged",
  },
] as const;

export interface ClipboardTagOption {
  readonly key: ClipboardTag;
  readonly label: string;
  readonly swatchToken: string;
}

export const CLIPBOARD_TAG_OPTIONS: readonly ClipboardTagOption[] = [
  { key: "red", label: "Red", swatchToken: "var(--color-error)" },
  {
    key: "orange",
    label: "Orange",
    swatchToken: "color-mix(in srgb, var(--color-error) 55%, var(--color-tertiary))",
  },
  {
    key: "yellow",
    label: "Yellow",
    swatchToken: "color-mix(in srgb, var(--color-tertiary) 75%, var(--color-on-surface))",
  },
  {
    key: "green",
    label: "Green",
    swatchToken: "color-mix(in srgb, var(--color-primary) 50%, var(--color-tertiary))",
  },
  { key: "teal", label: "Teal", swatchToken: "var(--color-secondary)" },
  { key: "blue", label: "Blue", swatchToken: "var(--color-primary)" },
  { key: "purple", label: "Purple", swatchToken: "var(--color-tertiary)" },
  {
    key: "pink",
    label: "Pink",
    swatchToken: "color-mix(in srgb, var(--color-tertiary) 55%, var(--color-error))",
  },
  { key: "slate", label: "Slate", swatchToken: "var(--color-outline)" },
] as const;

export function tagSwatchColor(tag: ClipboardTag | undefined): string | undefined {
  if (!tag) return undefined;
  return CLIPBOARD_TAG_OPTIONS.find((item) => item.key === tag)?.swatchToken;
}

export function tagLabel(tag: ClipboardTag | undefined): string | undefined {
  if (!tag) return undefined;
  return CLIPBOARD_TAG_OPTIONS.find((item) => item.key === tag)?.label;
}

export function resolveContentType(entry: ClipboardEntrySummary): ClipboardContentType {
  if (entry.content_type) return entry.content_type;
  if (entry.kind === "image") return "image";
  if (entry.kind === "files") return "files";
  const trimmed = entry.preview.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) return "link";
  return "text";
}

export function contentTypeIcon(type: ClipboardContentType): ShellIconName {
  switch (type) {
    case "image":
      return "image";
    case "files":
      return "folder";
    case "link":
      return "link";
    case "color":
      return "palette";
    case "code":
      return "terminal";
    case "character":
      return "autoAwesome";
    case "text":
      return "fileText";
  }
}

export function contentTypeLabel(
  entry: ClipboardEntrySummary,
  detail?: ClipboardEntryDetail | null,
): string {
  const type = resolveContentType(entry);
  switch (type) {
    case "image": {
      const fmt = detail?.image_info?.format ?? entry.mime.replace("image/", "").toUpperCase();
      return fmt ? `Image (${fmt})` : "Image";
    }
    case "files": {
      const count = detail?.files?.count ?? entry.file_count ?? 1;
      return count === 1 ? "File" : `Files (${count})`;
    }
    case "code": {
      const lang = detail?.code?.language_hint ?? entry.language_hint;
      return lang ? `Code (${lang})` : "Code";
    }
    case "link":
      return "Link";
    case "color":
      return "Color";
    case "character":
      return "Character";
    case "text":
      return "Text";
  }
}

export function rowDisplayTitle(entry: ClipboardEntrySummary): string {
  if (entry.title && entry.title.trim().length > 0) {
    return entry.title.trim();
  }
  if (entry.kind === "image") {
    const dims = entry.dimensions;
    const fmt = entry.mime.replace("image/", "").toUpperCase();
    return dims ? `${fmt} · ${dims.width} × ${dims.height}` : `${fmt} Image`;
  }
  const singleLine = entry.preview.replace(/[\r\n\t]+/g, " ").trim();
  return singleLine.length > 0 ? singleLine : entry.mime;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(2)} MB`;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatCopiedTime(copiedAtMs: number | undefined, nowMs: number): string | null {
  if (copiedAtMs === undefined || copiedAtMs <= 0) return null;
  const date = new Date(copiedAtMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - 86_400_000;
  if (copiedAtMs >= todayStart) {
    return `Today, ${hh}:${mm}`;
  }
  if (copiedAtMs >= yesterdayStart) {
    return `Yesterday, ${hh}:${mm}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day} ${hh}:${mm}`;
}

export interface ClipboardSection {
  readonly id: "pinned" | "today" | "yesterday" | "earlier";
  readonly title: string;
  readonly items: readonly ClipboardEntrySummary[];
}

export function groupClipboardSections(
  entries: readonly ClipboardEntrySummary[],
  nowMs: number,
): readonly ClipboardSection[] {
  const pinned: ClipboardEntrySummary[] = [];
  const today: ClipboardEntrySummary[] = [];
  const yesterday: ClipboardEntrySummary[] = [];
  const earlier: ClipboardEntrySummary[] = [];

  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - 86_400_000;

  for (const entry of entries) {
    if (entry.pinned) {
      pinned.push(entry);
    } else if (entry.copied_at_ms !== undefined && entry.copied_at_ms >= todayStart) {
      today.push(entry);
    } else if (entry.copied_at_ms !== undefined && entry.copied_at_ms >= yesterdayStart) {
      yesterday.push(entry);
    } else {
      earlier.push(entry);
    }
  }

  const sections: ClipboardSection[] = [];
  if (pinned.length > 0) sections.push({ id: "pinned", title: "PINNED", items: pinned });
  if (today.length > 0) sections.push({ id: "today", title: "TODAY", items: today });
  if (yesterday.length > 0)
    sections.push({ id: "yesterday", title: "YESTERDAY", items: yesterday });
  if (earlier.length > 0) {
    sections.push({
      id: "earlier",
      title: today.length > 0 || yesterday.length > 0 ? "EARLIER" : "RECENT",
      items: earlier,
    });
  }
  return sections;
}

export const CLIPBOARD_LIST_METRICS = {
  paddingTop: 6,
  sectionGap: 8,
  headerHeight: 24,
  rowHeight: 38,
  rowGap: 2,
} as const;

export function computeClipboardHighlightY(
  sections: readonly ClipboardSection[],
  activeEntryId: number | null,
): number | null {
  if (activeEntryId === null) return null;
  let y = CLIPBOARD_LIST_METRICS.paddingTop;
  for (let s = 0; s < sections.length; s++) {
    const section = sections[s]!;
    if (s > 0) y += CLIPBOARD_LIST_METRICS.sectionGap;
    y += CLIPBOARD_LIST_METRICS.headerHeight;
    y += CLIPBOARD_LIST_METRICS.rowGap;
    for (let i = 0; i < section.items.length; i++) {
      if (section.items[i]!.id === activeEntryId) {
        return y;
      }
      y += CLIPBOARD_LIST_METRICS.rowHeight + CLIPBOARD_LIST_METRICS.rowGap;
    }
  }
  return null;
}

export function filterClipboardEntriesClient(
  entries: readonly ClipboardEntrySummary[],
  filter: ClipboardFilterKey,
  tagFilter: ClipboardTag | null,
  query: string,
): readonly ClipboardEntrySummary[] {
  const q = query.trim().toLowerCase();
  if (filter === "all" && tagFilter === null && q.length === 0) {
    return entries;
  }
  return entries.filter((entry) => {
    const ct = resolveContentType(entry);
    if (filter === "pinned" && !entry.pinned) return false;
    if (filter === "tagged" && !entry.tag) return false;
    if (filter !== "all" && filter !== "pinned" && filter !== "tagged" && ct !== filter) {
      // Compatibility: legacy "text" filter matches text-family entries if content_type is absent
      if (!(filter === "text" && entry.content_type === undefined && entry.kind === "text")) {
        return false;
      }
    }
    if (tagFilter !== null && entry.tag !== tagFilter) return false;
    if (q.length === 0) return true;
    return (
      entry.preview.toLowerCase().includes(q) ||
      entry.mime.toLowerCase().includes(q) ||
      entry.kind.includes(q) ||
      ct.includes(q) ||
      (entry.title?.toLowerCase().includes(q) ?? false) ||
      (entry.source_app_id?.toLowerCase().includes(q) ?? false) ||
      (entry.color_hex?.toLowerCase().includes(q) ?? false) ||
      (entry.language_hint?.toLowerCase().includes(q) ?? false)
    );
  });
}

export type ClipboardActionId =
  | "copy"
  | "open"
  | "reveal"
  | "copy-paths"
  | "copy-hex"
  | "copy-rgb"
  | "copy-hsl"
  | "copy-oklch"
  | "edit"
  | "rename"
  | "qr"
  | "toggle-pin"
  | "tag-clear"
  | `tag-${ClipboardTag}`
  | "delete"
  | "toggle-incognito"
  | "clear-unpinned"
  | "open-settings";

export interface ClipboardMenuAction {
  readonly id: ClipboardActionId;
  readonly title: string;
  readonly icon: ShellIconName;
  readonly shortcut?: readonly string[];
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly section: "primary" | "organize" | "tags" | "global";
  readonly tagColor?: string;
  readonly active?: boolean;
  readonly transform?: ClipboardCopyTransform;
}

export function hasCompleteDetailText(
  entry: ClipboardEntrySummary | null,
  detail: ClipboardEntryDetail | null,
): boolean {
  return (
    entry !== null &&
    entry.kind === "text" &&
    detail !== null &&
    detail.summary.id === entry.id &&
    detail.text !== undefined &&
    !detail.text_truncated
  );
}

export function buildClipboardActions(
  entry: ClipboardEntrySummary | null,
  detail: ClipboardEntryDetail | null,
  incognito: boolean,
  supportsV2 = true,
): readonly ClipboardMenuAction[] {
  const actions: ClipboardMenuAction[] = [];

  if (entry) {
    const ct = resolveContentType(entry);
    const detailMatches = detail !== null && detail.summary.id === entry.id;
    const completeText = hasCompleteDetailText(entry, detail);
    actions.push({
      id: "copy",
      title: "Copy to Clipboard",
      icon: "copy",
      shortcut: ["Enter"],
      section: "primary",
    });

    if (supportsV2) {
      if (ct === "link") {
        actions.push({
          id: "open",
          title: "Open in Browser",
          icon: "openInNew",
          shortcut: ["Ctrl", "Enter"],
          section: "primary",
        });
      } else if (ct === "files") {
        actions.push({
          id: "copy-paths",
          title: "Copy Path(s) as Text",
          icon: "fileText",
          shortcut: ["Ctrl", "Enter"],
          section: "primary",
          transform: "paths",
        });
        actions.push({
          id: "open",
          title: "Open File",
          icon: "openInNew",
          section: "primary",
        });
        actions.push({
          id: "reveal",
          title: "Reveal in Files",
          icon: "folder",
          section: "primary",
        });
      } else if (ct === "color") {
        actions.push({
          id: "copy-hex",
          title: detailMatches && detail.color ? `Copy ${detail.color.hex}` : "Copy as HEX",
          icon: "palette",
          shortcut: ["Ctrl", "Enter"],
          section: "primary",
          transform: "hex",
        });
        actions.push({
          id: "copy-rgb",
          title: detailMatches && detail.color ? `Copy ${detail.color.rgb}` : "Copy as RGB",
          icon: "palette",
          section: "primary",
          transform: "rgb",
        });
        actions.push({
          id: "copy-hsl",
          title: detailMatches && detail.color ? `Copy ${detail.color.hsl}` : "Copy as HSL",
          icon: "palette",
          section: "primary",
          transform: "hsl",
        });
        actions.push({
          id: "copy-oklch",
          title: detailMatches && detail.color ? `Copy ${detail.color.oklch}` : "Copy as OKLCH",
          icon: "palette",
          section: "primary",
          transform: "oklch",
        });
      }
    }

    if (supportsV2 && entry.kind === "text") {
      const editTruncated = detailMatches && detail.text_truncated;
      actions.push({
        id: "edit",
        title: editTruncated ? "Edit Content (Too large)" : "Edit Content...",
        icon: "edit",
        shortcut: ["Ctrl", "E"],
        disabled: !completeText,
        section: "organize",
      });
      actions.push({
        id: "qr",
        title: editTruncated ? "Show QR Code (Too large)" : "Show QR Code",
        icon: "gridView",
        shortcut: ["Ctrl", "Q"],
        disabled: !completeText,
        section: "organize",
      });
    }

    actions.push({
      id: "toggle-pin",
      title: entry.pinned ? "Unpin Entry" : "Pin Entry",
      icon: "pin",
      shortcut: ["Ctrl", "Shift", "P"],
      section: "organize",
    });

    if (supportsV2) {
      actions.push({
        id: "rename",
        title: entry.title ? "Edit Title..." : "Set Title...",
        icon: "edit",
        shortcut: ["Ctrl", "T"],
        section: "organize",
      });
    }

    actions.push({
      id: "delete",
      title: "Delete Entry",
      icon: "trash",
      shortcut: ["Ctrl", "D"],
      destructive: true,
      section: "organize",
    });

    if (supportsV2) {
      if (entry.tag) {
        actions.push({
          id: "tag-clear",
          title: "Clear Tag",
          icon: "close",
          section: "tags",
        });
      }
      for (const tag of CLIPBOARD_TAG_OPTIONS) {
        actions.push({
          id: `tag-${tag.key}`,
          title: `Tag: ${tag.label}`,
          icon: "layers",
          section: "tags",
          tagColor: tag.swatchToken,
          active: entry.tag === tag.key,
        });
      }
    }
  }

  if (supportsV2) {
    actions.push({
      id: "toggle-incognito",
      title: incognito ? "Resume Capture" : "Pause Capture (Incognito)",
      icon: incognito ? "visibility" : "visibilityOff",
      shortcut: ["Ctrl", "Shift", "I"],
      section: "global",
    });
  }
  actions.push({
    id: "clear-unpinned",
    title: "Clear Unpinned History",
    icon: "trash",
    destructive: true,
    section: "global",
  });
  actions.push({
    id: "open-settings",
    title: "Clipboard Settings",
    icon: "settings",
    section: "global",
  });

  return actions;
}

export function resolveSecondaryActionId(
  entry: ClipboardEntrySummary | null,
  supportsV2 = true,
): ClipboardActionId | null {
  if (!entry || !supportsV2) return null;
  const ct = resolveContentType(entry);
  if (ct === "link") return "open";
  if (ct === "files") return "copy-paths";
  if (ct === "color") return "copy-hex";
  if (entry.kind === "text") return "edit";
  return null;
}

export function formatFooterCount(total: number, pinnedCount: number, query: string): string {
  if (query.trim().length > 0) {
    return `${total} matching`;
  }
  if (pinnedCount > 0) {
    return `${total} kept · ${pinnedCount} pinned`;
  }
  return `${total} kept`;
}
