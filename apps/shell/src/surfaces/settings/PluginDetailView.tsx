import {
  Button,
  For,
  Image,
  Show,
  createEffect,
  createMemo,
  createSignal,
  type Accessor,
  type NativeChild,
} from "@hewel/zgui";
import { M3Button, M3SegmentedControl } from "@z-shell/sdk/primitives";
import { useDaemonMedia } from "@z-shell/sdk/zgui";
import { ShellIcon } from "../../icons.tsx";
import { useShellStore } from "../../store.ts";
import type { MediaRef } from "@z-shell/sdk";
import { describePluginBusPermissions, describePluginHostCapabilities } from "../../topics.ts";
import type {
  CatalogDetailResponse,
  PluginAuditResponse,
  PublicPluginEntry,
  StagedInstallResponse,
  StagedUpgradeResponse,
} from "../../topics.ts";
import type { ApprovalReviewRequest } from "./PluginDialogs.tsx";
import styles from "./PluginDetailView.module.css";

function PreviewBlobImage(props: {
  readonly media: Accessor<MediaRef | null | undefined>;
  readonly alt: string;
  readonly variant: "icon" | "screenshot";
  readonly testId?: string;
}): NativeChild {
  const { mediaClient } = useShellStore();
  const { src } = useDaemonMedia(mediaClient, () => props.media(), {
    fetchCommand: "plugins.catalog.fetch-blob",
  });
  return (
    <box testId={props.testId ?? null} class={styles.blobBox} data-variant={props.variant}>
      <Show
        when={src()}
        fallback={<ShellIcon name="extension" size={20} color="var(--color-on-surface-variant)" />}
      >
        {(url) => <Image ariaLabel={props.alt} src={url()} class={styles.blobImage} />}
      </Show>
    </box>
  );
}

export function PluginDetailView(props: {
  readonly pluginId: string;
  readonly topicEntry: PublicPluginEntry | null;
  readonly runtimeOverlaySupported: boolean;
  readonly appliedDesiredRevision: number | null;
  readonly desiredRevision: number | undefined;
  readonly onBack: () => void;
  readonly onRequestApproval: (req: ApprovalReviewRequest) => void;
  readonly onRefreshList: () => void;
}): NativeChild {
  const { publicClient, invokePublic, invokeHostResult, pluginRuntimeErrors } = useShellStore();
  const runtimeErrors = () => pluginRuntimeErrors()[props.pluginId] ?? [];
  const [detail, setDetail] = createSignal<CatalogDetailResponse | null>(null);
  const [audit, setAudit] = createSignal<PluginAuditResponse | null>(null);
  const [selectedSourceId, setSelectedSourceId] = createSignal<string>("");
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);

  const reload = async () => {
    setErrorMsg(null);
    const id = props.pluginId;
    const catRes = await invokePublic("plugins.catalog.detail", { id });
    if (catRes?.data) {
      const parsed = catRes.data as CatalogDetailResponse;
      setDetail(parsed);
      if (
        !selectedSourceId() ||
        !parsed.offerings.some((o) => o.source_id === selectedSourceId())
      ) {
        setSelectedSourceId(parsed.preferred_source_id || parsed.offerings[0]?.source_id || "");
      }
    } else {
      setDetail(null);
    }
    if (props.topicEntry) {
      const auditRes = await invokePublic("plugins.audit", { id });
      setAudit((auditRes?.data as PluginAuditResponse | undefined) ?? null);
    } else {
      setAudit(null);
    }
  };

  createEffect(
    () => [publicClient(), props.pluginId, props.desiredRevision] as const,
    ([client, , revision]) => {
      // A restored detail can mount before the Plugins subscription has settled.
      if (client && revision !== undefined) void reload();
    },
  );

  const activeOffering = createMemo(() => {
    const d = detail();
    if (!d) return null;
    return d.offerings.find((o) => o.source_id === selectedSourceId()) ?? d.offerings[0] ?? null;
  });

  const title = () =>
    detail()?.name ?? audit()?.plugin.name ?? props.topicEntry?.name ?? props.pluginId;
  const installed = () => audit()?.plugin ?? detail()?.installed ?? props.topicEntry ?? null;
  const hasMultipleOfferings = () => (detail()?.offerings.length ?? 0) > 1;
  const offeringOptions = createMemo(() =>
    (detail()?.offerings ?? []).map((o) => ({
      id: o.source_id,
      label: `${o.source_name} (${o.latest_version})`,
    })),
  );
  const updateAvailable = createMemo(() => {
    const inst = installed();
    const off = activeOffering();
    return Boolean(inst && off && inst.version !== off.latest_version);
  });

  const runHost = async (action: string, cmd: string, payload: unknown, after?: () => void) => {
    setBusyAction(action);
    setErrorMsg(null);
    const res = await invokeHostResult(cmd, payload);
    setBusyAction(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    after?.();
    await reload();
    props.onRefreshList();
  };

  const stageInstall = async () => {
    const off = activeOffering();
    if (!off) return;
    setBusyAction("install");
    setErrorMsg(null);
    const res = await invokeHostResult("plugins.stage-install", {
      kind: "catalog",
      id: props.pluginId,
      ...(hasMultipleOfferings() ? { source_id: off.source_id } : {}),
    });
    setBusyAction(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    if (res.result.data) {
      props.onRequestApproval({
        kind: "staged-install",
        response: res.result.data as StagedInstallResponse,
      });
    }
  };

  const stageUpgrade = async () => {
    const off = activeOffering();
    setBusyAction("upgrade");
    setErrorMsg(null);
    const res = await invokeHostResult("plugins.stage-upgrade", {
      id: props.pluginId,
      ...(off && hasMultipleOfferings() ? { source_id: off.source_id } : {}),
    });
    setBusyAction(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    if (res.result.data) {
      props.onRequestApproval({
        kind: "staged-upgrade",
        response: res.result.data as StagedUpgradeResponse,
      });
    }
  };

  return (
    <column testId="plugin-detail-view" class={styles.root}>
      <row class={styles.headerRow}>
        <row class={styles.headerLeft}>
          <Button
            testId="plugin-detail-back"
            ariaLabel="Back to Plugins"
            onClick={props.onBack}
            class={styles.backButton}
          >
            <ShellIcon name="arrowLeft" size={16} color="var(--color-on-surface)" />
          </Button>
          <PreviewBlobImage
            testId="plugin-detail-icon"
            media={() => activeOffering()?.icon ?? null}
            alt={title()}
            variant="icon"
          />
          <column class={styles.titleColumn}>
            <text role="heading" class={styles.titleText}>
              {title()}
            </text>
            <text class={styles.subtitleMono}>
              {`${props.pluginId}${installed() ? ` · installed v${installed()!.version}` : ""}${activeOffering() ? ` · catalog v${activeOffering()!.latest_version}` : ""}`}
            </text>
          </column>
        </row>
      </row>

      <column class={styles.body}>
        <row class={styles.trustBanner}>
          <ShellIcon name="shield" size={16} color="var(--color-on-primary-container)" />
          <text class={styles.trustBannerText}>
            Enabled plugins compile directly into the host shell bundle (`bun run build:shell`).
            Review capabilities before approving.
          </text>
        </row>

        <row class={styles.actionsRow}>
          <Show when={!installed() && activeOffering()}>
            <M3Button
              testId="plugin-detail-install"
              variant="filled"
              size="sm"
              disabled={busyAction() !== null}
              onClick={() => void stageInstall()}
            >
              <text class={styles.onPrimaryText}>
                {busyAction() === "install" ? "Staging…" : "Install…"}
              </text>
            </M3Button>
          </Show>
          <Show
            when={
              installed() &&
              audit() &&
              (!installed()!.approved ||
                installed()!.revoked ||
                installed()!.migration_reapproval_required)
            }
          >
            <M3Button
              testId="plugin-detail-approve"
              variant="filled"
              size="sm"
              disabled={busyAction() !== null}
              onClick={() => props.onRequestApproval({ kind: "audit-approve", audit: audit()! })}
            >
              <text class={styles.onPrimaryText}>Review & approve…</text>
            </M3Button>
          </Show>
          <Show when={installed() && installed()!.approved && !installed()!.revoked}>
            <M3Button
              testId="plugin-detail-toggle-enable"
              variant="accent-tonal"
              size="sm"
              disabled={busyAction() !== null}
              onClick={() =>
                void runHost(
                  "toggle",
                  installed()!.enabled ? "plugins.disable" : "plugins.enable",
                  { id: props.pluginId },
                )
              }
            >
              <text>{installed()!.enabled ? "Disable" : "Enable"}</text>
            </M3Button>
          </Show>
          <Show when={updateAvailable()}>
            <M3Button
              testId="plugin-detail-upgrade"
              variant="accent-tonal"
              size="sm"
              disabled={busyAction() !== null}
              onClick={() => void stageUpgrade()}
            >
              <text>
                {busyAction() === "upgrade"
                  ? "Staging upgrade…"
                  : `Upgrade to v${activeOffering()!.latest_version}`}
              </text>
            </M3Button>
          </Show>
          <Show when={installed() && !installed()!.revoked}>
            <M3Button
              testId="plugin-detail-revoke"
              variant="text"
              danger
              size="sm"
              disabled={busyAction() !== null}
              onClick={() => void runHost("revoke", "plugins.revoke", { id: props.pluginId })}
            >
              <text>Revoke</text>
            </M3Button>
          </Show>
          <Show when={installed()}>
            <M3Button
              testId="plugin-detail-sync"
              variant="text"
              size="sm"
              disabled={busyAction() !== null}
              onClick={() => void runHost("sync", "plugins.sync", { id: props.pluginId })}
            >
              <text>Sync</text>
            </M3Button>
            <M3Button
              testId="plugin-detail-remove"
              variant="text"
              danger
              size="sm"
              disabled={busyAction() !== null}
              onClick={() =>
                void runHost("remove", "plugins.remove", { id: props.pluginId }, props.onBack)
              }
            >
              <text>Remove</text>
            </M3Button>
          </Show>
        </row>

        <Show when={errorMsg()}>
          {(err) => (
            <row class={styles.errorBanner}>
              <ShellIcon name="warning" size={16} color="var(--color-on-error-container)" />
              <text class={styles.errorBannerText}>{err()}</text>
            </row>
          )}
        </Show>

        <Show when={runtimeErrors().length > 0}>
          <column testId="plugin-detail-runtime-error" layout class={styles.runtimeErrorsCard}>
            <For each={runtimeErrors()} keyed={(item) => item.instanceId ?? item.entryId}>
              {(err) => (
                <row class={styles.runtimeErrorRow}>
                  <ShellIcon name="warning" size={14} color="var(--color-on-error-container)" />
                  <text
                    class={styles.runtimeErrorText}
                  >{`${err().entryId}: ${err().message}`}</text>
                </row>
              )}
            </For>
          </column>
        </Show>

        <Show when={hasMultipleOfferings()}>
          <column layout="position" class={styles.sectionCardCompact}>
            <text class={styles.sectionLabel}>Select catalog source</text>
            <M3SegmentedControl
              ariaLabel="Catalog source offering"
              compact
              options={offeringOptions()}
              value={selectedSourceId()}
              onChange={setSelectedSourceId}
            />
          </column>
        </Show>

        <Show when={activeOffering()?.screenshots.length}>
          <row testId="plugin-detail-screenshots" layout class={styles.screenshotsRow}>
            <For
              each={activeOffering()?.screenshots ?? []}
              keyed={(s) => (s.media.kind === "blob_handle" ? s.media.token : s.media.path)}
            >
              {(shot) => (
                <column class={styles.screenshotItem}>
                  <PreviewBlobImage
                    testId="plugin-detail-screenshot-img"
                    media={() => shot().media}
                    alt={shot().caption ?? "Plugin screenshot"}
                    variant="screenshot"
                  />
                  <Show when={shot().caption}>
                    {(cap) => <text class={styles.screenshotCaption}>{cap()}</text>}
                  </Show>
                </column>
              )}
            </For>
          </row>
        </Show>

        <column layout class={styles.sectionCard}>
          <text class={styles.sectionTitle}>Details & provenance</text>
          <Show when={activeOffering()?.summary}>
            {(sum) => <text class={styles.summaryText}>{sum()}</text>}
          </Show>
          <Show when={installed()}>
            {(inst) => (
              <>
                <text class={styles.monoClipped}>{`Source: ${inst().source_identity}`}</text>
                <text class={styles.monoClipped}>{`Digest: ${inst().content_digest}`}</text>
                <text
                  class={styles.runtimeNote}
                  data-accent={!props.runtimeOverlaySupported ? "true" : "false"}
                >
                  {!props.runtimeOverlaySupported
                    ? `Desired: ${inst().enabled ? "enabled" : "disabled"} (rev ${props.desiredRevision ?? "—"}) · Runtime: unknown (${props.appliedDesiredRevision == null ? "static build — run bun run build:shell" : `applied rev ${props.appliedDesiredRevision}`})`
                    : `Runtime: ${props.topicEntry?.runtime_state ?? "unknown"}`}
                </text>
              </>
            )}
          </Show>
        </column>

        <Show when={audit()}>
          {(a) => (
            <column layout class={styles.auditCard}>
              <text class={styles.sectionTitle}>Capabilities & audit</text>
              <text class={styles.auditMono} data-error={!a().digest_matches ? "true" : "false"}>
                {a().digest_matches
                  ? "Bundle digest verified"
                  : "WARNING: Bundle digest drift detected"}
              </text>
              <Show
                when={describePluginHostCapabilities(a().net_added_host_capabilities).join(", ")}
              >
                {(added) => (
                  <text class={styles.auditErrorMono}>
                    {`Net added host permissions: ${added()}`}
                  </text>
                )}
              </Show>
              <text class={styles.auditMutedMono}>
                {`Host commands: ${a().requested_capabilities.host.commands.join(", ") || "none"} · Bus: ${describePluginBusPermissions(a().requested_capabilities.bus).join(", ") || "none"}`}
              </text>
            </column>
          )}
        </Show>
      </column>
    </column>
  );
}
