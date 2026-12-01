import {
  Button,
  For,
  Show,
  TextField,
  createEffect,
  createSignal,
  type NativeChild,
} from "@hewel/zgui";
import { M3Button, M3DialogShell, M3SegmentedControl, M3Switch } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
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

function CapabilitySummaryBox(props: {
  readonly capabilities: CapabilityBundle;
  readonly netAddedHost?: CapabilityBundle["host"];
}): NativeChild {
  const hostItems = () => describePluginHostCapabilities(props.capabilities.host);
  const busItems = () => describePluginBusPermissions(props.capabilities.bus);
  const netAddedHost = () =>
    props.netAddedHost ? describePluginHostCapabilities(props.netAddedHost).join(", ") : "";
  return (
    <column class={styles.capabilityBox}>
      <text class={styles.capabilityTitle}>Requested capabilities</text>
      <text class={styles.monoMuted}>
        {`Host (${hostItems().length}): ${hostItems().join(", ") || "none"}`}
      </text>
      <text class={styles.monoMuted}>
        {`Bus (${busItems().length}): ${busItems().join(", ") || "none"}`}
      </text>
      <Show when={netAddedHost()}>
        <text class={styles.monoError}>{`Net new host permissions: ${netAddedHost()}`}</text>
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
          subtitle: `${s.id} v${s.version}`,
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
          subtitle: `${s.id} ${s.from_version} → ${s.to_version}`,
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
          subtitle: `${a.plugin.id} v${a.plugin.version}`,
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

  return (
    <box class={styles.backdrop} onClick={() => props.onClose()}>
      <M3DialogShell
        testId="plugin-approval-dialog"
        ariaLabel={meta().title}
        error={Boolean(errorMsg())}
        style={{ width: "492px" }}
      >
        <column class={styles.dialogHeader}>
          <text role="heading" class={styles.dialogTitle}>
            {meta().title}
          </text>
          <text class={styles.monoMuted}>{meta().subtitle}</text>
        </column>

        <row class={styles.trustBanner}>
          <ShellIcon name="shield" size={16} color="var(--color-on-primary-container)" />
          <text class={styles.trustBannerText}>
            Plugins compose directly into the shared shell bundle and share host trust once enabled
            and built.
          </text>
        </row>

        <column class={styles.provenanceBox}>
          <text class={styles.monoMutedClipped}>{`Source: ${meta().sourceIdentity}`}</text>
          <text class={styles.monoMutedClipped}>{`Digest: ${meta().digest}`}</text>
        </column>

        <CapabilitySummaryBox
          capabilities={meta().capabilities}
          netAddedHost={meta().netAddedHost}
        />

        <Show when={props.request.kind === "staged-install"}>
          <row class={styles.switchRow}>
            <text class={styles.switchLabel}>Approve capabilities immediately</text>
            <M3Switch
              testId="plugin-approve-on-commit-switch"
              ariaLabel="Approve capabilities on commit"
              checked={approveOnCommit()}
              onToggle={() => setApproveOnCommit((v) => !v)}
            />
          </row>
        </Show>

        <Show when={meta().revoked}>
          <row class={styles.switchRow}>
            <text class={styles.switchLabelError}>
              Plugin is currently revoked · Explicitly allow un-revoke
            </text>
            <M3Switch
              testId="plugin-allow-unrevoke-switch"
              ariaLabel="Allow unrevoke"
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
            variant="text"
            size="sm"
            onClick={props.onClose}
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
            <text class={styles.onPrimaryText}>{busy() ? "Working…" : meta().confirmLabel}</text>
          </M3Button>
        </row>
      </M3DialogShell>
    </box>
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

  return (
    <box class={styles.backdrop} onClick={() => props.onClose()}>
      <M3DialogShell
        testId="plugin-install-custom-dialog"
        ariaLabel="Install custom plugin"
        style={{ width: "460px" }}
      >
        <text role="heading" class={styles.dialogTitle}>
          Install local or custom plugin
        </text>
        <M3SegmentedControl
          ariaLabel="Install source kind"
          options={CUSTOM_KINDS}
          value={kind()}
          onChange={setKind}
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
              <text class={styles.fieldLabel}>Ref / Tag (optional)</text>
              <TextField
                ariaLabel="Git ref"
                placeholder="main"
                value={refName()}
                onInput={(ev) => setRefName(ev.value)}
                class={styles.input}
              />
            </column>
            <column class={styles.fieldGroupGrow}>
              <text class={styles.fieldLabel}>Subdir (optional)</text>
              <TextField
                ariaLabel="Git subdir"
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
              ariaLabel="Archive sha256"
              placeholder="sha256:..."
              value={sha256()}
              onInput={(ev) => setSha256(ev.value)}
              class={styles.input}
            />
          </column>
        </Show>

        <Show when={errorMsg()}>{(err) => <text class={styles.errorText}>{err()}</text>}</Show>

        <row class={styles.dialogActions}>
          <M3Button
            testId="plugin-install-custom-cancel"
            variant="text"
            size="sm"
            onClick={props.onClose}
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
            <text class={styles.onPrimaryText}>{busy() ? "Staging…" : "Stage & review"}</text>
          </M3Button>
        </row>
      </M3DialogShell>
    </box>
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
    setErrorMsg(null);
    const res = await invokeHostResult("settings.patch", { plugins: { sources } });
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    await loadSources();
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

  return (
    <box class={styles.backdrop} onClick={() => props.onClose()}>
      <M3DialogShell
        testId="plugin-sources-dialog"
        ariaLabel="Catalog sources"
        style={{ width: "520px" }}
      >
        <row class={styles.sourcesHeader}>
          <text role="heading" class={styles.dialogTitle}>
            Catalog sources
          </text>
          <Button
            testId="plugin-sources-add-toggle"
            ariaLabel="Add catalog source"
            onClick={() => setAdding((v) => !v)}
            class={styles.addSourceButton}
          >
            <ShellIcon name="add" size={14} color="var(--color-primary)" />
            <text>Add source</text>
          </Button>
        </row>

        <Show when={adding()}>
          <column class={styles.addSourceForm}>
            <M3SegmentedControl
              ariaLabel="Source kind"
              compact
              options={SOURCE_KINDS}
              value={newKind()}
              onChange={setNewKind}
            />
            <row class={styles.fieldRow}>
              <box class={styles.grow}>
                <TextField
                  ariaLabel="Source ID"
                  placeholder="slug-id"
                  value={newId()}
                  onInput={(ev) => setNewId(ev.value)}
                  class={styles.input}
                />
              </box>
              <box class={styles.grow}>
                <TextField
                  ariaLabel="Source Name"
                  placeholder="Display name"
                  value={newName()}
                  onInput={(ev) => setNewName(ev.value)}
                  class={styles.input}
                />
              </box>
            </row>
            <TextField
              ariaLabel="Source URL"
              placeholder="https://... or /path/to/catalog-v1.json"
              value={newUrl()}
              onInput={(ev) => setNewUrl(ev.value)}
              class={styles.input}
            />
            <row class={styles.dialogActions}>
              <M3Button variant="text" size="sm" onClick={() => setAdding(false)}>
                <text>Cancel</text>
              </M3Button>
              <M3Button variant="filled" size="sm" onClick={addSource}>
                <text class={styles.onPrimaryText}>Save</text>
              </M3Button>
            </row>
          </column>
        </Show>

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
                      <text class={styles.sourceBadge}>
                        {entry().cached ? "Cached" : "Uncached"}
                      </text>
                    </row>
                    <text class={styles.monoMutedClipped}>{entry().source.url}</text>
                  </column>
                  <M3Switch
                    ariaLabel={`Enable source ${entry().source.id}`}
                    checked={entry().source.enabled}
                    onToggle={() => toggleSource(entry().source.id)}
                  />
                  <M3Button
                    variant="text"
                    danger
                    size="sm"
                    onClick={() => removeSource(entry().source.id)}
                  >
                    <text>Remove</text>
                  </M3Button>
                </row>
              )}
            </For>
          </column>
        </scroll>

        <Show when={errorMsg()}>{(err) => <text class={styles.errorText}>{err()}</text>}</Show>

        <row class={styles.sourcesFooter}>
          <M3Button
            testId="plugin-sources-close"
            variant="accent-tonal"
            size="sm"
            onClick={props.onClose}
          >
            <text>Done</text>
          </M3Button>
        </row>
      </M3DialogShell>
    </box>
  );
}
