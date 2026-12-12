import {
  Button,
  For,
  Image,
  Show,
  createMemo,
  cx,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import type {
  ClipboardCopyTransform,
  ClipboardEntryDetail,
  ClipboardEntrySummary,
} from "../../topics.ts";
import { tokenizeCodeLine, type CodeToken, type CodeTokenKind } from "./code-tokens.ts";
import {
  contentTypeLabel,
  formatByteSize,
  formatCopiedTime,
  resolveContentType,
  tagLabel,
  tagSwatchColor,
} from "./model.ts";
import styles from "./PreviewPane.module.css";

const MAX_HIGHLIGHTED_LINES = 180;

function packCodeTokensForRender(tokens: readonly CodeToken[]): readonly CodeToken[] {
  const out: CodeToken[] = [];
  let pendingWs = "";
  for (const tok of tokens) {
    const expanded = tok.text.replace(/\t/g, "  ");
    const trimmedEnd = expanded.replace(/ +$/g, "");
    const trailingWs = expanded.slice(trimmedEnd.length);
    if (trimmedEnd.length === 0) {
      pendingWs += trailingWs;
      continue;
    }
    const leadingWs = pendingWs;
    pendingWs = trailingWs;
    const prefixed = (leadingWs + trimmedEnd).replace(/^ +/g, (m) => "\u00A0".repeat(m.length));
    out.push({ text: prefixed, kind: tok.kind });
  }
  if (out.length === 0) {
    out.push({ text: "\u200B", kind: "plain" });
  }
  return out;
}

function tokenClass(kind: CodeTokenKind): string {
  switch (kind) {
    case "keyword":
      return styles.tokKeyword;
    case "string":
      return styles.tokString;
    case "comment":
      return styles.tokComment;
    case "number":
      return styles.tokNumber;
    case "punct":
      return styles.tokPunct;
    default:
      return styles.tokPlain;
  }
}

export function ClipboardPreviewPane(props: {
  readonly entry: Accessor<ClipboardEntrySummary | null>;
  readonly detail: Accessor<ClipboardEntryDetail | null>;
  readonly nowMs: Accessor<number>;
  readonly onCopyTransform: (transform: ClipboardCopyTransform) => void;
}): NativeChild {
  const { mediaClient, theme } = useShellStore();
  const dark = () => theme.data()?.dark ?? true;

  const previewMediaRef = createMemo(() => {
    const current = props.entry();
    if (!current || current.kind !== "image") return undefined;
    return props.detail()?.summary.media ?? current.media;
  });

  const { src: imageSrc } = useDaemonMedia(mediaClient, previewMediaRef, {
    fetchCommand: "clipboard.fetch-blob",
  });

  const contentType = createMemo(() => {
    const current = props.entry();
    return current ? resolveContentType(current) : null;
  });

  const fullText = createMemo(() => {
    const d = props.detail();
    if (d?.text !== undefined) return d.text;
    return props.entry()?.preview ?? "";
  });

  const codeLines = createMemo(() => {
    if (contentType() !== "code") return [];
    const lines = fullText().split(/\r?\n/);
    return lines.slice(0, MAX_HIGHLIGHTED_LINES).map((line, idx) => ({
      num: idx + 1,
      tokens: packCodeTokensForRender(tokenizeCodeLine(line)),
    }));
  });

  const colorFormats = createMemo(() => {
    const color = props.detail()?.color;
    if (color) {
      return [
        { key: "HEX", value: color.hex, transform: "hex" as const },
        { key: "RGB", value: color.rgb, transform: "rgb" as const },
        { key: "HSL", value: color.hsl, transform: "hsl" as const },
        { key: "OKLCH", value: color.oklch, transform: "oklch" as const },
      ];
    }
    const hex = props.entry()?.color_hex;
    return hex ? [{ key: "HEX", value: hex, transform: "hex" as const }] : [];
  });

  const swatchTextColor = () => {
    const isLight = props.detail()?.color?.is_light ?? false;
    if (isLight) {
      return dark() ? "var(--color-inverse-on-surface)" : "var(--color-on-surface)";
    }
    return dark() ? "var(--color-on-surface)" : "var(--color-inverse-on-surface)";
  };

  return (
    <column testId="clipboard-preview-pane" class={styles.pane}>
      <Show
        when={props.entry()}
        fallback={
          <column testId="clipboard-preview-empty" class={styles.emptyPane}>
            <box class={styles.emptyIconWell}>
              <ShellIcon name="copy" size={18} color="var(--color-on-surface-variant)" />
            </box>
            <text class={styles.emptyTitle}>Nothing selected</text>
            <text class={styles.emptyHint}>
              Copy text, images, colors, or files to see them here
            </text>
          </column>
        }
      >
        {(current) => {
          const copiedLabel = () => formatCopiedTime(current().copied_at_ms, props.nowMs());
          const metricsRow = () => {
            const ct = contentType();
            const d = props.detail();
            if (ct === "image") {
              const dims = d?.image_info?.dimensions ?? current().dimensions;
              return dims ? { label: "Dimensions", value: `${dims.width} × ${dims.height}` } : null;
            }
            if (ct === "files") {
              const count = d?.files?.count ?? current().file_count ?? 1;
              return { label: "Items", value: `${count}` };
            }
            if (d?.text_info) {
              return {
                label: "Length",
                value: `${d.text_info.char_count} chars · ${d.text_info.word_count} words`,
              };
            }
            return null;
          };

          return (
            <>
              <scroll testId="clipboard-preview-scroll" class={styles.previewCanvas}>
                <column class={styles.previewContent}>
                  <Show when={contentType() === "image"}>
                    <column class={styles.imageStage}>
                      <Show
                        when={imageSrc()}
                        fallback={
                          <column class={styles.imageFallback}>
                            <ShellIcon
                              name="image"
                              size={28}
                              color="var(--color-on-surface-variant)"
                            />
                            <text class={styles.emptyHint}>Loading preview…</text>
                          </column>
                        }
                      >
                        <Image
                          testId="clipboard-preview-image"
                          src={imageSrc()}
                          class={styles.previewImage}
                        />
                      </Show>
                    </column>
                  </Show>

                  <Show when={contentType() === "color"}>
                    <column
                      testId="clipboard-preview-color-swatch"
                      class={styles.colorSwatch}
                      style={{
                        backgroundColor:
                          props.detail()?.color?.hex ??
                          current().color_hex ??
                          "var(--color-surface-container-highest)",
                      }}
                    >
                      <text class={styles.colorSwatchLabel} style={{ color: swatchTextColor() }}>
                        {props.detail()?.color?.hex ?? current().color_hex ?? current().preview}
                      </text>
                    </column>
                    <column class={styles.colorFormatList}>
                      <For each={colorFormats()} keyed={(item) => item.key}>
                        {(item) => (
                          <Button
                            testId={`clipboard-color-copy-${item().transform}`}
                            ariaLabel={`Copy ${item().key} color`}
                            class={styles.colorFormatButton}
                            onClick={() => props.onCopyTransform(item().transform)}
                          >
                            <text class={styles.colorFormatKey}>{item().key}</text>
                            <text data-tabular="true" class={styles.colorFormatVal}>
                              {item().value}
                            </text>
                          </Button>
                        )}
                      </For>
                    </column>
                  </Show>

                  <Show when={contentType() === "link"}>
                    <column testId="clipboard-preview-link" class={styles.linkCard}>
                      <row class={styles.linkHeader}>
                        <row class={styles.linkHostBadge}>
                          <ShellIcon
                            name="link"
                            size={13}
                            color="var(--color-on-primary-container)"
                          />
                          <text class={styles.linkHostText}>
                            {props.detail()?.link?.host ?? "Web link"}
                          </text>
                        </row>
                      </row>
                      <text documentSelection class={styles.linkUrl}>
                        {props.detail()?.link?.url ?? fullText()}
                      </text>
                    </column>
                  </Show>

                  <Show when={contentType() === "character"}>
                    <column testId="clipboard-preview-character" class={styles.characterStage}>
                      <text class={styles.characterGlyph}>
                        {props.detail()?.character?.text ?? fullText().trim()}
                      </text>
                      <Show when={(props.detail()?.character?.codepoints.length ?? 0) > 0}>
                        <row class={styles.codepointRow}>
                          <For
                            each={(props.detail()?.character?.codepoints ?? []).map((cp, idx) => ({
                              id: `${idx}-${cp}`,
                              cp,
                            }))}
                            keyed={(item) => item.id}
                          >
                            {(item) => (
                              <box class={styles.codepointPill}>
                                <text data-tabular="true" class={styles.codepointText}>
                                  {item().cp}
                                </text>
                              </box>
                            )}
                          </For>
                        </row>
                      </Show>
                    </column>
                  </Show>

                  <Show when={contentType() === "files"}>
                    <column testId="clipboard-preview-files" class={styles.filesList}>
                      <Show when={props.detail()?.files?.common_dir}>
                        {(dir) => <text class={styles.filesCommonDir}>{dir()}</text>}
                      </Show>
                      <For each={props.detail()?.files?.items ?? []} keyed={(item) => item.path}>
                        {(file) => (
                          <row class={styles.fileRow}>
                            <ShellIcon
                              name={file().is_dir ? "folder" : "fileText"}
                              size={15}
                              color={file().exists ? "var(--color-primary)" : "var(--color-error)"}
                            />
                            <column class={styles.fileRowCol}>
                              <text class={styles.fileRowName}>{file().name}</text>
                              <text class={styles.fileRowPath}>{file().path}</text>
                            </column>
                            <Show
                              when={file().exists}
                              fallback={
                                <box class={styles.missingBadge}>
                                  <text class={styles.missingBadgeText}>Missing</text>
                                </box>
                              }
                            >
                              <Show when={file().size_bytes !== undefined}>
                                <text data-tabular="true" class={styles.fileRowSize}>
                                  {formatByteSize(file().size_bytes ?? 0)}
                                </text>
                              </Show>
                            </Show>
                          </row>
                        )}
                      </For>
                      <Show when={props.detail()?.files?.truncated}>
                        <text class={styles.truncatedBanner}>
                          Showing first {props.detail()?.files?.items.length ?? 0} of{" "}
                          {props.detail()?.files?.count ?? 0} files
                        </text>
                      </Show>
                    </column>
                  </Show>

                  <Show when={contentType() === "code"}>
                    <column testId="clipboard-preview-code" class={styles.codeBlock}>
                      <For each={codeLines()} keyed={(line) => line.num}>
                        {(line) => (
                          <row class={styles.codeLine}>
                            <text data-tabular="true" class={styles.codeLineNumber}>
                              {line().num}
                            </text>
                            <row class={styles.codeLineTokens}>
                              <For
                                each={line().tokens.map((tok, idx) => ({
                                  id: `${idx}-${tok.kind}`,
                                  tok,
                                }))}
                                keyed={(entry) => entry.id}
                              >
                                {(entry) => (
                                  <text
                                    documentSelection
                                    class={cx(styles.codeToken, tokenClass(entry().tok.kind))}
                                  >
                                    {entry().tok.text}
                                  </text>
                                )}
                              </For>
                            </row>
                          </row>
                        )}
                      </For>
                    </column>
                  </Show>

                  <Show when={contentType() === "text"}>
                    <text testId="clipboard-preview-text" documentSelection class={styles.textBody}>
                      {fullText()}
                    </text>
                  </Show>

                  <Show when={props.detail()?.text_truncated}>
                    <text class={styles.truncatedBanner}>
                      Showing first 64 KB of {formatByteSize(current().byte_len)}
                    </text>
                  </Show>
                </column>
              </scroll>

              <column testId="clipboard-info-panel" class={styles.infoPanel}>
                <text class={styles.infoHeader}>INFORMATION</text>
                <Show when={current().source_app_id}>
                  {(app) => (
                    <row class={styles.infoRow}>
                      <text class={styles.infoKey}>Source</text>
                      <text class={styles.infoVal}>{app()}</text>
                    </row>
                  )}
                </Show>
                <row class={styles.infoRow}>
                  <text class={styles.infoKey}>Content Type</text>
                  <text class={styles.infoVal}>{contentTypeLabel(current(), props.detail())}</text>
                </row>
                <Show when={metricsRow()}>
                  {(metric) => (
                    <row class={styles.infoRow}>
                      <text class={styles.infoKey}>{metric().label}</text>
                      <text data-tabular="true" class={styles.infoValMono}>
                        {metric().value}
                      </text>
                    </row>
                  )}
                </Show>
                <row class={styles.infoRow}>
                  <text class={styles.infoKey}>Size</text>
                  <text data-tabular="true" class={styles.infoValMono}>
                    {formatByteSize(current().byte_len)}
                  </text>
                </row>
                <Show when={copiedLabel()}>
                  {(label) => (
                    <row class={styles.infoRow}>
                      <text class={styles.infoKey}>Copied</text>
                      <text data-tabular="true" class={styles.infoValMono}>
                        {label()}
                      </text>
                    </row>
                  )}
                </Show>
                <Show when={current().tag}>
                  {(tag) => (
                    <row class={styles.infoRow}>
                      <text class={styles.infoKey}>Tag</text>
                      <row class={styles.tagValueWrap}>
                        <box
                          class={styles.tagDot}
                          style={{ backgroundColor: tagSwatchColor(tag()) }}
                        />
                        <text class={styles.infoVal}>{tagLabel(tag()) ?? tag()}</text>
                      </row>
                    </row>
                  )}
                </Show>
              </column>
            </>
          );
        }}
      </Show>
    </column>
  );
}
