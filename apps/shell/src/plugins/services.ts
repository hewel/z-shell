import { createTimeout, runWithOwner } from "@hewel/zgui";
import {
  createPluginContext,
  type PluginDefinition,
  type PluginDisplayPowerHandler,
  type PluginKdlClient,
  type PluginRuntimeHooks,
} from "@z-shell/plugin-api";
import { BusRpcError, type ZShellClient } from "@z-shell/sdk";
import {
  BusTransportError,
  createServiceRuntime,
  invokeCommandEffect,
  makeClockFromTimeout,
  makeSerialQueue,
  registerDisplayPowerProviderEffect,
  runEffectInContext,
  type BusError,
} from "@z-shell/sdk/effect";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import type { ComposedServiceDescriptor } from "./composed.ts";

export interface ComposedServiceBundle {
  readonly entryImports: Readonly<Record<string, Record<string, unknown>>>;
  readonly services: readonly ComposedServiceDescriptor[];
}

export type PluginServiceErrorHandler = (
  service: ComposedServiceDescriptor,
  error: unknown,
) => void;

export interface ComposedServiceController {
  /** Cleanly restarts every service owned by `pluginId` with updated `[plugin_settings]` overrides. */
  restartPlugin(pluginId: string, pluginSettingsOverrides: Readonly<Record<string, unknown>>): void;
  /** Rebinds live display-power providers after the Host control connection changes. */
  refreshHostClient(): void;
  /** Stops new runs and retires existing ones, including any setup still in flight. */
  dispose(): void;
}

export interface PluginServiceHost {
  readonly hostClient: () => ZShellClient | undefined;
  dismissShellOverlay(): void;
  registerOverviewHandler(handler: () => void | Promise<void>): () => void;
}

type HostClientListener = (client: ZShellClient | undefined) => void;
type WatchHostClient = (listener: HostClientListener) => () => void;

interface ServiceSlot {
  readonly service: ComposedServiceDescriptor;
  queued: Readonly<Record<string, unknown>> | undefined;
  scope: Scope.Closeable | undefined;
  busy: boolean;
}

class DisplayPowerConnectionStaleError extends Data.TaggedError(
  "DisplayPowerConnectionStaleError",
)<{
  readonly message: string;
}> {}

class InvalidPluginServiceError extends Data.TaggedError("InvalidPluginServiceError")<{
  readonly entryId: string;
  readonly message: string;
}> {}

/** Shared shell Effect runtime backed by detached `@hewel/zgui` host timers. */
export const shellServiceRuntime = createServiceRuntime(
  makeClockFromTimeout((callback, delayMs) =>
    runWithOwner(null, () => createTimeout(callback, delayMs)),
  ),
);

const hostLeaseBackoff = Schedule.min([
  Schedule.exponential(Duration.millis(20)),
  Schedule.spaced(Duration.millis(250)),
]);

function isBusErrorCode(error: BusError, code: BusRpcError["code"]): boolean {
  return error instanceof BusRpcError && error.code === code;
}

function registerDisplayPower<E, R>(
  service: ComposedServiceDescriptor,
  host: PluginServiceHost,
  watchHostClient: WatchHostClient,
  reportError: (error: unknown) => void,
  handler: PluginDisplayPowerHandler<E, R>,
): Effect.Effect<void, BusError, R | Scope.Scope> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    let desired: ZShellClient | undefined;
    let registered:
      | { readonly client: ZShellClient; readonly release: Effect.Effect<void, BusError> }
      | undefined;
    let generation = 0;
    let pendingBind: Deferred.Deferred<void, BusError> | undefined;
    const queue = makeSerialQueue();

    const retireCurrent = Effect.fnUntraced(function* (token: number) {
      if (!registered || token !== generation) return;
      const current = registered;
      yield* current.release.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            registered = undefined;
          }),
        ),
        // A different Host already owns the authority; this lease cannot receive work.
        Effect.catchIf(
          (error) => isBusErrorCode(error, "permission_denied"),
          () =>
            Effect.sync(() => {
              registered = undefined;
            }),
        ),
        Effect.retry(
          hostLeaseBackoff.pipe(
            Schedule.while(() => registered !== undefined && token === generation),
          ),
        ),
        Effect.catchIf(
          () => token !== generation,
          () => Effect.void,
        ),
      );
    });

    const acquireLease = Effect.fnUntraced(function* (target: ZShellClient, token: number) {
      const lease = yield* registerDisplayPowerProviderEffect<
        E | DisplayPowerConnectionStaleError,
        never
      >(target, service.pluginId, service.contentDigest, (mode) =>
        token !== generation
          ? Effect.fail(
              new DisplayPowerConnectionStaleError({
                message: "Display power Host connection is no longer active",
              }),
            )
          : Effect.provideContext(handler(mode), context),
      ).pipe(
        Effect.retry(($) =>
          $(hostLeaseBackoff).pipe(
            Schedule.upTo({ times: 7 }),
            Schedule.while(
              ({ input }) => token === generation && isBusErrorCode(input, "already_exists"),
            ),
          ),
        ),
      );
      // A newer generation waits on the queue and must retire even a late registration.
      registered = { client: target, release: lease.release };
    });

    const reconcile = Effect.fnUntraced(function* (
      client: ZShellClient | undefined,
      token: number,
    ) {
      yield* queue.run(
        Effect.gen(function* () {
          yield* retireCurrent(token);
          if (!client || token !== generation) return;
          yield* acquireLease(client, token).pipe(
            Effect.catchIf(
              () => token !== generation,
              () => Effect.void,
            ),
          );
        }),
      );
    });

    const bind = Effect.fnUntraced(function* (
      client: ZShellClient | undefined,
    ): Effect.fn.Return<void, BusError> {
      if (client === desired) {
        if (pendingBind) return yield* Deferred.await(pendingBind);
        if (registered?.client === client) return;
      }
      desired = client;
      const token = ++generation;
      const done = Deferred.makeUnsafe<void, BusError>();
      pendingBind = done;
      const outcome = yield* reconcile(client, token).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pendingBind === done) pendingBind = undefined;
          }),
        ),
        Effect.result,
      );
      if (outcome._tag === "Success") {
        Deferred.doneUnsafe(done, Effect.void);
        return;
      }
      Deferred.doneUnsafe(done, Effect.fail(outcome.failure));
      return yield* Effect.fail(outcome.failure);
    });

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const unwatch = watchHostClient((client) => {
          shellServiceRuntime.fork(
            bind(client).pipe(Effect.catch((error) => Effect.sync(() => reportError(error)))),
          );
        });
        yield* bind(host.hostClient()).pipe(
          Effect.onError(() =>
            Effect.sync(unwatch).pipe(Effect.andThen(bind(undefined)), Effect.ignore),
          ),
        );
        return unwatch;
      }),
      (unwatch) =>
        Effect.sync(unwatch).pipe(
          Effect.andThen(bind(undefined)),
          Effect.catch((error) => Effect.sync(() => reportError(error))),
        ),
    );
  });
}

function createServiceHooks(
  service: ComposedServiceDescriptor,
  host: PluginServiceHost,
  watchHostClient: WatchHostClient,
  reportError: (error: unknown) => void,
): PluginRuntimeHooks {
  const { pluginId, contentDigest, approvedBusPermissions } = service;
  const invokeKdl = <T>(
    name: string,
    payload: Record<string, unknown>,
  ): Effect.Effect<T, BusError> =>
    Effect.gen(function* () {
      const client = host.hostClient();
      if (!client) {
        return yield* new BusTransportError({ message: "Host bus is not connected" });
      }
      const { data } = yield* invokeCommandEffect(client, name, [], {
        ...payload,
        plugin_id: pluginId,
        content_digest: contentDigest,
      });
      return data as T;
    });

  const kdl: PluginKdlClient | undefined =
    approvedBusPermissions.kdlRead?.length || approvedBusPermissions.kdlManage?.length
      ? {
          read: (target) => invokeKdl("kdl.read", { target }),
          stage: ({ target, fragment, content, expectedRevision }) =>
            invokeKdl("kdl.dropin.stage", {
              target,
              fragment,
              content,
              ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
            }),
          commit: ({ target, stageId }) =>
            invokeKdl("kdl.dropin.commit", { target, stage_id: stageId }),
          rollback: ({ target, commitId }) =>
            invokeKdl("kdl.dropin.rollback", { target, commit_id: commitId }),
        }
      : undefined;

  return {
    approvedBusPermissions,
    ...(kdl ? { kdl } : {}),
    ...(approvedBusPermissions.displayPower === true
      ? {
          registerDisplayPowerProvider: <E = never, R = never>(
            handler: PluginDisplayPowerHandler<E, R>,
          ) => registerDisplayPower(service, host, watchHostClient, reportError, handler),
        }
      : {}),
    dismissShellOverlay: () => Effect.sync(() => host.dismissShellOverlay()),
    registerOverviewHandler<E = never, R = never>(handler: () => Effect.Effect<void, E, R>) {
      return Effect.context<R>().pipe(
        Effect.flatMap((services) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              host.registerOverviewHandler(() => runEffectInContext(services, handler())),
            ),
            (unregister) => Effect.sync(unregister),
          ),
        ),
        Effect.asVoid,
      );
    },
    patchPluginSettings(settings) {
      return Effect.gen(function* () {
        const client = host.hostClient();
        if (!client) return false;
        const result = yield* invokeCommandEffect(client, "settings.patch-plugin", [], {
          plugin_id: pluginId,
          settings,
        }).pipe(Effect.result);
        return result._tag === "Success";
      });
    },
  };
}

/**
 * Starts all composed plugin service entries against the active public bus client and returns a
 * controller capable of restarting an individual plugin's services when its settings change.
 */
export function createComposedServiceController(
  bundle: ComposedServiceBundle,
  client: ZShellClient,
  onError?: PluginServiceErrorHandler,
  host?: PluginServiceHost,
): ComposedServiceController {
  let disposed = false;
  const slots = new Map<string, ServiceSlot>();
  const hostClientListeners = new Set<HostClientListener>();
  const watchHostClient: WatchHostClient = (listener) => {
    hostClientListeners.add(listener);
    return () => {
      hostClientListeners.delete(listener);
    };
  };

  function reportServiceError(service: ComposedServiceDescriptor, error: unknown): void {
    try {
      onError?.(service, error);
    } catch {
      // Never allow an error observer to break sibling plugin lifecycle hooks.
    }
  }

  function hasPendingWork(slot: ServiceSlot): boolean {
    return disposed ? slot.scope !== undefined : slot.queued !== undefined;
  }

  const closeScope = (
    scope: Scope.Closeable,
    report: (error: unknown) => void,
  ): Effect.Effect<void> =>
    Scope.close(scope, Exit.void).pipe(
      Effect.catchCause((cause) => Effect.sync(() => report(Cause.squash(cause)))),
    );

  const runSlotLoop = Effect.fnUntraced(
    function* (slot: ServiceSlot) {
      while (hasPendingWork(slot)) {
        const { service, scope } = slot;
        const report = (error: unknown) => reportServiceError(service, error);

        if (scope !== undefined) {
          slot.scope = undefined;
          // Never start another run on this connection until the previous scope's leases are released.
          yield* closeScope(scope, report);
          continue;
        }

        const pluginSettingsOverride = slot.queued;
        slot.queued = undefined;
        if (disposed || !pluginSettingsOverride) break;

        const nextScope = Scope.makeUnsafe("sequential");
        const setupExit = yield* Effect.exit(
          Scope.provide(
            Effect.suspend(() => {
              const definition = bundle.entryImports[service.importKey]?.default as
                | PluginDefinition
                | undefined;
              if (!definition || typeof definition.setup !== "function") {
                return Effect.fail(
                  new InvalidPluginServiceError({
                    entryId: service.entryId,
                    message: `Plugin service entry ${service.entryId} must default-export a PluginDefinition`,
                  }),
                );
              }
              const defaults = definition.manifest?.defaults ?? {};
              const overrides = {
                ...service.pluginSettings,
                ...pluginSettingsOverride,
                ...service.settings,
              };
              const hooks = host
                ? createServiceHooks(service, host, watchHostClient, report)
                : { approvedBusPermissions: service.approvedBusPermissions };
              return definition.setup(
                createPluginContext(
                  service.pluginId,
                  client,
                  defaults,
                  overrides,
                  undefined,
                  hooks,
                ),
              );
            }),
            nextScope,
          ),
        );

        if (Exit.isSuccess(setupExit)) {
          slot.scope = nextScope;
        } else {
          report(Cause.squash(setupExit.cause));
          yield* closeScope(nextScope, report);
        }
      }
    },
    (effect, slot) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => {
          slot.busy = false;
        }),
      ),
  );

  function advance(slot: ServiceSlot): void {
    if (slot.busy || !hasPendingWork(slot)) return;
    slot.busy = true;
    shellServiceRuntime.fork(runSlotLoop(slot));
  }

  for (const service of bundle.services) {
    const slot: ServiceSlot = { service, queued: {}, scope: undefined, busy: false };
    slots.set(service.entryId, slot);
    advance(slot);
  }

  return {
    restartPlugin(pluginId, pluginSettingsOverrides) {
      if (disposed) return;
      for (const service of bundle.services) {
        if (service.pluginId !== pluginId) continue;
        const slot = slots.get(service.entryId)!;
        slots.delete(service.entryId);
        slots.set(service.entryId, slot);
        slot.queued = pluginSettingsOverrides;
        advance(slot);
      }
    },
    refreshHostClient() {
      if (disposed) return;
      const current = host?.hostClient();
      for (const listener of hostClientListeners) listener(current);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const entries = [...slots.values()].reverse();
      slots.clear();
      for (const slot of entries) {
        slot.queued = undefined;
        advance(slot);
      }
    },
  };
}

/**
 * Starts all composed plugin service entries against the active public bus client and returns a
 * synchronous teardown callback.
 */
export function startComposedPluginServices(
  bundle: ComposedServiceBundle,
  client: ZShellClient,
  onError?: PluginServiceErrorHandler,
): () => void {
  const controller = createComposedServiceController(bundle, client, onError);
  return () => controller.dispose();
}
