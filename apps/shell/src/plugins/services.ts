import { createPluginContext, type PluginCleanup, type PluginDefinition, type PluginKdlClient, type PluginRuntimeHooks } from "@z-shell/plugin-api";
import type { ZShellClient } from "@z-shell/sdk";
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
  /** Stops new runs and retires existing ones, including any setup still in flight. */
  dispose(): void;
}

type PluginServiceHost = {
  readonly hostClient: () => ZShellClient | undefined;
} & Required<Pick<PluginRuntimeHooks, "dismissShellOverlay" | "registerOverviewHandler">>;

interface ServiceSlot {
  readonly service: ComposedServiceDescriptor;
  queued: Readonly<Record<string, unknown>> | undefined;
  cleanup: PluginCleanup | undefined;
  busy: boolean;
}

function createServiceHooks(service: ComposedServiceDescriptor, host: PluginServiceHost): PluginRuntimeHooks {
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
    if (slot.busy || (disposed ? !slot.cleanup : !slot.queued)) return;
    const { service, cleanup } = slot;
    slot.busy = true;
    slot.cleanup = undefined;

    // A queued restart may be replaced while either setup or cleanup is in flight.
    // Never start another run on this connection until the previous leases are released.
    if (cleanup) {
      try {
        const pending = cleanup();
        if (pending) {
          void Promise.resolve(pending).then(
            () => settle(slot),
            error => {
              reportServiceError(service, error);
              settle(slot);
            },
          );
          return;
        }
      } catch (error) {
        reportServiceError(service, error);
      }
    }

    const pluginSettingsOverride = slot.queued;
    slot.queued = undefined;
    if (disposed || !pluginSettingsOverride) {
      slot.busy = false;
      return;
    }

    try {
      const definition = bundle.entryImports[service.importKey]?.default as PluginDefinition | undefined;
      if (!definition || typeof definition.setup !== "function") {
        throw new Error(`Plugin service entry ${service.entryId} must default-export a PluginDefinition`);
      }
      const defaults = definition.manifest?.defaults ?? {};
      const overrides = { ...service.pluginSettings, ...pluginSettingsOverride, ...service.settings };
      const hooks = host ? createServiceHooks(service, host) : { approvedBusPermissions: service.approvedBusPermissions };
      const result = definition.setup(createPluginContext(service.pluginId, client, defaults, overrides, undefined, hooks));
      if (typeof result === "function" || !result) {
        settle(slot, result || undefined);
      } else {
        void Promise.resolve(result).then(
          cleanup => settle(slot, cleanup || undefined),
          error => {
            reportServiceError(service, error);
            settle(slot);
          },
        );
      }
    } catch (error) {
      reportServiceError(service, error);
      settle(slot);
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
        advance(slot);
      }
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
