import { definePlugin, type KdlCommitData, type KdlNodeAst, type KdlReadData, type PluginDefinition, type PluginContext } from "@z-shell/plugin-api";
import {
  blurRule, fragments, includeSnippet, inputFragment, NIRI_DEFAULTS, outputChanges, outputKeys, outputRequests, outputsFragment,
  overrideFields, parseConfirmed, parseOutputConfig, readInput, themeFragment, wallpaperRule,
  type Fragment, type InputBaseline, type NiriConfig, type OutputConfig, type OverrideField, type PendingOutputConfirmation,
} from "./config.ts";
import { launcherHandlers, readBindings, type BindConflict } from "./launcher.ts";
import { NiriModel, type WorkspaceViewportLayout } from "./model.ts";
import {
  parseOutputs, record, schedule,
  type Cancel, type NiriEvent, type NiriRequest, type NiriSocketTransport, type NiriState, type Schedule,
} from "./socket.ts";

export type { NiriConfig } from "./config.ts";
export type { WorkspaceViewportLayout } from "./model.ts";
export const stateTopic = "plugin.z-shell.niri.state";
export const commandPrefix = "plugin.z-shell.niri.";
export interface NiriSnapshot {
  readonly capability: "available" | "unsupported" | "disconnected";
  readonly resetting: boolean;
  readonly open: boolean;
  readonly nativeOverviewOpen: boolean;
  readonly outputs: NiriState["outputs"];
  readonly keyboardLayouts: NiriState["keyboardLayouts"];
  readonly version: string | null;
  readonly layouts: readonly WorkspaceViewportLayout[];
  readonly focusedColumn: number | null;
  readonly floating: boolean;
  readonly urgent: boolean;
  readonly configFailed: boolean;
  readonly includeWired: boolean;
  readonly kdlLoaded: boolean;
  readonly includeSnippet: string;
  readonly blurSupported: boolean | null;
  readonly inputBaseline: InputBaseline | null;
  readonly bindConflicts: readonly BindConflict[];
  readonly pendingOutputConfirmation: PendingOutputConfirmation | null;
  readonly outputRestorePending: string | null;
  readonly lastRollback: { readonly commitId: string; readonly fragment: string; readonly restored?: "previous" | "absent"; readonly error?: string } | null;
  readonly diagnostic: string | null;
  readonly config: NiriConfig;
}
interface Clock { readonly now: () => number; readonly schedule: Schedule }
interface Stream {
  queue: NiriEvent[];
  close?: Cancel;
  model?: NiriModel;
  draining: boolean;
  sawOverview: boolean;
  configBaseline?: Promise<void>;
  settleConfigBaseline?: Cancel;
  releasePower?: () => Promise<void>;
}
interface ReloadGate { readonly stream: Stream; readonly finish: (failed: boolean | undefined) => void }
interface OutputPreview { readonly value: PendingOutputConfirmation; readonly cancel: Cancel; restoring: boolean }

const confirmationMs = 15_000;
const reloadMs = 3_000;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const revisionOf = (baseline: KdlReadData) => baseline.user_revision ?? baseline.revision;
const wired = (baseline: KdlReadData) => baseline.includes.some(edge => edge.target === "z-shell.kdl");
const hasReason = (error: unknown, reason: string) => record(record(error)?.data)?.reason === reason;

/** Serializes only operations sharing an external side effect, not event handling or publication. */
function serialQueue() {
  let tail = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

async function setup(ctx: PluginContext<NiriConfig>, transport: NiriSocketTransport | undefined,
  clock: Clock): Promise<() => Promise<void>> {
  const kdl = ctx.kdl;
  const disposers: (() => void | Promise<void>)[] = [];
  const runKdl = serialQueue(), runOutput = serialQueue();
  const runPower = serialQueue();
  const desiredOnDisk = new Map<Fragment, string | null>();
  const knownOutputs = new Map<string, NiriState["outputs"][number]>();
  let config = { ...ctx.config };
  let theme: unknown, reduced = false;
  let baseline: KdlReadData | undefined;
  let nodes: readonly KdlNodeAst[] = [];
  let bindings = readBindings(nodes, false);
  let stream: Stream | undefined, gate: ReloadGate | undefined, preview: OutputPreview | undefined;
  let unregisterOverview: Cancel | undefined;
  let retry: Cancel | undefined, stopped = false, outputRefresh = false, outputDirty = false;
  let syncDirty = false, syncRunning = false, watchedRevision: number | undefined;
  const supported = transport?.isAvailable() === true;
  const maxDepth = Math.max(8, Math.min(256, Math.trunc(config.max_queue_depth)));
  let snapshot: NiriSnapshot = {
    capability: supported ? "disconnected" : "unsupported", resetting: supported, open: false, nativeOverviewOpen: false,
    outputs: [], layouts: [], keyboardLayouts: null, version: null, focusedColumn: null, floating: false, urgent: false,
    configFailed: false, includeWired: false, kdlLoaded: false, includeSnippet, blurSupported: null, inputBaseline: null, bindConflicts: [],
    pendingOutputConfirmation: null, outputRestorePending: null, lastRollback: null, diagnostic: null, config,
  };

  async function publish(update: Partial<NiriSnapshot>): Promise<void> {
    if (stopped) return;
    snapshot = { ...snapshot, ...update };
    await ctx.publishTopic("state", snapshot);
  }
  function report(error: unknown): void {
    void publish({ diagnostic: errorText(error) }).catch(() => undefined);
  }
  async function publishModel(model: NiriModel) {
    const focused = model.focusedWindow();
    await publish({ capability: "available", resetting: false, outputs: model.outputs, layouts: model.layouts(config.zoom_scale),
      keyboardLayouts: model.keyboardLayouts, version: model.version, nativeOverviewOpen: model.nativeOverviewOpen,
      focusedColumn: focused?.position?.[0] ?? null, floating: focused?.floating ?? false,
      urgent: focused?.urgent === true || [...model.windows.values()].some(win => win.urgent),
    });
  }
  function retire() {
    const old = stream;
    stream = undefined;
    if (old?.releasePower) {
      const releasing = old.releasePower().catch(report);
      void runPower(() => releasing);
    }
    unregisterOverview?.();
    unregisterOverview = undefined;
    old?.settleConfigBaseline?.();
    gate?.finish(undefined);
    old?.close?.();
  }
  function disconnected(active: Stream): void {
    if (stream !== active || stopped) return;
    retire();
    void publish({ capability: "disconnected", resetting: true, outputs: [], layouts: [], version: null, keyboardLayouts: null,
      nativeOverviewOpen: false, focusedColumn: null, floating: false, urgent: false }).catch(report);
    const pending = preview;
    if (pending) void runOutput(() => revertPreview(pending)).catch(report);
    retry ??= clock.schedule(1_000, () => { retry = undefined; void connect().catch(report); });
  }
  async function drain(active: Stream): Promise<void> {
    const model = active.model;
    if (!model || active.draining || stream !== active) return;
    active.draining = true;
    try {
      do {
        const batch = active.queue;
        active.queue = [];
        let configFailed = snapshot.configFailed;
        for (const event of batch) {
          if (event.type === "ConfigLoaded") {
            configFailed = event.failed;
            if (active.settleConfigBaseline) active.settleConfigBaseline();
            else if (gate?.stream === active) gate.finish(event.failed);
          } else {
            if (event.type === "OverviewOpenedOrClosed") {
              // Niri replicates its overview state before the initial ConfigLoaded.
              const liveOpen = (active.sawOverview || !active.settleConfigBaseline) && event.open && !model.nativeOverviewOpen;
              active.sawOverview = true;
              if (liveOpen) {
                ctx.dismissShellOverlay?.();
                if (snapshot.open) await publish({ open: false });
              }
            }
            model.apply(event);
            if (event.type === "OutputsChanged") observeOutputs(event.outputs);
          }
        }
        if (stream !== active) return;
        if (configFailed !== snapshot.configFailed) await publish({ configFailed });
        if (stream !== active) return;
        await publishModel(model);
      } while (stream === active && active.queue.length);
    } finally { active.draining = false; }
  }
  async function connect(): Promise<void> {
    if (stopped || stream || !transport || !supported) return;
    if (!transport.isAvailable()) {
      retry?.(); retry = undefined;
      await publish({ capability: "unsupported", resetting: false });
      return;
    }
    retry?.(); retry = undefined;
    const active: Stream = { queue: [], draining: false, sawOverview: false };
    stream = active;
    try {
      const socket = transport.openStream(event => {
        if (stream !== active) return;
        if (active.queue.length >= maxDepth) { disconnected(active); return; }
        active.queue.push(event);
        if (active.model && !active.draining && active.queue.length === 1) {
          void Promise.resolve().then(() => drain(active)).catch(() => disconnected(active));
        }
      }, () => disconnected(active));
      active.close = socket.close;
      if (stream !== active) socket.close();
      const state = await socket.baseline;
      if (stream !== active) return;
      active.model = new NiriModel(state);
      active.configBaseline = new Promise(resolve => {
        // Some older streams lack ConfigLoaded. Don't mistake their first live reload
        // result for a baseline once this bounded startup wait has ended.
        const cancel = clock.schedule(reloadMs, () => active.settleConfigBaseline?.());
        active.settleConfigBaseline = () => {
          delete active.settleConfigBaseline;
          cancel();
          resolve();
        };
      });
      await drain(active);
      if (stream !== active) return;
      unregisterOverview = ctx.registerOverviewHandler?.(toggleOverview);
      registerPower(active, transport);
      observeOutputs(active.model.outputs);
      requestSync();
      if (outputDirty) requestOutputs();
    } catch { disconnected(active); }
  }

  function registerPower(active: Stream, socket: NiriSocketTransport): void {
    const register = ctx.registerDisplayPowerProvider;
    if (!register) return;
    // A replacement stream must not race an old registration or unregister on the Host bus.
    void runPower(async () => {
      if (stopped || stream !== active) return;
      const release = await register(async mode => {
        if (stopped || stream !== active) throw new Error("Niri socket stream is not active");
        const reply = await socket.sendRequest({
          Action: mode === "off" ? { PowerOffMonitors: {} } : { PowerOnMonitors: {} },
        });
        if (reply !== "Handled") throw new Error("Niri display power request was not acknowledged (expected Handled)");
      });
      if (stopped || stream !== active) await release();
      else active.releasePower = release;
    }).catch(report);
  }

  async function fetchOutputs(): Promise<NiriState["outputs"]> {
    const reply = record(await transport?.sendRequest("Outputs"));
    return parseOutputs(reply?.Outputs);
  }
  function observeOutputs(outputs: NiriState["outputs"]): void {
    let identityChanged = false;
    for (const output of outputs) {
      const old = knownOutputs.get(output.name);
      identityChanged ||= !old || old.make !== output.make || old.model !== output.model || old.serial !== output.serial;
      knownOutputs.set(output.name, output);
    }
    if (identityChanged && config.confirmed_outputs_json !== "{}") requestSync();
    const pending = preview;
    if (!pending) return;
    const output = outputs.find(output => output.name === pending.value.output);
    if (pending.restoring ? output !== undefined : !output?.logical) {
      void runOutput(() => revertPreview(pending)).catch(report);
    }
  }
  function requestOutputs(): void {
    outputDirty = true;
    if (outputRefresh || !stream?.model) return;
    outputRefresh = true;
    const active = stream, model = stream.model;
    void (async () => {
      do {
        outputDirty = false;
        const latest = await fetchOutputs();
        if (stream !== active) break;
        model.outputs = latest;
        await publishModel(model);
        if (stream === active) observeOutputs(latest);
      } while (outputDirty && stream === active);
    })().catch(report).finally(() => {
      outputRefresh = false;
      if (outputDirty && !stopped && stream?.model) requestOutputs();
    });
  }

  async function sendAction(action: Extract<NiriRequest, { Action: object }>["Action"]): Promise<void> {
    if (stopped || !stream?.model || !transport) throw new Error("Niri is not connected");
    await transport.sendRequest({ Action: action });
  }
  async function toggleOverview(payload?: unknown) {
    const request = record(payload);
    const { open, mode = config.overview_mode } = request ?? {};
    if (open !== undefined && typeof open !== "boolean") throw new Error("open must be a boolean");
    if (mode !== "native" && mode !== "custom") throw new Error("Unknown overview mode");
    if (mode === "native" && stream?.model) {
      await sendAction(open === undefined ? { ToggleOverview: {} } : open ? { OpenOverview: {} } : { CloseOverview: {} });
    } else await publish({ open: open ?? !snapshot.open });
  }
  async function action(payload: unknown) {
    const input = record(payload);
    const id = input?.id;
    if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
      switch (input?.kind) {
        case "focus-workspace": await sendAction({ FocusWorkspace: { reference: { Id: id } } }); return;
        case "focus-window": await sendAction({ FocusWindow: { id } }); return;
        case "close-window": await sendAction({ CloseWindow: { id } }); return;
      }
    }
    const workspaceIndex = input?.workspaceIndex;
    if (typeof workspaceIndex === "number" && Number.isInteger(workspaceIndex) && workspaceIndex >= 1 && workspaceIndex <= 255) {
      const model = stream?.model;
      const isColumn = input?.kind === "move-column-to-workspace";
      const windowId = typeof input?.windowId === "number" && Number.isSafeInteger(input.windowId) && input.windowId >= 0
        ? input.windowId : undefined;
      if (isColumn || (input?.kind === "move-window-to-workspace" && windowId !== undefined)) {
        const window = isColumn ? model?.focusedWindow() : windowId === undefined ? undefined : model?.windows.get(windowId);
        if (isColumn && (!window || window.floating)) throw new Error("No focused column to move");
        // Resolve the index on the originating output, not the shell's current monitor.
        const origin = model?.windowWorkspace(window);
        const target = origin && model?.workspaces.find(ws => ws.output === origin.output && ws.index === workspaceIndex);
        const move = { reference: target ? { Id: target.id } : { Index: workspaceIndex }, focus: false };
        await sendAction(isColumn ? { MoveColumnToWorkspace: move } : { MoveWindowToWorkspace: { ...move, window_id: windowId } });
        return;
      }
    }
    throw new Error("Invalid Niri action");
  }

  async function readBaseline(): Promise<KdlReadData> {
    if (!kdl) throw new Error("Host KDL access is unavailable");
    const next = await kdl.read("niri");
    if (baseline === undefined || revisionOf(next) !== revisionOf(baseline) || next.valid !== baseline.valid) {
      nodes = next.user_nodes;
      bindings = readBindings(nodes, config.enable_binds);
    }
    baseline = next;
    return next;
  }
  async function writeFragment(fragment: Fragment, content: string | null, source: KdlReadData, active: Stream, journal?: KdlCommitData[]) {
    if (!kdl || stopped || stream !== active || desiredOnDisk.get(fragment) === content) return;
    const current = await readBaseline();
    if (stopped || stream !== active) return;
    if (!current.valid || revisionOf(current) !== revisionOf(source)) throw new Error("User Niri configuration changed while preparing drop-ins");
    const stage = await kdl.stage({ target: "niri", fragment, content, expectedRevision: current.revision });
    if (stopped || stream !== active) return;
    if (!stage.changed) { desiredOnDisk.set(fragment, content); return; }

    // Only an active include can cause a reload. Arm before sending commit: its
    // ConfigLoaded may arrive before the Bus acknowledges the commit receipt.
    const path = `z-shell/${fragment}.kdl`;
    const referenced = current.includes.some(edge => edge.target === path);
    let observe: Promise<boolean | undefined> | undefined;
    let release: (() => void) | undefined;
    if (wired(current) && (fragment === "entrypoint" || referenced)) {
      let finish!: (failed: boolean | undefined) => void;
      observe = new Promise(resolve => { finish = resolve; });
      const cancel = clock.schedule(reloadMs, () => gateForCommit.finish(undefined));
      const gateForCommit: ReloadGate = { stream: active, finish(failed) {
        if (gate !== gateForCommit) return;
        gate = undefined;
        cancel();
        finish(failed);
      } };
      gate = gateForCommit;
      release = () => gateForCommit.finish(undefined);
    }
    try {
      const commit = await kdl.commit({ target: "niri", stageId: stage.stage_id });
      if (commit.changed && observe && await observe && stream === active && !stopped) {
        const latest = await readBaseline();
        if (stream === active && !stopped && latest.valid && revisionOf(latest) === revisionOf(source)) {
          try {
            const rolled = await kdl.rollback({ target: "niri", commitId: commit.commit_id });
            await publish({ lastRollback: { commitId: commit.commit_id, fragment, restored: rolled.restored } });
          } catch (error) {
            await publish({ lastRollback: { commitId: commit.commit_id, fragment, error: errorText(error) } });
          }
          throw new Error(`Niri rejected ${fragment}.kdl`);
        }
      }
      if (commit.changed) journal?.push(commit);
      desiredOnDisk.set(fragment, content);
    } finally { release?.(); }
  }

  async function reconcile(journal?: KdlCommitData[]): Promise<void> {
    const active = stream;
    if (!kdl || !active?.model || stopped) return;
    await active.configBaseline;
    if (stream !== active || stopped) return;
    const source = await readBaseline();
    if (stream !== active || stopped) return;
    const input = readInput(nodes);
    bindings = readBindings(nodes, config.enable_binds);
    await publish({ includeWired: wired(source), kdlLoaded: source.valid, inputBaseline: source.valid ? input.baseline : null, bindConflicts: bindings.conflicts,
      diagnostic: source.error, config });
    if (!source.valid) return;
    const want = config;
    const contents: Record<typeof fragments[number], string | null | undefined> = {
      theme: want.enable_theme ? themeFragment(theme, want.border_preset) : null,
      rules: want.enable_rules ? wallpaperRule + (want.enable_chrome_blur ? blurRule : "") : null,
      input: inputFragment(want, reduced, input),
      outputs: want.enable_outputs ? outputsFragment(parseConfirmed(want.confirmed_outputs_json), nodes, knownOutputs) : null,
      binds: bindings.content,
    };
    let blurSupported: boolean | null = null;
    for (const fragment of fragments) {
      const content = contents[fragment];
      if (content === undefined) continue; // No palette yet; leave a previously managed theme intact.
      try {
        await writeFragment(fragment, content, source, active, journal);
        if (fragment === "rules" && content?.includes(blurRule)) blurSupported = true;
      } catch (error) {
        if (fragment !== "rules" || !want.enable_chrome_blur || !hasReason(error, "validation_failed")) throw error;
        blurSupported = false;
        await writeFragment("rules", wallpaperRule, source, active, journal);
      }
    }
    if (stream !== active || stopped) return;
    const includes = fragments.filter(fragment => contents[fragment] || (contents[fragment] === undefined
      && (desiredOnDisk.get(fragment) || source.includes.some(edge => edge.target === `z-shell/${fragment}.kdl` && edge.status === "loaded"))))
      .map(fragment => `include optional=true "z-shell/${fragment}.kdl"`);
    await writeFragment("entrypoint", includes.length ? includes.join("\n") + "\n" : null, source, active, journal);
    await publish({ blurSupported });
  }
  function requestSync(): void {
    syncDirty = true;
    if (syncRunning || !stream?.model || !kdl || stopped) return;
    syncRunning = true;
    void runKdl(async () => {
      do {
        syncDirty = false;
        try { await reconcile(); } catch (error) { report(error); }
      } while (syncDirty && !stopped);
    }).finally(() => { syncRunning = false; if (syncDirty && !stopped) requestSync(); });
  }

  async function sendOutput(output: string, change: OutputConfig, revert = false): Promise<void> {
    if (!transport) throw new Error("Niri is not connected");
    let failure: unknown;
    for (const request of outputRequests(output, change)) {
      try {
        const reply = record(await transport.sendRequest(request));
        if (reply?.OutputConfigChanged !== "Applied") throw new Error(`Niri did not apply the change to ${output}`);
      } catch (error) {
        if (!revert) throw error;
        failure ??= error; // A failed mode restore must not skip restoring scale/position.
      }
    }
    if (failure) throw failure;
  }
  async function revertPreview(pending: OutputPreview): Promise<void> {
    if (preview !== pending) return;
    if (!pending.restoring) {
      pending.restoring = true;
      pending.cancel();
      void publish({ pendingOutputConfirmation: null, outputRestorePending: pending.value.output }).catch(report);
    }
    await sendOutput(pending.value.output, pending.value.previous, true);
    preview = undefined;
    void publish({ outputRestorePending: null }).catch(report);
    if (!stopped && stream?.model) requestOutputs();
  }
  async function stageOutput(payload: unknown): Promise<void> {
    const active = stream;
    if (!active?.model || !config.enable_outputs || stopped) throw new Error("Live output controls are unavailable");
    if (preview) throw new Error("Confirm or revert the current display change first");
    const input = record(payload);
    const change = parseOutputConfig(input?.config);
    if (!outputKeys.some(key => change[key] !== undefined)) throw new Error("No display change was requested");
    const output = input?.output;
    if (typeof output !== "string") throw new Error("Missing output name");
    if (kdl && !baseline) await runKdl(readBaseline);
    const live = (await fetchOutputs()).find(candidate => candidate.name === output);
    if (stream !== active || !live || stopped) throw new Error("Output is not connected");
    knownOutputs.set(output, live);
    const previous = outputChanges(live, change, nodes);
    const value = { output, config: change, previous, expiresAt: clock.now() + confirmationMs };
    const pending: OutputPreview = { value, restoring: false, cancel: clock.schedule(confirmationMs, () => {
      void runOutput(() => revertPreview(pending)).catch(report);
    }) };
    preview = pending;
    try {
      await sendOutput(output, change);
      if (stream !== active || stopped || clock.now() >= value.expiresAt) throw new Error("Display preview expired or disconnected");
      await publish({ pendingOutputConfirmation: value });
    } catch (error) {
      await revertPreview(pending).catch(report);
      throw error;
    }
  }
  async function confirmOutput(): Promise<void> {
    const pending = preview, active = stream;
    if (!pending || pending.restoring) throw new Error("No display change to confirm");
    if (!active?.model || !kdl || !ctx.patchPluginSettings || clock.now() >= pending.value.expiresAt) {
      await revertPreview(pending);
      throw new Error("Display confirmation expired or persistence is unavailable");
    }
    await runKdl(async () => {
      await active.configBaseline;
      // The write queue may have been busy when the user clicked Confirm.
      if (stopped || stream !== active || clock.now() >= pending.value.expiresAt) {
        await revertPreview(pending);
        throw new Error("Display confirmation expired or disconnected");
      }
      pending.cancel();
      const old = config;
      const journal: KdlCommitData[] = [];
      try {
        const confirmed = parseConfirmed(old.confirmed_outputs_json);
        confirmed.set(pending.value.output, { ...confirmed.get(pending.value.output), ...pending.value.config });
        const json = JSON.stringify(Object.fromEntries(confirmed));
        config = { ...old, confirmed_outputs_json: json };
        await reconcile(journal);
        if (stopped || stream !== active || !baseline?.valid || !await ctx.patchPluginSettings?.({ confirmed_outputs_json: json })) {
          throw new Error("Could not save the confirmed display configuration");
        }
      } catch (error) {
        config = old;
        await revertPreview(pending).catch(report);
        for (const commit of journal.reverse()) {
          try { await kdl.rollback({ target: "niri", commitId: commit.commit_id }); } catch (error) { report(error); }
        }
        desiredOnDisk.clear();
        await publish({ config }).catch(report);
        throw error;
      }
      preview = undefined;
      await publish({ pendingOutputConfirmation: null, config });
    });
  }
  async function resetOverride(payload: unknown): Promise<void> {
    const input = record(payload);
    const raw = input?.fields ?? input?.field ?? payload;
    const fields = raw === "all" ? Object.keys(overrideFields) : Array.isArray(raw) ? raw : [raw];
    const patch: Partial<NiriConfig> = {};
    for (const field of fields) {
      if (typeof field !== "string" || !Object.hasOwn(overrideFields, field)) throw new Error("Unknown override field");
      patch[overrideFields[field as OverrideField][0]] = false;
    }
    if (!await ctx.patchPluginSettings?.(patch)) throw new Error("Could not reset overrides");
    config = { ...config, ...patch };
    await publish({ config });
    await runKdl(reconcile);
  }

  async function cleanup(): Promise<void> {
    if (stopped) return;
    stopped = true;
    retry?.();
    retire();
    await Promise.allSettled([
      runOutput(async () => { if (preview) await revertPreview(preview); }),
      runKdl(async () => {}),
      runPower(async () => {}),
      ...disposers.reverse().map(async dispose => { await dispose(); }),
    ]);
  }

  try {
    await ctx.registerTopic("state", snapshot);
    disposers.push(() => ctx.unregisterTopic("state"));
    const commands: Record<string, (payload?: unknown) => Promise<void>> = {
      "toggle-overview": toggleOverview, action,
      refresh: async () => { if (stream?.model) requestOutputs(); else await connect(); },
      reapply: () => runKdl(async () => { desiredOnDisk.clear(); await reconcile(); }),
      "stage-output": payload => runOutput(() => stageOutput(payload)),
      "confirm-output": () => runOutput(confirmOutput),
      "cancel-output": () => runOutput(async () => { if (preview) await revertPreview(preview); }),
      "reset-override": resetOverride,
    };
    for (const [name, handler] of Object.entries(commands)) disposers.push(await ctx.registerCommand(name, `Niri: ${name}`, async ({ payload }) => {
      await handler(payload);
      return { data: snapshot };
    }));
    if (!supported) return cleanup;

    disposers.push(await ctx.registerLauncherProvider("launcher", launcherHandlers(() => stream?.model, () => bindings.bindings, sendAction), ""));
    if (kdl) {
      const changes = await ctx.subscribe<{ revision: number }>("kdl.niri.changed", ({ data }) => {
        if (data.revision === watchedRevision) return;
        watchedRevision = data.revision;
        void runKdl(async () => {
          if (!stream?.model || stopped) return;
          const before = baseline;
          const after = await readBaseline();
          if (!before || revisionOf(before) !== revisionOf(after) || wired(before) !== wired(after) || before.valid !== after.valid) requestSync();
        }).catch(report);
      });
      watchedRevision = changes.snapshot.data.revision;
      disposers.push(changes.unsubscribe);
    }
    const palette = await ctx.subscribe("theme", ({ data }) => { theme = data; requestSync(); });
    theme = palette.snapshot.data;
    disposers.push(palette.unsubscribe);
    const readMotion = (data: unknown) => record(record(data)?.theme)?.motion_scheme === "reduced";
    const settings = await ctx.subscribe("settings", ({ data }) => {
      const next = readMotion(data);
      if (next !== reduced) { reduced = next; requestSync(); }
    });
    reduced = readMotion(settings.snapshot.data);
    disposers.push(settings.unsubscribe);
    disposers.push((await ctx.subscribe("wayland.outputs", requestOutputs)).unsubscribe);
    void connect().catch(report);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function createNiriPlugin(transport?: NiriSocketTransport, clock: Clock = { now: Date.now, schedule }): PluginDefinition<NiriConfig> {
  return definePlugin<NiriConfig>({
    manifest: {
      id: "z-shell/niri", title: "Niri", version: "0.1.0", pluginApi: 1, defaults: NIRI_DEFAULTS,
      entries: [
        { name: "service", kind: "service", title: "Niri Coordinator" }, { name: "settings", kind: "settings_page", title: "Niri" },
        { name: "launcher", kind: "launcher_provider", title: "Niri Hotkeys & Actions" }, { name: "widget", kind: "widget", title: "Niri Status" },
        { name: "overview", kind: "layer", title: "Niri Workspace Overview" },
      ],
      hostCapabilities: { shellSurfaces: true, controlChannel: true, namedSockets: ["niri"] },
      busPermissions: { displayPower: true },
    },
    setup: ctx => setup(ctx, transport, clock),
  });
}