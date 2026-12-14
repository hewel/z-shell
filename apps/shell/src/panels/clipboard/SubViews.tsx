import {
  cx,
  Show,
  TextArea,
  TextField,
  createMemo,
  createSignal,
  focus,
  type NativeChild,
  type NativeKeyEvent,
} from "@hewel/zgui";
import { M3Button } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import {
  MAX_QR_INPUT_BYTES,
  buildQrCanvasScene,
  encodeQrMatrix,
  parseSchemeHexToRgba,
} from "./qr.ts";
import styles from "./SubViews.module.css";

export function EditTextSubView(props: {
  readonly initialText: string;
  readonly targetMissing?: boolean;
  readonly error?: string | null;
  readonly onSave: (text: string) => void;
  readonly onCancel: () => void;
}): NativeChild {
  const [draft, setDraft] = createSignal(props.initialText);
  const effectiveError = () =>
    props.targetMissing
      ? "This entry was removed or evicted from history. Cancel to return."
      : (props.error ?? null);

  function onKeyDown(event: NativeKeyEvent): void {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
      return;
    }
    if (event.modifiers.control && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (props.targetMissing || draft().trim().length === 0) return;
      props.onSave(draft());
    }
  }

  return (
    <column testId="clipboard-edit-view" class={styles.subview} onKeyDown={onKeyDown}>
      <row class={styles.subviewHeader}>
        <row class={styles.subviewTitleRow}>
          <ShellIcon name="edit" size={16} color="var(--color-primary)" />
          <text class={styles.subviewTitle}>Edit clipboard content</text>
        </row>
        <text class={styles.subviewHint}>Ctrl+Enter to save · Esc to cancel</text>
      </row>
      <TextArea
        testId="clipboard-edit-textarea"
        ariaLabel="Clipboard content editor"
        value={draft()}
        onInput={(event) => setDraft(event.value)}
        class={styles.editorBox}
        ref={(node) => {
          focus(node);
        }}
      />
      <Show when={effectiveError()}>
        {(err) => (
          <text testId="clipboard-edit-error" class={styles.errorText}>
            {err()}
          </text>
        )}
      </Show>
      <row class={styles.buttonRow}>
        <M3Button
          testId="clipboard-edit-cancel"
          variant="neutral-tonal"
          size="sm"
          onClick={props.onCancel}
        >
          <text>Cancel</text>
        </M3Button>
        <M3Button
          testId="clipboard-edit-save"
          variant="filled"
          size="sm"
          disabled={Boolean(props.targetMissing) || draft().trim().length === 0}
          onClick={() => props.onSave(draft())}
        >
          <text>Save changes</text>
        </M3Button>
      </row>
    </column>
  );
}

export function RenameTitleSubView(props: {
  readonly initialTitle: string;
  readonly targetMissing?: boolean;
  readonly error?: string | null;
  readonly onSave: (title: string | null) => void;
  readonly onCancel: () => void;
}): NativeChild {
  const [title, setTitle] = createSignal(props.initialTitle);
  const effectiveError = () =>
    props.targetMissing
      ? "This entry was removed or evicted from history. Cancel to return."
      : (props.error ?? null);

  function submit(): void {
    if (props.targetMissing) return;
    const trimmed = title().trim();
    props.onSave(trimmed.length > 0 ? trimmed : null);
  }

  function onKeyDown(event: NativeKeyEvent): void {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
      return;
    }
    if (event.key === "Enter" && !event.modifiers.shift) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  }

  return (
    <column testId="clipboard-rename-view" class={styles.subview} onKeyDown={onKeyDown}>
      <row class={styles.subviewHeader}>
        <row class={styles.subviewTitleRow}>
          <ShellIcon name="edit" size={16} color="var(--color-primary)" />
          <text class={styles.subviewTitle}>Set custom title</text>
        </row>
        <text class={styles.subviewHint}>Enter to save · Leave blank to clear</text>
      </row>
      <row class={styles.renameFieldWrap}>
        <TextField
          testId="clipboard-rename-input"
          ariaLabel="Custom title"
          placeholder="Optional title for quick search..."
          value={title()}
          onInput={(event) => setTitle(event.value)}
          class={cx("zs-input", styles.renameField)}
          ref={(node) => {
            focus(node);
          }}
        />
      </row>
      <Show when={effectiveError()}>
        {(err) => (
          <text testId="clipboard-rename-error" class={styles.errorText}>
            {err()}
          </text>
        )}
      </Show>
      <row class={styles.buttonRow}>
        <Show when={props.initialTitle.length > 0}>
          <M3Button
            testId="clipboard-rename-clear"
            variant="neutral-tonal"
            size="sm"
            disabled={Boolean(props.targetMissing)}
            onClick={() => props.onSave(null)}
          >
            <text>Clear title</text>
          </M3Button>
        </Show>
        <M3Button
          testId="clipboard-rename-cancel"
          variant="neutral-tonal"
          size="sm"
          onClick={props.onCancel}
        >
          <text>Cancel</text>
        </M3Button>
        <M3Button
          testId="clipboard-rename-save"
          variant="filled"
          size="sm"
          disabled={Boolean(props.targetMissing)}
          onClick={submit}
        >
          <text>Save title</text>
        </M3Button>
      </row>
    </column>
  );
}

export function QrCodeSubView(props: {
  readonly text: string;
  readonly onBack: () => void;
}): NativeChild {
  const { theme } = useShellStore();
  const matrix = createMemo(() => encodeQrMatrix(props.text));
  const scene = createMemo(() => {
    const m = matrix();
    if (!m) return null;
    const scheme = theme.data()?.scheme;
    const fg = parseSchemeHexToRgba(scheme?.on_surface, [24, 24, 27, 255]);
    const bg = parseSchemeHexToRgba(scheme?.surface_container_lowest, [255, 255, 255, 255]);
    // Keep QR scanner contrast high even in dark themes by inverting module/quiet colors if dark
    const isDark = theme.data()?.dark ?? true;
    const qrFg = isDark ? parseSchemeHexToRgba(scheme?.inverse_on_surface, [18, 18, 20, 255]) : fg;
    const qrBg = isDark ? parseSchemeHexToRgba(scheme?.inverse_surface, [244, 244, 248, 255]) : bg;
    return buildQrCanvasScene(m, 240, qrFg, qrBg);
  });

  return (
    <column testId="clipboard-qr-view" class={styles.subview}>
      <row class={styles.subviewHeader}>
        <row class={styles.subviewTitleRow}>
          <ShellIcon name="gridView" size={16} color="var(--color-primary)" />
          <text class={styles.subviewTitle}>QR Code</text>
        </row>
        <M3Button
          testId="clipboard-qr-back"
          variant="neutral-tonal"
          size="sm"
          onClick={props.onBack}
        >
          <text>Back (Esc)</text>
        </M3Button>
      </row>
      <column class={styles.qrCenter}>
        <Show
          when={scene()}
          fallback={
            <text class={styles.subviewHint}>
              Content exceeds the {MAX_QR_INPUT_BYTES}-byte inline QR limit.
            </text>
          }
        >
          {(canvasScene) => (
            <vector testId="clipboard-qr-canvas" canvas={canvasScene()} class={styles.qrCanvas} />
          )}
        </Show>
        <text class={styles.qrCaption}>{props.text.replace(/[\r\n]+/g, " ")}</text>
      </column>
    </column>
  );
}
