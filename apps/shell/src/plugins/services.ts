import { createTimeout, runWithOwner } from "@hewel/zgui";
import { createPluginContext, type PluginCleanup, type PluginDefinition, type PluginKdlClient, type PluginRuntimeHooks } from "@z-shell/plugin-api";
import { BusRpcError, type DisplayPowerHandler, type ZShellClient } from "@z-shell/sdk";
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

type PluginServiceHost = {
  readonly hostClient: () => ZShellClient | undefined;
} & Required<Pick<PluginRuntimeHooks, "dismissShellOverlay" | "registerOverviewHandler">>;

interface ServiceSlot {
  readonly service: ComposedServiceDescriptor;
  queued: Readonly<Record<string, unknown>> | undefined;
  run?: ServiceRun;
  cleanup: PluginCleanup | undefined;
  busy: boolean;
}

type ReleaseProvider = () => Promise<void>;

interface ServiceRun {
  readonly providers: Set<ReleaseProvider>;
  stopping: boolean;
  retired?: Promise<void>;
}

function retireProviders(run: ServiceRun): Promise<void> | undefined {
  if (!run.stopping) {
    run.stopping = true;
    if (run.providers.size) run.retired = Promise.all([...run.providers].map(release => release())).then(() => {});
  }
  return run.retired;
}

function retryAfter(delay: number): Promise<void> {
  // Retirement outlives the controller's Solid owner; the bundle targets ES2022.
  return new Promise(resolve => { runWithOwner(null, () => createTimeout(resolve, delay)); });
}

type HostClientListener = (client: ZShellClient | undefined) => void;
type WatchHostClient = (listener: HostClientListener) => () => void;

function registerDisplayPower(
  service: ComposedServiceDescriptor,
  host: PluginServiceHost,
  watchHostClient: WatchHostClient,
  reportError: (error: unknown) => void,
  run: ServiceRun,
  handler: DisplayPowerHandler,
): Promise<ReleaseProvider> {
  if (run.stopping) return Promise.reject(new Error("Plugin service run is retiring"));
  let desired: ZShellClient | undefined;
  let registered: { client: ZShellClient; release: ReleaseProvider } | undefined;
  let generation = 0;
  let inFlight: Promise<void> | undefined;

  function bind(client: ZShellClient | undefined): Promise<void> {
    if (client === desired && (inFlight || registered?.client === client)) return inFlight ?? Promise.resolve();
    desired = client;
    const token = ++generation;
    async function reconcile() {
      let delay = 20;
      while (registered && token === generation) {
        try {
          await registered.release();
          registered = undefined;
        } catch (error) {
          // A different Host already owns the authority; this lease cannot receive work.
          if (error instanceof BusRpcError && error.code === "permission_denied") {
            registered = undefined;
          } else if (token === generation) {
            await retryAfter(delay);
            delay = Math.min(delay * 2, 250);
          }
        }
      }
      if (!client || token !== generation) return;

      delay = 20;
      for (let attempt = 0; token === generation; attempt++) {
        try {
          const release = await client.registerDisplayPowerProvider(service.pluginId, service.contentDigest, mode => {
            if (token !== generation) throw new Error("Display power Host connection is no longer active");
            return handler(mode);
          });
          // A newer generation waits on this one and must retire even a late registration.
          registered = { client, release };
          return;
        } catch (error) {
          if (token !== generation) return;
          if (!(error instanceof BusRpcError && error.code === "already_exists") || attempt === 7) throw error;
          await retryAfter(delay);
          delay = Math.min(delay * 2, 250);
        }
      }
    }
    const changed = inFlight ? inFlight.then(reconcile, reconcile) : reconcile();
    inFlight = changed;
    const clear = () => { if (inFlight === changed) inFlight = undefined; };
    void changed.then(clear, clear);
    return changed;
  }

  const unwatch = watchHostClient(client => { void bind(client).catch(reportError); });
  const release = () => {
    unwatch();
    return bind(undefined).then(() => { run.providers.delete(release); });
  };
  run.providers.add(release);
  return bind(host.hostClient()).then(() => release, async error => {
    await release();
    throw error;
  });
}

function createServiceHooks(
  service: ComposedServiceDescriptor,
  host: PluginServiceHost,
  watchHostClient: WatchHostClient,
  run: ServiceRun,
  reportError: (error: unknown) => void,
): PluginRuntimeHooks {
  const { pluginId, contentDigest, approvedBusPermissions } = service;
  async function invokeKdl<T>(name: string, payload: Record<string, unknown>): Promise<T> {
    const client = host.hostClient();
    if (!client) throw new Error("Host bus is not connected");
    const { data } = await client.invokeCommand(name, [], {
      ...payload, plugin_id: pluginId, content_digest: contentDigest,
    });
    return data as T;
  }
  const kdl: PluginKdlClient | undefined =
    approvedBusPermissions.kdlRead?.length || approvedBusPermissions.kdlManage?.length ? {
      read: target => invokeKdl("kdl.read", { target }),
      stage: ({ target, fragment, content, expectedRevision }) => invokeKdl("kdl.dropin.stage", {
        target, fragment, content,
        ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
      }),
      commit: ({ target, stageId }) => invokeKdl("kdl.dropin.commit", { target, stage_id: stageId }),
      rollback: ({ target, commitId }) => invokeKdl("kdl.dropin.rollback", { target, commit_id: commitId }),
    } : undefined;
  return {
    approvedBusPermissions,
    ...(kdl ? { kdl } : {}),
    ...(approvedBusPermissions.displayPower === true ? {
      registerDisplayPowerProvider: (handler: DisplayPowerHandler) =>
        registerDisplayPower(service, host, watchHostClient, reportError, run, handler),
    } : {}),
    dismissShellOverlay: host.dismissShellOverlay,
    registerOverviewHandler: host.registerOverviewHandler,
    async patchPluginSettings(settings) {
      const client = host.hostClient();
      if (!client) return false;
      try {
        await client.invokeCommand("settings.patch-plugin", [], { plugin_id: pluginId, settings });
        return true;
      } catch {
        return false;
      }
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
  const watchHostClient: WatchHostClient = listener => {
    hostClientListeners.add(listener);
    return () => { hostClientListeners.delete(listener); };
  };

  function reportServiceError(service: ComposedServiceDescriptor, error: unknown): void {
    try {
      onError?.(service, error);
    } catch {
      // Never allow an error observer to break sibling plugin lifecycle hooks.
    }
  }

  function settle(slot: ServiceSlot, cleanup?: PluginCleanup): void {
    slot.cleanup = cleanup;
    slot.busy = false;
    advance(slot);
  }

  function advance(slot: ServiceSlot): void {
    if (slot.busy || (disposed ? !slot.run && !slot.cleanup : !slot.queued && !slot.run?.stopping)) return;
    const { service, cleanup, run } = slot;
    slot.busy = true;
    slot.cleanup = undefined;
    delete slot.run;

    // A queued restart may be replaced while either setup or cleanup is in flight.
    // Never start another run on this connection until the previous leases are released.
    const retiring = run && retireProviders(run);
    let cleanupPending: void | Promise<void> = undefined;
    try {
      cleanupPending = cleanup?.();
    } catch (error) {
      reportServiceError(service, error);
    }
    const pending = retiring && cleanupPending
      ? Promise.allSettled([retiring, cleanupPending]).then(results => {
          for (const result of results) if (result.status === "rejected") reportServiceError(service, result.reason);
        })
      : retiring ?? cleanupPending;
    if (pending) {
      void pending.then(
        () => settle(slot),
        error => {
          reportServiceError(service, error);
          settle(slot);
        },
      );
      return;
    }

    const pluginSettingsOverride = slot.queued;
    slot.queued = undefined;
    if (disposed || !pluginSettingsOverride) {
      slot.busy = false;
      return;
    }

    const nextRun: ServiceRun = { providers: new Set(), stopping: false };
    slot.run = nextRun;
    const failSetup = (error: unknown) => {
      retireProviders(nextRun);
      reportServiceError(service, error);
      settle(slot);
    };
    try {
      const definition = bundle.entryImports[service.importKey]?.default as PluginDefinition | undefined;
      if (!definition || typeof definition.setup !== "function") {
        throw new Error(`Plugin service entry ${service.entryId} must default-export a PluginDefinition`);
      }
      const defaults = definition.manifest?.defaults ?? {};
      const overrides = { ...service.pluginSettings, ...pluginSettingsOverride, ...service.settings };
      const hooks = host
        ? createServiceHooks(service, host, watchHostClient, nextRun, error => reportServiceError(service, error))
        : { approvedBusPermissions: service.approvedBusPermissions };
      const result = definition.setup(createPluginContext(service.pluginId, client, defaults, overrides, undefined, hooks));
      if (typeof result === "function" || !result) {
        settle(slot, result || undefined);
      } else {
        void Promise.resolve(result).then(
          cleanup => settle(slot, cleanup || undefined),
          failSetup,
        );
      }
    } catch (error) {
      failSetup(error);
    }
  }

  for (const service of bundle.services) {
    const slot: ServiceSlot = { service, queued: {}, cleanup: undefined, busy: false };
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
        if (slot.busy && slot.run) retireProviders(slot.run);
        advance(slot);
      }
    },
    refreshHostClient() {
      if (disposed) return;
      const client = host?.hostClient();
      for (const listener of hostClientListeners) listener(client);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const entries = [...slots.values()].reverse();
      slots.clear();
      for (const slot of entries) {
        slot.queued = undefined;
        if (slot.busy && slot.run) retireProviders(slot.run);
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
