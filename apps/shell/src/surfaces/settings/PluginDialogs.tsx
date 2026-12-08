import {
  For,
  Show,
  TextField,
  createEffect,
  createSignal,
  registerDismissLayer,
  trapFocus,
  type Accessor,
  type NativeChild,
  type NativeNode,
} from "@hewel/zgui";
import {
  M3Button,
  M3Collapsible,
  M3DialogShell,
  M3IconButton,
  M3SegmentedControl,
  M3Switch,
} from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import {
  createEnterProgress,
  dialogMotionStyle,
  popoverContentMotionStyle,
  scrimBackdrop,
  useMotionScheme,
} from "../../motion.ts";
import { useShellStore } from "../../store.ts";
import { describePluginBusPermissions, describePluginHostCapabilities } from "../../topics.ts";
import type {
  CapabilityBundle,
  CatalogSourceListItem,
  CatalogSourceSettingsEntry,
  PluginAuditResponse,
  PluginSourceKind,
  StagedInstallResponse,
  StagedUpgradeResponse,
} from "../../topics.ts";
import styles from "./PluginDialogs.module.css";

export type ApprovalReviewRequest =
  | { readonly kind: "staged-install"; readonly response: StagedInstallResponse }
  | { readonly kind: "staged-upgrade"; readonly response: StagedUpgradeResponse }
  | { readonly kind: "audit-approve"; readonly audit: PluginAuditResponse };

function PluginDialogModal(props: {
  readonly testId: string;
  readonly ariaLabel: string;
  readonly width: number;
  readonly error?: boolean;
  readonly busy: Accessor<boolean>;
  readonly onClose: () => void;
  readonly children: NativeChild;
}): NativeChild {
  const { theme } = useShellStore();
  const dark = () => theme.data()?.dark ?? true;
  const scheme = useMotionScheme();
  const enterSpatial = createEnterProgress("defaultSpatial", { scheme });
  const enterOpacity = createEnterProgress("defaultEffects", { scheme });
  const [cardNode, setCardNode] = createSignal<NativeNode | null>(null);

  const requestClose = () => {
    if (!props.busy()) props.onClose();
  };

  createEffect(cardNode, (node) => {
    if (!node) return;
    const releaseFocus = trapFocus(node, { wrap: true, autoFocus: true, restore: false });
    const dismiss = registerDismissLayer(node, requestClose, {
      layer: "modal",
      dismissOnOutsidePress: false,
      dismissOnEscape: true,
    });
    return () => {
      dismiss.dispose();
      releaseFocus();
    };
  });

  return (
    <box
      testId={`${props.testId}-backdrop`}
      class={styles.backdrop}
      style={{ backgroundColor: scrimBackdrop(52, enterOpacity(), dark()) }}
      onClick={requestClose}
    >
      <M3DialogShell
        testId={props.testId}
        ariaLabel={props.ariaLabel}
        error={Boolean(props.error)}
        ref={setCardNode}
        style={{
          width: `${props.width}px`,
          ...dialogMotionStyle(enterSpatial(), {
            opacity: enterOpacity(),
            reduced: scheme() === "reduced",
            fromScale: 0.95,
            fromY: 10,
          }),
        }}
      >
        <column
          class={styles.dialogInner}
          style={popoverContentMotionStyle(enterSpatial(), enterOpacity(), scheme() === "reduced")}
        >
          {props.children}
        </column>
      </M3DialogShell>
    </box>
  );
}

function CapabilitySummaryBox(props: {
  readonly sourceIdentity: string;
  readonly digest: string;
  readonly capabilities: CapabilityBundle;
  readonly netAddedHost?: CapabilityBundle["host"];
}): NativeChild {
  const hostItems = () => describePluginHostCapabilities(props.capabilities.host);
  const busItems = () => describePluginBusPermissions(props.capabilities.bus);
  const netAddedHostItems = () =>
    props.netAddedHost ? describePluginHostCapabilities(props.netAddedHost) : [];

  return (
    <column class={styles.capabilityBox}>
      <row class={styles.capabilityHeaderRow}>
        <text class={styles.capabilityTitle}>Declared capabilities</text>
        <Show when={netAddedHostItems().length > 0}>
          <box class={styles.netNewBadge}>
            <text data-tabular="true" class={styles.netNewBadgeText}>
              {`+${netAddedHostItems().length} net-new host`}
            </text>
          </box>
        </Show>
      </row>

      <row class={styles.detailRow}>
        <text class={styles.detailKey}>Source</text>
        <text class={styles.detailValue}>{props.sourceIdentity}</text>
      </row>

      <row class={styles.detailRow}>
        <text class={styles.detailKey}>SHA-256 digest</text>
        <text class={styles.detailValue}>{props.digest}</text>
      </row>

      <row class={styles.detailRow}>
        <text data-tabular="true" class={styles.detailKey}>
          {`Host (${hostItems().length})`}
        </text>
        <text class={styles.detailValueWrap}>{hostItems().join(", ") || "none"}</text>
      </row>

      <row class={styles.detailRow}>
        <text data-tabular="true" class={styles.detailKey}>
          {`Bus (${busItems().length})`}
        </text>
        <text class={styles.detailValueWrap}>{busItems().join(", ") || "none"}</text>
      </row>

      <Show when={netAddedHostItems().length > 0}>
        <text class={styles.monoError}>
          {`Net new host permissions: ${netAddedHostItems().join(", ")}`}
        </text>
      </Show>
    </column>
  );
}

export function ApprovalReviewDialog(props: {
  readonly request: ApprovalReviewRequest;
  readonly onClose: () => void;
  readonly onCompleted: () => void;
}): NativeChild {
  const { invokeHostResult } = useShellStore();
  const [busy, setBusy] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [allowUnrevoke, setAllowUnrevoke] = createSignal(false);
  const [approveOnCommit, setApproveOnCommit] = createSignal(true);

  const meta = () => {
    switch (props.request.kind) {
      case "staged-install": {
        const s = props.request.response.staged;
        return {
          title: `Review install · ${s.name}`,
          subtitle: `${s.id} · v${s.version}`,
          sourceIdentity: s.source_identity,
          digest: s.content_digest,
          capabilities: s.requested_capabilities,
          netAddedHost: s.net_added_host_capabilities,
          revoked: false,
          confirmLabel: approveOnCommit() ? "Approve & install" : "Install disabled",
        };
      }
      case "staged-upgrade": {
        const s = props.request.response.staged;
        return {
          title: `Review upgrade · ${s.name}`,
          subtitle: `${s.id} · ${s.from_version} → ${s.to_version}`,
          sourceIdentity: s.source_identity,
          digest: s.to_digest,
          capabilities: props.request.response.requested_capabilities,
          netAddedHost: s.net_added_host_capabilities,
          revoked: s.was_revoked,
          confirmLabel: "Approve & upgrade",
        };
      }
      case "audit-approve": {
        const a = props.request.audit;
        return {
          title: `Approve permissions · ${a.plugin.name}`,
          subtitle: `${a.plugin.id} · v${a.plugin.version}`,
          sourceIdentity: a.plugin.source_identity,
          digest: a.current_content_digest,
          capabilities: a.requested_capabilities,
          netAddedHost: a.net_added_host_capabilities,
          revoked: a.plugin.revoked,
          confirmLabel: "Approve",
        };
      }
    }
  };

  const submit = async () => {
    if (busy()) return;
    setBusy(true);
    setErrorMsg(null);
    let res: { readonly ok: boolean; readonly error?: string };
    if (props.request.kind === "staged-install") {
      const r = props.request.response;
      res = await invokeHostResult("plugins.commit-install", {
        stage_token: r.stage_token,
        expected_source_identity: r.staged.source_identity,
        expected_content_digest: r.staged.content_digest,
        expected_capabilities: r.staged.requested_capabilities,
        approve_on_commit: approveOnCommit(),
      });
    } else if (props.request.kind === "staged-upgrade") {
      const r = props.request.response;
      res = await invokeHostResult("plugins.commit-upgrade", {
        stage_token: r.stage_token,
        expected_from_digest: r.staged.from_digest,
        expected_to_digest: r.staged.to_digest,
        expected_capabilities: r.requested_capabilities,
        approval_mode: "approve_expanded",
        allow_unrevoke: allowUnrevoke(),
      });
    } else {
      const a = props.request.audit;
      res = await invokeHostResult("plugins.approve", {
        id: a.plugin.id,
        expected_source_identity: a.plugin.source_identity,
        expected_content_digest: a.current_content_digest,
        expected_capabilities: a.requested_capabilities,
        allow_unrevoke: allowUnrevoke(),
      });
    }
    setBusy(false);
    if (!res.ok) {
      setErrorMsg(res.error ?? "Plugin approval failed");
      return;
    }
    props.onCompleted();
    props.onClose();
  };

  const closeIfIdle = () => {
    if (!busy()) props.onClose();
  };

  return (
    <PluginDialogModal
      testId="plugin-approval-dialog"
      ariaLabel={meta().title}
      width={480}
      error={Boolean(errorMsg())}
      busy={busy}
      onClose={props.onClose}
    >
      <row class={styles.headerRow}>
        <row class={styles.headerLead}>
          <box ariaHidden class={styles.shieldBadge}>
            <ShellIcon name="shield" size={18} color="var(--color-on-primary-container)" />
          </box>
          <column class={styles.dialogHeader}>
            <text role="heading" class={styles.dialogTitle}>
              {meta().title}
            </text>
            <text class={styles.monoMutedClipped}>{meta().subtitle}</text>
          </column>
        </row>
        <M3IconButton
          testId="plugin-approval-close"
          ariaLabel="Close approval dialog"
          variant="standard"
          size="sm"
          disabled={busy()}
          onClick={closeIfIdle}
        >
          <ShellIcon name="close" size={14} color="var(--color-on-surface-variant)" />
        </M3IconButton>
      </row>

      <row class={styles.trustBanner}>
        <ShellIcon name="warning" size={16} color="var(--color-on-error-container)" />
        <text class={styles.trustBannerText}>
          Plugins compose directly into the shared shell bundle and share host trust once enabled
          and built.
        </text>
      </row>

      <CapabilitySummaryBox
        sourceIdentity={meta().sourceIdentity}
        digest={meta().digest}
        capabilities={meta().capabilities}
        netAddedHost={meta().netAddedHost}
      />

      <Show when={props.request.kind === "staged-install"}>
        <row class={styles.switchRow}>
          <column class={styles.switchTextCol}>
            <text class={styles.switchLabel}>Approve capabilities immediately</text>
            <text class={styles.switchDetail}>
              Allow this staged digest to be enabled after commit
            </text>
          </column>
          <M3Switch
            testId="plugin-approve-on-commit-switch"
            ariaLabel="Approve capabilities on commit"
            disabled={busy()}
            checked={approveOnCommit()}
            onToggle={() => setApproveOnCommit((v) => !v)}
          />
        </row>
      </Show>

      <Show when={meta().revoked}>
        <row class={styles.switchRow}>
          <column class={styles.switchTextCol}>
            <text class={styles.switchLabelError}>Plugin is currently revoked</text>
            <text class={styles.switchDetail}>Explicitly allow un-revoke before approving</text>
          </column>
          <M3Switch
            testId="plugin-allow-unrevoke-switch"
            ariaLabel="Allow unrevoke"
            disabled={busy()}
            checked={allowUnrevoke()}
            onToggle={() => setAllowUnrevoke((v) => !v)}
          />
        </row>
      </Show>

      <Show when={errorMsg()}>
        {(err) => (
          <text testId="plugin-approval-error" class={styles.errorText}>
            {err()}
          </text>
        )}
      </Show>

      <row class={styles.dialogActions}>
        <M3Button
          testId="plugin-approval-cancel"
          variant="neutral-tonal"
          size="sm"
          disabled={busy()}
          onClick={closeIfIdle}
        >
          <text>Cancel</text>
        </M3Button>
        <M3Button
          testId="plugin-approval-confirm"
          variant="filled"
          size="sm"
          disabled={busy() || (meta().revoked && !allowUnrevoke())}
          onClick={() => void submit()}
        >
          <ShellIcon name="check" size={14} color="var(--color-on-primary)" />
          <text class={styles.onPrimaryText}>{busy() ? "Working…" : meta().confirmLabel}</text>
        </M3Button>
      </row>
    </PluginDialogModal>
  );
}

const CUSTOM_KINDS = [
  { id: "path", label: "Local path", testId: "plugin-install-kind-path" },
  { id: "git", label: "Git URL", testId: "plugin-install-kind-git" },
  { id: "archive", label: "Archive", testId: "plugin-install-kind-archive" },
] as const;

export function InstallCustomDialog(props: {
  readonly onClose: () => void;
  readonly onStaged: (req: ApprovalReviewRequest) => void;
}): NativeChild {
  const { invokeHostResult } = useShellStore();
  const [kind, setKind] = createSignal<"path" | "git" | "archive">("path");
  const [location, setLocation] = createSignal("");
  const [refName, setRefName] = createSignal("");
  const [subdir, setSubdir] = createSignal("");
  const [sha256, setSha256] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);

  const stage = async () => {
    if (busy()) return;
    const loc = location().trim();
    if (!loc) {
      setErrorMsg("Enter a path or URL");
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    const payload =
      kind() === "path"
        ? { kind: "path", path: loc }
        : kind() === "git"
          ? {
              kind: "git",
              url: loc,
              ...(refName().trim() ? { ref_name: refName().trim() } : {}),
              ...(subdir().trim() ? { subdir: subdir().trim() } : {}),
            }
          : { kind: "archive", url: loc, sha256: sha256().trim() };
    const res = await invokeHostResult("plugins.stage-install", payload);
    setBusy(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    const staged = res.result.data as StagedInstallResponse | undefined;
    if (!staged) {
      setErrorMsg("Unexpected empty staging response");
      return;
    }
    props.onStaged({ kind: "staged-install", response: staged });
  };

  const closeIfIdle = () => {
    if (!busy()) props.onClose();
  };

  return (
    <PluginDialogModal
      testId="plugin-install-custom-dialog"
      ariaLabel="Install from local or Git"
      width={460}
      error={Boolean(errorMsg())}
      busy={busy}
      onClose={props.onClose}
    >
      <row class={styles.headerRow}>
        <column class={styles.dialogHeader}>
          <text role="heading" class={styles.dialogTitle}>
            Install from local or Git
          </text>
          <text class={styles.dialogSubtitle}>
            Stages plugin files and computes SHA-256 before approval.
          </text>
        </column>
        <M3IconButton
          testId="plugin-install-custom-close"
          ariaLabel="Close install dialog"
          variant="standard"
          size="sm"
          disabled={busy()}
          onClick={closeIfIdle}
        >
          <ShellIcon name="close" size={14} color="var(--color-on-surface-variant)" />
        </M3IconButton>
      </row>

      <M3SegmentedControl
        ariaLabel="Install source kind"
        options={CUSTOM_KINDS}
        value={kind()}
        onChange={(next) => {
          if (!busy()) setKind(next);
        }}
      />

      <column class={styles.fieldGroup}>
        <text class={styles.fieldLabel}>
          {kind() === "path"
            ? "Absolute directory containing plugin.toml"
            : kind() === "git"
              ? "Repository URL"
              : "Archive URL or path (.tar.gz / .tar.zst)"}
        </text>
        <TextField
          testId="plugin-install-location-input"
          ariaLabel="Plugin location"
          disabled={busy()}
          placeholder={
            kind() === "path" ? "/home/user/my-plugin" : "https://example.com/plugin.git"
          }
          value={location()}
          onInput={(ev) => setLocation(ev.value)}
          class={styles.input}
        />
      </column>

      <Show when={kind() === "git"}>
        <row class={styles.fieldRow}>
          <column class={styles.fieldGroupGrow}>
            <text class={styles.fieldLabel}>Git ref (tag / commit)</text>
            <TextField
              testId="plugin-install-ref-input"
              ariaLabel="Git ref"
              disabled={busy()}
              placeholder="main"
              value={refName()}
              onInput={(ev) => setRefName(ev.value)}
              class={styles.input}
            />
          </column>
          <column class={styles.fieldGroupGrow}>
            <text class={styles.fieldLabel}>Subdirectory (optional)</text>
            <TextField
              testId="plugin-install-subdir-input"
              ariaLabel="Git subdir"
              disabled={busy()}
              placeholder="plugins/demo"
              value={subdir()}
              onInput={(ev) => setSubdir(ev.value)}
              class={styles.input}
            />
          </column>
        </row>
      </Show>

      <Show when={kind() === "archive"}>
        <column class={styles.fieldGroup}>
          <text class={styles.fieldLabel}>Expected SHA-256</text>
          <TextField
            testId="plugin-install-sha256-input"
            ariaLabel="Archive sha256"
            disabled={busy()}
            placeholder="sha256:..."
            value={sha256()}
            onInput={(ev) => setSha256(ev.value)}
            class={styles.input}
          />
        </column>
      </Show>

      <Show when={errorMsg()}>
        {(err) => (
          <text testId="plugin-install-custom-error" class={styles.errorText}>
            {err()}
          </text>
        )}
      </Show>

      <row class={styles.dialogActions}>
        <M3Button
          testId="plugin-install-custom-cancel"
          variant="neutral-tonal"
          size="sm"
          disabled={busy()}
          onClick={closeIfIdle}
        >
          <text>Cancel</text>
        </M3Button>
        <M3Button
          testId="plugin-install-custom-stage"
          variant="filled"
          size="sm"
          disabled={busy()}
          onClick={() => void stage()}
        >
          <ShellIcon name="check" size={14} color="var(--color-on-primary)" />
          <text class={styles.onPrimaryText}>{busy() ? "Staging…" : "Stage & review"}</text>
        </M3Button>
      </row>
    </PluginDialogModal>
  );
}

const SOURCE_KINDS: readonly { readonly id: PluginSourceKind; readonly label: string }[] = [
  { id: "https_json", label: "HTTPS JSON" },
  { id: "git_json", label: "Git JSON" },
  { id: "local_file", label: "Local file" },
];

export function SourcesDialog(props: {
  readonly onClose: () => void;
  readonly onUpdated: () => void;
}): NativeChild {
  const { hostClient, invokeHostResult } = useShellStore();
  const [items, setItems] = createSignal<readonly CatalogSourceListItem[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const [newId, setNewId] = createSignal("");
  const [newName, setNewName] = createSignal("");
  const [newKind, setNewKind] = createSignal<PluginSourceKind>("https_json");
  const [newUrl, setNewUrl] = createSignal("");

  const loadSources = async () => {
    const res = await invokeHostResult("plugins.sources.list", {});
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    const payload = res.result.data as
      | { readonly sources?: readonly CatalogSourceListItem[] }
      | undefined;
    setItems(payload?.sources ?? []);
  };

  createEffect(
    () => hostClient(),
    (client) => {
      if (client) void loadSources();
    },
  );

  const saveSources = async (sources: readonly CatalogSourceSettingsEntry[]) => {
    if (busy()) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await invokeHostResult("settings.patch", { plugins: { sources } });
    if (!res.ok) {
      setBusy(false);
      setErrorMsg(res.error);
      return;
    }
    await loadSources();
    setBusy(false);
    props.onUpdated();
  };

  const toggleSource = (id: string) => {
    const next = items().map((entry) =>
      entry.source.id === id ? { ...entry.source, enabled: !entry.source.enabled } : entry.source,
    );
    void saveSources(next);
  };

  const removeSource = (id: string) => {
    const next = items()
      .filter((entry) => entry.source.id !== id)
      .map((entry) => entry.source);
    void saveSources(next);
  };

  const addSource = () => {
    const id = newId().trim();
    const name = newName().trim() || id;
    const url = newUrl().trim();
    if (!id || !url) {
      setErrorMsg("Source ID and URL/path are required");
      return;
    }
    const entry: CatalogSourceSettingsEntry = {
      id,
      name,
      kind: newKind(),
      url,
      enabled: true,
      priority: 100,
    };
    const next = [...items().map((i) => i.source), entry];
    setAdding(false);
    setNewId("");
    setNewName("");
    setNewUrl("");
    void saveSources(next);
  };

  const enabledCount = () => items().filter((item) => item.source.enabled).length;
  const disabledCount = () => items().length - enabledCount();
  const closeIfIdle = () => {
    if (!busy()) props.onClose();
  };

  return (
    <PluginDialogModal
      testId="plugin-sources-dialog"
      ariaLabel="Plugin catalog sources"
      width={504}
      error={Boolean(errorMsg())}
      busy={busy}
      onClose={props.onClose}
    >
      <row class={styles.sourcesHeader}>
        <column class={styles.dialogHeader}>
          <text role="heading" class={styles.dialogTitle}>
            Plugin catalog sources
          </text>
          <text class={styles.dialogSubtitle}>HTTPS JSON, Git JSON, and local file feeds</text>
        </column>
        <M3Button
          testId="plugin-sources-add-toggle"
          ariaLabel="Add catalog source"
          variant="accent-tonal"
          size="sm"
          disabled={busy()}
          onClick={() => setAdding((v) => !v)}
        >
          <ShellIcon name="add" size={14} color="var(--color-on-primary-container)" />
          <text>Add source</text>
        </M3Button>
      </row>

      <M3Collapsible open={adding()} estimatedHeight={176}>
        <column class={styles.addSourceForm}>
          <M3SegmentedControl
            ariaLabel="Source kind"
            compact
            options={SOURCE_KINDS}
            value={newKind()}
            onChange={(next) => {
              if (!busy()) setNewKind(next);
            }}
          />
          <row class={styles.fieldRow}>
            <box class={styles.grow}>
              <TextField
                testId="plugin-sources-id-input"
                ariaLabel="Source ID"
                disabled={busy()}
                placeholder="slug-id"
                value={newId()}
                onInput={(ev) => setNewId(ev.value)}
                class={styles.input}
              />
            </box>
            <box class={styles.grow}>
              <TextField
                testId="plugin-sources-name-input"
                ariaLabel="Source Name"
                disabled={busy()}
                placeholder="Display name"
                value={newName()}
                onInput={(ev) => setNewName(ev.value)}
                class={styles.input}
              />
            </box>
          </row>
          <TextField
            testId="plugin-sources-url-input"
            ariaLabel="Source URL"
            disabled={busy()}
            placeholder="https://... or /path/to/catalog-v1.json"
            value={newUrl()}
            onInput={(ev) => setNewUrl(ev.value)}
            class={styles.input}
          />
          <row class={styles.dialogActions}>
            <M3Button variant="text" size="sm" disabled={busy()} onClick={() => setAdding(false)}>
              <text>Cancel</text>
            </M3Button>
            <M3Button
              testId="plugin-sources-save-btn"
              variant="filled"
              size="sm"
              disabled={busy()}
              onClick={addSource}
            >
              <text class={styles.onPrimaryText}>Save</text>
            </M3Button>
          </row>
        </column>
      </M3Collapsible>

      <scroll class={styles.sourcesScroll}>
        <column class={styles.sourcesList}>
          <For
            each={items()}
            keyed={(item) => item.source.id}
            fallback={
              <text class={styles.emptySourcesText}>
                No catalog sources configured in settings.toml
              </text>
            }
          >
            {(entry) => (
              <row testId={`plugin-source-row-${entry().source.id}`} class={styles.sourceRow}>
                <column class={styles.sourceInfo}>
                  <row class={styles.sourceTitleRow}>
                    <text class={styles.sourceName}>{entry().source.name}</text>
                    <box class={styles.sourceBadge} data-cached={entry().cached ? "true" : null}>
                      <text class={styles.sourceBadgeText}>
                        {entry().cached ? "Cached" : "Uncached"}
                      </text>
                    </box>
                  </row>
                  <text class={styles.monoMutedClipped}>
                    {`${entry().source.kind} · ${entry().source.url}`}
                  </text>
                </column>
                <M3Switch
                  ariaLabel={`Enable source ${entry().source.id}`}
                  disabled={busy()}
                  checked={entry().source.enabled}
                  onToggle={() => toggleSource(entry().source.id)}
                />
                <M3IconButton
                  testId={`plugin-source-remove-${entry().source.id}`}
                  ariaLabel={`Remove source ${entry().source.id}`}
                  variant="standard"
                  size="sm"
                  disabled={busy()}
                  onClick={() => removeSource(entry().source.id)}
                >
                  <ShellIcon name="trash" size={14} color="var(--color-error)" />
                </M3IconButton>
              </row>
            )}
          </For>
        </column>
      </scroll>

      <Show when={errorMsg()}>
        {(err) => (
          <text testId="plugin-sources-error" class={styles.errorText}>
            {err()}
          </text>
        )}
      </Show>

      <row class={styles.sourcesFooter}>
        <text data-tabular="true" class={styles.sourcesSummary}>
          {`${enabledCount()} enabled · ${disabledCount()} disabled`}
        </text>
        <M3Button
          testId="plugin-sources-close"
          variant="filled"
          size="sm"
          disabled={busy()}
          onClick={closeIfIdle}
        >
          <ShellIcon name="check" size={14} color="var(--color-on-primary)" />
          <text class={styles.onPrimaryText}>Done</text>
        </M3Button>
      </row>
    </PluginDialogModal>
  );
}
