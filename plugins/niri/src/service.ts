import {
  definePlugin,
  type BusError,
  type KdlCommitData,
  type KdlNodeAst,
  type KdlReadData,
  type PluginContext,
  type PluginDefinition,
  type PluginPermissionError,
} from "@z-shell/plugin-api";
import { errorText, makeScopedForker, makeSerialQueue, type Cancel } from "@z-shell/sdk/effect";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import {
  detectShadowWarnings,
  fragments,
  includeSnippet,
  inputFragment,
  NIRI_DEFAULTS,
  outputChanges,
  outputKeys,
  outputRequests,
  outputsFragment,
  overlayXrayRule,
  overrideFields,
  parseConfirmed,
  parseOutputConfig,
  readInput,
  sanitizeNiriConfig,
  themeFragment,
  wallpaperRule,
  xrayRule,
  type Fragment,
  type InputBaseline,
  type NiriConfig,
  type OutputConfig,
  type OverrideField,
  type PendingOutputConfirmation,
  type ShadowWarning,
} from "./config.ts";
import { launcherHandlers, readBindings, type BindConflict } from "./launcher.ts";
import { NiriModel, type WorkspaceViewportLayout } from "./model.ts";
import {
  NiriSocketError,
  NiriTransport,
  parseOutputs,
  record,
  unavailableNiriTransportLayer,
  type NiriEvent,
  type NiriRequest,
  type NiriState,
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
  readonly configStatus: "unknown" | "ok" | "failed";
  readonly includeWired: boolean;
  readonly kdlLoaded: boolean;
  readonly configRoot: string | null;
  readonly includeSnippet: string;
  readonly chromeXrayRuleSupported: boolean | null;
  readonly shadowWarnings: readonly ShadowWarning[];
  readonly inputBaseline: InputBaseline | null;
  readonly bindConflicts: readonly BindConflict[];
  readonly pendingOutputConfirmation: PendingOutputConfirmation | null;
  readonly outputRestorePending: string | null;
  readonly lastRollback: {
    readonly commitId: string;
    readonly fragment: string;
    readonly restored?: "previous" | "absent";
    readonly error?: string;
  } | null;
  readonly diagnostic: string | null;
  readonly config: NiriConfig;
}

class NiriServiceError extends Data.TaggedError("NiriServiceError")<{
  readonly message: string;
}> {}

type NiriCommandError = NiriServiceError | NiriSocketError | BusError;

interface Stream {
  readonly scope: Scope.Closeable;
  queue: NiriEvent[];
  model?: NiriModel;
  draining: boolean;
  sawOverview: boolean;
  configBaseline?: Deferred.Deferred<void>;
  settleConfigBaseline?: Cancel;
  powerScope?: Scope.Closeable;
}

interface ReloadGate {
  readonly stream: Stream;
  readonly finish: (failed: boolean | undefined) => void;
}

interface OutputPreview {
  readonly value: PendingOutputConfirmation;
  readonly timer: Fiber.Fiber<void>;
  restoring: boolean;
}

const confirmationMs = 15_000;
const reloadMs = 3_000;
const revisionOf = (baseline: KdlReadData) => baseline.user_revision ?? baseline.revision;
const wired = (baseline: KdlReadData) =>
  baseline.includes.some((edge) => edge.target === "z-shell.kdl");
const hasReason = (error: unknown, reason: string) =>
  record(record(error)?.data)?.reason === reason;

function setup(
  ctx: PluginContext<NiriConfig>,
): Effect.Effect<void, BusError | PluginPermissionError, NiriTransport | Scope.Scope> {
  return Effect.gen(function* () {
    const transport = yield* NiriTransport;
    const forkScoped = yield* makeScopedForker<NiriTransport>();
    const kdl = ctx.kdl;
    const kdlQueue = makeSerialQueue();
    const outputQueue = makeSerialQueue();
    const powerQueue = makeSerialQueue();
    const desiredOnDisk = new Map<Fragment, string | null>();
    const knownOutputs = new Map<string, NiriState["outputs"][number]>();
    let config = sanitizeNiriConfig(ctx.config);
    let theme: unknown;
    let reduced = false;
    let baseline: KdlReadData | undefined;
    let nodes: readonly KdlNodeAst[] = [];
    let bindings = readBindings(nodes, false);
    let stream: Stream | undefined;
    let gate: ReloadGate | undefined;
    let preview: OutputPreview | undefined;
    let retryFiber: Fiber.Fiber<void> | undefined;
    let stopped = false;
    let outputRefresh = false;
    let outputDirty = false;
    let syncDirty = false;
    let syncRunning = false;
    let watchedRevision: number | undefined;
    const supported = transport.isAvailable;
    const maxDepth = Math.max(8, Math.min(256, Math.trunc(config.max_queue_depth)));
    let snapshot: NiriSnapshot = {
      capability: supported ? "disconnected" : "unsupported",
      resetting: supported,
      open: false,
      nativeOverviewOpen: false,
      outputs: [],
      layouts: [],
      keyboardLayouts: null,
      version: null,
      focusedColumn: null,
      floating: false,
      urgent: false,
      configFailed: false,
      configStatus: "unknown",
      includeWired: false,
      kdlLoaded: false,
      configRoot: null,
      includeSnippet,
      chromeXrayRuleSupported: null,
      shadowWarnings: [],
      inputBaseline: null,
      bindConflicts: [],
      pendingOutputConfirmation: null,
      outputRestorePending: null,
      lastRollback: null,
      diagnostic: null,
      config,
    };

    const publish = Effect.fnUntraced(function* (update: Partial<NiriSnapshot>) {
      if (stopped) return;
      snapshot = { ...snapshot, ...update };
      yield* ctx.publishTopic("state", snapshot);
    });

    const reportEffect = (error: unknown): Effect.Effect<void> =>
      publish({ diagnostic: errorText(error) }).pipe(Effect.ignore);

    function cancelRetry(): void {
      const fiber = retryFiber;
      retryFiber = undefined;
      fiber?.interruptUnsafe();
    }

    const publishModel = Effect.fnUntraced(function* (model: NiriModel) {
      const focused = model.focusedWindow();
      yield* publish({
        capability: "available",
        resetting: false,
        outputs: model.outputs,
        layouts: model.layouts(config.zoom_scale),
        keyboardLayouts: model.keyboardLayouts,
        version: model.version,
        nativeOverviewOpen: model.nativeOverviewOpen,
        focusedColumn: focused?.position?.[0] ?? null,
        floating: focused?.floating ?? false,
        urgent: focused?.urgent === true || [...model.windows.values()].some((win) => win.urgent),
      });
    });

    const retireActive = Effect.fnUntraced(function* () {
      const old = stream;
      stream = undefined;
      if (!old) return;
      old.settleConfigBaseline?.();
      gate?.finish(undefined);
      const leaseScope = old.powerScope;
      delete old.powerScope;
      yield* Scope.close(old.scope, Exit.void);
      if (leaseScope) {
        yield* powerQueue.run(Scope.close(leaseScope, Exit.void));
      }
    });

    function retireBackground(): void {
      const old = stream;
      stream = undefined;
      if (!old) return;
      old.settleConfigBaseline?.();
      gate?.finish(undefined);
      const leaseScope = old.powerScope;
      delete old.powerScope;
      forkScoped(Scope.close(old.scope, Exit.void), { startImmediately: true });
      if (leaseScope) {
        forkScoped(powerQueue.run(Scope.close(leaseScope, Exit.void)), { startImmediately: true });
      }
    }

    function disconnected(active: Stream): void {
      if (stream !== active || stopped) return;
      retireBackground();
      forkScoped(
        publish({
          capability: "disconnected",
          resetting: true,
          outputs: [],
          layouts: [],
          version: null,
          keyboardLayouts: null,
          nativeOverviewOpen: false,
          focusedColumn: null,
          floating: false,
          urgent: false,
          configStatus: "unknown",
        }).pipe(Effect.catch(reportEffect)),
      );
      const pending = preview;
      if (pending) {
        forkScoped(outputQueue.run(revertPreview(pending)).pipe(Effect.catch(reportEffect)));
      }
      if (!retryFiber) {
        const fiber = forkScoped(
          Effect.sleep(Duration.millis(1_000)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                if (retryFiber === fiber) retryFiber = undefined;
                return connect();
              }),
            ),
          ),
        );
        retryFiber = fiber;
      }
    }

    const drain = Effect.fnUntraced(
      function* (active: Stream) {
        const model = active.model;
        if (!model || active.draining || stream !== active) return;
        active.draining = true;
        do {
          const batch = active.queue;
          active.queue = [];
          let configFailed = snapshot.configFailed;
          let configStatus = snapshot.configStatus;
          for (const event of batch) {
            if (event.type === "ConfigLoaded") {
              configFailed = event.failed;
              configStatus = event.failed ? "failed" : "ok";
              if (active.settleConfigBaseline) {
                active.settleConfigBaseline();
              } else {
                if (gate?.stream === active) gate.finish(event.failed);
                // Live config reloads can alter output state (such as VRR) without changing wl_output geometry.
                if (!event.failed) requestOutputs();
              }
            } else {
              if (event.type === "OverviewOpenedOrClosed") {
                // Niri replicates its overview state before the initial ConfigLoaded.
                const liveOpen =
                  (active.sawOverview || !active.settleConfigBaseline) &&
                  event.open &&
                  !model.nativeOverviewOpen;
                active.sawOverview = true;
                if (liveOpen) {
                  if (ctx.dismissShellOverlay) yield* ctx.dismissShellOverlay();
                  if (snapshot.open) yield* publish({ open: false });
                }
              }
              model.apply(event);
            }
          }
          if (stream !== active) return;
          if (configFailed !== snapshot.configFailed || configStatus !== snapshot.configStatus) {
            yield* publish({ configFailed, configStatus });
          }
          if (stream !== active) return;
          yield* publishModel(model);
        } while (stream === active && active.queue.length > 0);
      },
      (effect, active) =>
        Effect.ensuring(
          effect,
          Effect.sync(() => {
            active.draining = false;
          }),
        ),
    );

    const connect = Effect.fnUntraced(function* () {
      if (stopped || stream || !supported) return;
      cancelRetry();
      const streamScope = Scope.makeUnsafe("sequential");
      const active: Stream = { scope: streamScope, queue: [], draining: false, sawOverview: false };
      stream = active;
      const outcome = yield* Scope.provide(
        Effect.gen(function* () {
          const state = yield* transport.openStream(
            (event) => {
              if (stream !== active) return;
              if (active.queue.length >= maxDepth) {
                disconnected(active);
                return;
              }
              active.queue.push(event);
              if (active.model && !active.draining && active.queue.length === 1) {
                forkScoped(
                  Effect.yieldNow.pipe(
                    Effect.andThen(drain(active)),
                    Effect.catch(() => Effect.sync(() => disconnected(active))),
                  ),
                );
              }
            },
            () => disconnected(active),
          );
          if (stream !== active) return;
          active.model = new NiriModel(state);
          const baselineReady = Deferred.makeUnsafe<void>();
          active.configBaseline = baselineReady;
          // Some older streams lack ConfigLoaded. Don't mistake their first live reload
          // result for a baseline once this bounded startup wait has ended.
          const baselineTimer = yield* Effect.forkScoped(
            Effect.sleep(Duration.millis(reloadMs)).pipe(
              Effect.andThen(Effect.sync(() => active.settleConfigBaseline?.())),
            ),
          );
          active.settleConfigBaseline = () => {
            delete active.settleConfigBaseline;
            baselineTimer.interruptUnsafe();
            Deferred.doneUnsafe(baselineReady, Effect.void);
          };
          yield* drain(active);
          if (stream !== active) return;
          if (ctx.registerOverviewHandler) {
            yield* ctx.registerOverviewHandler(() => toggleOverview());
          }
          registerPower(active);
          observeOutputs(active.model.outputs);
          requestSync();
          if (outputDirty) requestOutputs();
        }),
        streamScope,
      ).pipe(Effect.result);
      if (outcome._tag === "Failure") {
        disconnected(active);
      }
    });

    function registerPower(active: Stream): void {
      const register = ctx.registerDisplayPowerProvider;
      if (!register) return;
      // A replacement stream must not race an old registration or unregister on the Host bus.
      forkScoped(
        powerQueue
          .run(
            Effect.gen(function* () {
              if (stopped || stream !== active) return;
              const leaseScope = Scope.makeUnsafe("sequential");
              const registration = yield* Scope.provide(
                register((mode) =>
                  Effect.gen(function* () {
                    if (stopped || stream !== active) {
                      return yield* new NiriServiceError({
                        message: "Niri socket stream is not active",
                      });
                    }
                    const reply = yield* transport.sendRequest({
                      Action: mode === "off" ? { PowerOffMonitors: {} } : { PowerOnMonitors: {} },
                    });
                    if (reply !== "Handled") {
                      return yield* new NiriServiceError({
                        message:
                          "Niri display power request was not acknowledged (expected Handled)",
                      });
                    }
                  }),
                ),
                leaseScope,
              ).pipe(Effect.result);
              if (registration._tag === "Failure") {
                yield* Scope.close(leaseScope, Exit.void);
                return yield* Effect.fail(registration.failure);
              }
              if (stopped || stream !== active) {
                yield* Scope.close(leaseScope, Exit.void);
              } else {
                active.powerScope = leaseScope;
              }
            }),
          )
          .pipe(Effect.catch(reportEffect)),
        { startImmediately: true },
      );
    }

    const fetchOutputs = Effect.fnUntraced(function* () {
      const raw = yield* transport.sendRequest("Outputs");
      const reply = record(raw);
      return yield* Effect.try({
        try: () => parseOutputs(reply?.Outputs),
        catch: (cause) => new NiriServiceError({ message: errorText(cause) }),
      });
    });

    function observeOutputs(outputs: NiriState["outputs"]): void {
      let identityChanged = false;
      for (const output of outputs) {
        const old = knownOutputs.get(output.name);
        identityChanged ||=
          !old ||
          old.make !== output.make ||
          old.model !== output.model ||
          old.serial !== output.serial;
        knownOutputs.set(output.name, output);
      }
      if (identityChanged && config.confirmed_outputs_json !== "{}") requestSync();
      const pending = preview;
      if (!pending) return;
      const output = outputs.find((candidate) => candidate.name === pending.value.output);
      if (pending.restoring ? output !== undefined : !output?.logical) {
        forkScoped(outputQueue.run(revertPreview(pending)).pipe(Effect.catch(reportEffect)));
      }
    }

    function requestOutputs(): void {
      outputDirty = true;
      if (outputRefresh || !stream?.model) return;
      outputRefresh = true;
      const active = stream;
      const model = stream.model;
      forkScoped(
        Effect.gen(function* () {
          do {
            outputDirty = false;
            const latest = yield* fetchOutputs();
            if (stream !== active) break;
            model.outputs = latest;
            yield* publishModel(model);
            if (stream === active) observeOutputs(latest);
          } while (outputDirty && stream === active);
        }).pipe(
          Effect.catch(reportEffect),
          Effect.ensuring(
            Effect.sync(() => {
              outputRefresh = false;
              if (outputDirty && !stopped && stream?.model) requestOutputs();
            }),
          ),
        ),
      );
    }

    const sendAction = Effect.fnUntraced(function* (
      actionPayload: Extract<NiriRequest, { Action: object }>["Action"],
    ) {
      if (stopped || !stream?.model) {
        return yield* new NiriServiceError({ message: "Niri is not connected" });
      }
      yield* transport.sendRequest({ Action: actionPayload });
    });

    const toggleOverview = Effect.fnUntraced(function* (payload?: unknown) {
      const request = record(payload);
      const { open, mode = config.overview_mode } = request ?? {};
      if (open !== undefined && typeof open !== "boolean") {
        return yield* new NiriServiceError({ message: "open must be a boolean" });
      }
      if (mode !== "native" && mode !== "custom") {
        return yield* new NiriServiceError({ message: "Unknown overview mode" });
      }
      if (mode === "native" && stream?.model) {
        yield* sendAction(
          open === undefined
            ? { ToggleOverview: {} }
            : open
              ? { OpenOverview: {} }
              : { CloseOverview: {} },
        );
      } else {
        yield* publish({ open: open ?? !snapshot.open });
      }
    });

    const runAction = Effect.fnUntraced(function* (payload: unknown) {
      const input = record(payload);
      const id = input?.id;
      if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
        switch (input?.kind) {
          case "focus-workspace":
            yield* sendAction({ FocusWorkspace: { reference: { Id: id } } });
            return;
          case "focus-window":
            yield* sendAction({ FocusWindow: { id } });
            return;
          case "close-window":
            yield* sendAction({ CloseWindow: { id } });
            return;
        }
      }
      const workspaceIndex = input?.workspaceIndex;
      if (
        typeof workspaceIndex === "number" &&
        Number.isInteger(workspaceIndex) &&
        workspaceIndex >= 1 &&
        workspaceIndex <= 255
      ) {
        const model = stream?.model;
        const isColumn = input?.kind === "move-column-to-workspace";
        const windowId =
          typeof input?.windowId === "number" &&
          Number.isSafeInteger(input.windowId) &&
          input.windowId >= 0
            ? input.windowId
            : undefined;
        if (isColumn || (input?.kind === "move-window-to-workspace" && windowId !== undefined)) {
          const targetWindow = isColumn
            ? model?.focusedWindow()
            : windowId === undefined
              ? undefined
              : model?.windows.get(windowId);
          if (isColumn && (!targetWindow || targetWindow.floating)) {
            return yield* new NiriServiceError({ message: "No focused column to move" });
          }
          // Resolve the index on the originating output, not the shell's current monitor.
          const origin = model?.windowWorkspace(targetWindow);
          const target =
            origin &&
            model?.workspaces.find(
              (ws) => ws.output === origin.output && ws.index === workspaceIndex,
            );
          const move = {
            reference: target ? { Id: target.id } : { Index: workspaceIndex },
            focus: false,
          };
          yield* sendAction(
            isColumn
              ? { MoveColumnToWorkspace: move }
              : { MoveWindowToWorkspace: { ...move, window_id: windowId } },
          );
          return;
        }
      }
      return yield* new NiriServiceError({ message: "Invalid Niri action" });
    });

    const readBaseline = Effect.fnUntraced(function* () {
      if (!kdl) return yield* new NiriServiceError({ message: "Host KDL access is unavailable" });
      const next = yield* kdl.read("niri");
      if (
        baseline === undefined ||
        revisionOf(next) !== revisionOf(baseline) ||
        next.valid !== baseline.valid
      ) {
        nodes = next.user_nodes;
        bindings = readBindings(nodes, config.enable_binds);
      }
      baseline = next;
      return next;
    });

    const writeFragment = Effect.fnUntraced(function* (
      fragment: Fragment,
      content: string | null,
      source: KdlReadData,
      active: Stream,
      journal?: KdlCommitData[],
    ) {
      if (!kdl || stopped || stream !== active || desiredOnDisk.get(fragment) === content) return;
      const current = yield* readBaseline();
      if (stopped || stream !== active) return;
      if (!current.valid || revisionOf(current) !== revisionOf(source)) {
        return yield* new NiriServiceError({
          message: "User Niri configuration changed while preparing drop-ins",
        });
      }
      const stage = yield* kdl.stage({
        target: "niri",
        fragment,
        content,
        expectedRevision: current.revision,
      });
      if (stopped || stream !== active) return;
      if (!stage.changed) {
        desiredOnDisk.set(fragment, content);
        return;
      }

      // Only an active include can cause a reload. Arm before sending commit: its
      // ConfigLoaded may arrive before the Bus acknowledges the commit receipt.
      const path = `z-shell/${fragment}.kdl`;
      const referenced = current.includes.some((edge) => edge.target === path);
      let gateDeferred: Deferred.Deferred<boolean | undefined> | undefined;
      let activeGate: ReloadGate | undefined;
      if (wired(current) && (fragment === "entrypoint" || referenced)) {
        const deferred = Deferred.makeUnsafe<boolean | undefined>();
        gateDeferred = deferred;
        const gateForCommit: ReloadGate = {
          stream: active,
          finish(failed) {
            if (gate !== gateForCommit) return;
            gate = undefined;
            Deferred.doneUnsafe(deferred, Effect.succeed(failed));
          },
        };
        gate = gateForCommit;
        activeGate = gateForCommit;
      }

      yield* Effect.gen(function* () {
        const commit = yield* kdl.commit({ target: "niri", stageId: stage.stage_id });
        if (commit.changed && gateDeferred) {
          const observed = yield* Deferred.await(gateDeferred).pipe(
            Effect.timeoutOption(Duration.millis(reloadMs)),
          );
          const failed = Option.isSome(observed) && observed.value === true;
          if (failed && stream === active && !stopped) {
            const latest = yield* readBaseline();
            if (
              stream === active &&
              !stopped &&
              latest.valid &&
              revisionOf(latest) === revisionOf(source)
            ) {
              const rolled = yield* kdl
                .rollback({ target: "niri", commitId: commit.commit_id })
                .pipe(Effect.result);
              if (rolled._tag === "Success") {
                yield* publish({
                  lastRollback: {
                    commitId: commit.commit_id,
                    fragment,
                    restored: rolled.success.restored,
                  },
                });
              } else {
                yield* publish({
                  lastRollback: {
                    commitId: commit.commit_id,
                    fragment,
                    error: errorText(rolled.failure),
                  },
                });
              }
              return yield* new NiriServiceError({ message: `Niri rejected ${fragment}.kdl` });
            }
          }
        }
        if (commit.changed) journal?.push(commit);
        desiredOnDisk.set(fragment, content);
      }).pipe(Effect.ensuring(Effect.sync(() => activeGate?.finish(undefined))));
    });

    const reconcile = Effect.fnUntraced(function* (journal?: KdlCommitData[]) {
      const active = stream;
      if (!kdl || !active?.model || stopped) return;
      if (active.configBaseline) yield* Deferred.await(active.configBaseline);
      if (stream !== active || stopped) return;
      const source = yield* readBaseline();
      if (stream !== active || stopped) return;
      const input = readInput(nodes);
      bindings = readBindings(nodes, config.enable_binds);
      yield* publish({
        includeWired: wired(source),
        kdlLoaded: source.valid,
        configRoot: source.root_path ?? source.root,
        shadowWarnings: detectShadowWarnings(source, config),
        inputBaseline: source.valid ? input.baseline : null,
        bindConflicts: bindings.conflicts,
        diagnostic: source.error,
        config,
        ...(!source.valid ? { chromeXrayRuleSupported: null } : {}),
      });
      if (!source.valid) return;
      const want = config;
      const rulesXray = want.disable_chrome_xray ? xrayRule : overlayXrayRule;
      const contents: Record<(typeof fragments)[number], string | null | undefined> = {
        theme: want.enable_theme ? themeFragment(theme, want.border_preset) : null,
        rules: want.enable_rules ? wallpaperRule + rulesXray : null,
        input: inputFragment(want, reduced, input),
        outputs: want.enable_outputs
          ? outputsFragment(parseConfirmed(want.confirmed_outputs_json), nodes, knownOutputs)
          : null,
        binds: bindings.content,
      };
      let chromeXrayRuleSupported: boolean | null = null;
      for (const fragment of fragments) {
        const content = contents[fragment];
        if (content === undefined) continue; // No palette yet; leave a previously managed theme intact.
        const writeResult = yield* writeFragment(fragment, content, source, active, journal).pipe(
          Effect.result,
        );
        if (writeResult._tag === "Success") {
          if (fragment === "rules" && content?.includes(rulesXray)) {
            chromeXrayRuleSupported = true;
          }
        } else {
          if (
            fragment !== "rules" ||
            !want.enable_rules ||
            !hasReason(writeResult.failure, "validation_failed")
          ) {
            return yield* Effect.fail(writeResult.failure);
          }
          chromeXrayRuleSupported = false;
          yield* writeFragment("rules", wallpaperRule, source, active, journal);
        }
      }
      if (stream !== active || stopped) return;
      const includes = fragments
        .filter(
          (fragment) =>
            contents[fragment] ||
            (contents[fragment] === undefined &&
              (desiredOnDisk.get(fragment) ||
                source.includes.some(
                  (edge) => edge.target === `z-shell/${fragment}.kdl` && edge.status === "loaded",
                ))),
        )
        .map((fragment) => `include optional=true "z-shell/${fragment}.kdl"`);
      yield* writeFragment(
        "entrypoint",
        includes.length ? includes.join("\n") + "\n" : null,
        source,
        active,
        journal,
      );
      yield* publish({ chromeXrayRuleSupported });
    });

    function requestSync(): void {
      syncDirty = true;
      if (syncRunning || !stream?.model || !kdl || stopped) return;
      syncRunning = true;
      forkScoped(
        kdlQueue
          .run(
            Effect.gen(function* () {
              do {
                syncDirty = false;
                yield* reconcile().pipe(Effect.catch(reportEffect));
              } while (syncDirty && !stopped);
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                syncRunning = false;
                if (syncDirty && !stopped) requestSync();
              }),
            ),
          ),
      );
    }

    const sendOutput = Effect.fnUntraced(function* (
      output: string,
      change: OutputConfig,
      revert = false,
    ) {
      let failure: NiriServiceError | NiriSocketError | undefined;
      for (const request of outputRequests(output, change)) {
        const outcome = yield* transport.sendRequest(request).pipe(
          Effect.flatMap((raw) => {
            const reply = record(raw);
            return reply?.OutputConfigChanged === "Applied"
              ? Effect.void
              : Effect.fail(
                  new NiriServiceError({ message: `Niri did not apply the change to ${output}` }),
                );
          }),
          Effect.result,
        );
        if (outcome._tag === "Failure") {
          if (!revert) return yield* outcome.failure;
          failure ??= outcome.failure; // A failed mode restore must not skip restoring scale/position.
        }
      }
      if (failure) return yield* failure;
    });

    const revertPreview = Effect.fnUntraced(function* (pending: OutputPreview) {
      if (preview !== pending) return;
      if (!pending.restoring) {
        pending.restoring = true;
        pending.timer.interruptUnsafe();
        forkScoped(
          publish({
            pendingOutputConfirmation: null,
            outputRestorePending: pending.value.output,
          }).pipe(Effect.catch(reportEffect)),
        );
      }
      yield* sendOutput(pending.value.output, pending.value.previous, true);
      preview = undefined;
      forkScoped(publish({ outputRestorePending: null }).pipe(Effect.catch(reportEffect)));
      if (!stopped && stream?.model) requestOutputs();
    });

    const stageOutput = Effect.fnUntraced(function* (payload: unknown) {
      const active = stream;
      if (!active?.model || !config.enable_outputs || stopped) {
        return yield* new NiriServiceError({ message: "Live output controls are unavailable" });
      }
      if (preview)
        return yield* new NiriServiceError({
          message: "Confirm or revert the current display change first",
        });
      const input = record(payload);
      const change = yield* Effect.try({
        try: () => parseOutputConfig(input?.config),
        catch: (cause) => new NiriServiceError({ message: errorText(cause) }),
      });
      if (!outputKeys.some((key) => change[key] !== undefined)) {
        return yield* new NiriServiceError({ message: "No display change was requested" });
      }
      const output = input?.output;
      if (typeof output !== "string")
        return yield* new NiriServiceError({ message: "Missing output name" });
      if (kdl && !baseline) yield* kdlQueue.run(readBaseline());
      const live = (yield* fetchOutputs()).find((candidate) => candidate.name === output);
      if (stream !== active || !live || stopped)
        return yield* new NiriServiceError({ message: "Output is not connected" });
      knownOutputs.set(output, live);
      const previous = outputChanges(live, change, nodes);
      const nowMs = yield* Clock.currentTimeMillis;
      const value = { output, config: change, previous, expiresAt: nowMs + confirmationMs };
      const pending: OutputPreview = {
        value,
        restoring: false,
        timer: forkScoped(
          Effect.sleep(Duration.millis(confirmationMs)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                forkScoped(
                  outputQueue.run(revertPreview(pending)).pipe(Effect.catch(reportEffect)),
                );
              }),
            ),
          ),
        ),
      };
      preview = pending;
      const applyResult = yield* Effect.gen(function* () {
        yield* sendOutput(output, change);
        const afterMs = yield* Clock.currentTimeMillis;
        if (stream !== active || stopped || afterMs >= value.expiresAt) {
          return yield* new NiriServiceError({
            message: "Display preview expired or disconnected",
          });
        }
        yield* publish({ pendingOutputConfirmation: value });
      }).pipe(Effect.result);
      if (applyResult._tag === "Failure") {
        yield* revertPreview(pending).pipe(Effect.catch(reportEffect));
        return yield* Effect.fail(applyResult.failure);
      }
    });

    const confirmOutput = Effect.fnUntraced(function* () {
      const pending = preview;
      const active = stream;
      if (!pending || pending.restoring)
        return yield* new NiriServiceError({ message: "No display change to confirm" });
      const nowMs = yield* Clock.currentTimeMillis;
      if (!active?.model || !kdl || !ctx.patchPluginSettings || nowMs >= pending.value.expiresAt) {
        yield* revertPreview(pending);
        return yield* new NiriServiceError({
          message: "Display confirmation expired or persistence is unavailable",
        });
      }
      yield* kdlQueue.run(
        Effect.gen(function* () {
          if (active.configBaseline) yield* Deferred.await(active.configBaseline);
          // The write queue may have been busy when the user clicked Confirm.
          const readyMs = yield* Clock.currentTimeMillis;
          if (stopped || stream !== active || readyMs >= pending.value.expiresAt) {
            yield* revertPreview(pending);
            return yield* new NiriServiceError({
              message: "Display confirmation expired or disconnected",
            });
          }
          pending.timer.interruptUnsafe();
          const old = config;
          const journal: KdlCommitData[] = [];
          const commitOutcome = yield* Effect.gen(function* () {
            const confirmed = parseConfirmed(old.confirmed_outputs_json);
            confirmed.set(pending.value.output, {
              ...confirmed.get(pending.value.output),
              ...pending.value.config,
            });
            const json = JSON.stringify(Object.fromEntries(confirmed));
            config = { ...old, confirmed_outputs_json: json };
            yield* reconcile(journal);
            const saved = ctx.patchPluginSettings
              ? yield* ctx.patchPluginSettings({ confirmed_outputs_json: json })
              : false;
            if (stopped || stream !== active || !baseline?.valid || !saved) {
              return yield* new NiriServiceError({
                message: "Could not save the confirmed display configuration",
              });
            }
          }).pipe(Effect.result);

          if (commitOutcome._tag === "Failure") {
            config = old;
            yield* revertPreview(pending).pipe(Effect.catch(reportEffect));
            for (const commit of journal.reverse()) {
              yield* kdl
                .rollback({ target: "niri", commitId: commit.commit_id })
                .pipe(Effect.catch(reportEffect));
            }
            desiredOnDisk.clear();
            yield* publish({ config }).pipe(Effect.catch(reportEffect));
            return yield* Effect.fail(commitOutcome.failure);
          }
          preview = undefined;
          yield* publish({ pendingOutputConfirmation: null, config });
        }),
      );
    });

    const resetOverride = Effect.fnUntraced(function* (payload: unknown) {
      const input = record(payload);
      const raw = input?.fields ?? input?.field ?? payload;
      const fields = raw === "all" ? Object.keys(overrideFields) : Array.isArray(raw) ? raw : [raw];
      const patch: Partial<NiriConfig> = {};
      for (const field of fields) {
        if (typeof field !== "string" || !Object.hasOwn(overrideFields, field)) {
          return yield* new NiriServiceError({ message: "Unknown override field" });
        }
        patch[overrideFields[field as OverrideField][0]] = false;
      }
      const saved = ctx.patchPluginSettings ? yield* ctx.patchPluginSettings(patch) : false;
      if (!saved) return yield* new NiriServiceError({ message: "Could not reset overrides" });
      config = { ...config, ...patch };
      yield* publish({ config });
      yield* kdlQueue.run(reconcile());
    });

    yield* ctx.registerTopic("state", snapshot);

    const commands: Record<string, (payload?: unknown) => Effect.Effect<void, NiriCommandError>> = {
      "toggle-overview": toggleOverview,
      action: runAction,
      refresh: () =>
        Effect.suspend(() => {
          if (stream?.model) {
            requestOutputs();
            return Effect.void;
          }
          return connect();
        }),
      reapply: () =>
        kdlQueue.run(
          Effect.gen(function* () {
            desiredOnDisk.clear();
            yield* reconcile();
          }),
        ),
      "stage-output": (payload) => outputQueue.run(stageOutput(payload)),
      "confirm-output": () => outputQueue.run(confirmOutput()),
      "cancel-output": () =>
        outputQueue.run(Effect.suspend(() => (preview ? revertPreview(preview) : Effect.void))),
      "reset-override": resetOverride,
    };
    for (const [name, handler] of Object.entries(commands)) {
      yield* ctx.registerCommand(name, `Niri: ${name}`, ({ payload }) =>
        handler(payload).pipe(Effect.map(() => ({ data: snapshot }))),
      );
    }

    if (!supported) return;

    yield* ctx.registerLauncherProvider(
      "launcher",
      launcherHandlers(
        () => stream?.model,
        () => bindings.bindings,
        sendAction,
      ),
      "",
    );

    if (kdl) {
      const changes = yield* ctx.subscribe<{ revision: number }>("kdl.niri.changed", ({ data }) => {
        if (data.revision === watchedRevision) return Effect.void;
        watchedRevision = data.revision;
        return kdlQueue
          .run(
            Effect.gen(function* () {
              if (!stream?.model || stopped) return;
              const before = baseline;
              const after = yield* readBaseline();
              if (
                !before ||
                revisionOf(before) !== revisionOf(after) ||
                wired(before) !== wired(after) ||
                before.valid !== after.valid
              ) {
                requestSync();
              }
            }),
          )
          .pipe(Effect.catch(reportEffect));
      });
      watchedRevision = changes.data.revision;
    }

    const palette = yield* ctx.subscribe("theme", ({ data }) =>
      Effect.sync(() => {
        theme = data;
        requestSync();
      }),
    );
    theme = palette.data;

    const readMotion = (data: unknown) => record(record(data)?.theme)?.motion_scheme === "reduced";
    const settings = yield* ctx.subscribe("settings", ({ data }) =>
      Effect.sync(() => {
        const next = readMotion(data);
        if (next !== reduced) {
          reduced = next;
          requestSync();
        }
      }),
    );
    reduced = readMotion(settings.data);

    yield* ctx.subscribe("wayland.outputs", () => Effect.sync(requestOutputs));

    // Added last in LIFO scope so teardown stops timers, retires active stream, reverts pending
    // output preview, and drains queues before unregistering Bus commands/subscriptions/topics.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        stopped = true;
        cancelRetry();
        yield* retireActive();
        yield* Effect.all(
          [
            outputQueue
              .run(Effect.suspend(() => (preview ? revertPreview(preview) : Effect.void)))
              .pipe(Effect.ignore),
            kdlQueue.drain,
            powerQueue.drain,
          ],
          { concurrency: "unbounded" },
        );
      }),
    );

    yield* Effect.forkScoped(connect());
  });
}

export function createNiriPlugin(
  transportLayer: Layer.Layer<NiriTransport> = unavailableNiriTransportLayer,
): PluginDefinition<NiriConfig, BusError | PluginPermissionError> {
  return definePlugin<NiriConfig, BusError | PluginPermissionError>({
    manifest: {
      id: "z-shell/niri",
      title: "Niri",
      version: "0.1.0",
      pluginApi: 1,
      defaults: NIRI_DEFAULTS,
      entries: [
        { name: "service", kind: "service", title: "Niri Coordinator" },
        { name: "settings", kind: "settings_page", title: "Niri" },
        { name: "launcher", kind: "launcher_provider", title: "Niri Hotkeys & Actions" },
        { name: "overview", kind: "layer", title: "Niri Workspace Overview" },
      ],
      hostCapabilities: { shellSurfaces: true, controlChannel: true, namedSockets: ["niri"] },
      busPermissions: { displayPower: true },
    },
    setup: (ctx) => setup(ctx).pipe(Effect.provide(transportLayer)),
  });
}
