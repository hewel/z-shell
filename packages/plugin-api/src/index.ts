/**
 * Plugin manifest, capability, and scoped Effect lifecycle contract for z-shell plugins.
 * Strict ES2022 with zero Node/Bun/browser globals so plugins run inside zgui-js's embedded Ibex runtime.
 */

import {
  MAX_IDENTIFIER_LEN,
  MAX_SEGMENT_LEN,
  type CommandInvokeResult,
  type InhibitorScope,
  type TopicSnapshot,
  type ZShellClient,
} from "@z-shell/sdk";
import {
  acquireInhibitorEffect,
  invokeCommandEffect,
  publishTopicEffect,
  registerCommandScoped,
  registerLauncherProviderScoped,
  registerTopicScoped,
  releaseInhibitorEffect,
  subscribeScoped,
  toBusError,
  type BusError,
  type EffectCommandHandler,
  type EffectDisplayPowerHandler,
  type EffectLauncherProviderHandlers,
  type EffectSubscribeOptions,
  type EffectTopicListener,
} from "@z-shell/sdk/effect";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/** Current cumulative plugin API compatibility level (independent of package semver and bus protocol). */
export const PLUGIN_API_LEVEL = 1 as const;

export class PluginPermissionError extends Data.TaggedError("PluginPermissionError")<{
  readonly message: string;
}> {}

export type PluginEntryKind =
  | "widget"
  | "shortcut"
  | "panel"
  | "service"
  | "launcher_provider"
  | "settings_page"
  | "layer";

export interface PluginEntryDescriptor {
  /** Entry slug unique within this plugin (`author/plugin:entry`). */
  readonly name: string;
  readonly kind: PluginEntryKind;
  readonly title: string;
  readonly description?: string;
}

/**
 * Host capabilities aligned with `zgui-js/packages/build/src/build.ts` manifest schema.
 *
 * Ordinary plugins may NEVER declare `sessionLock`; the plugin composer resolves, minimizes,
 * and audits concrete paths before sealing the composed package into `zgui-js`'s `manifest.json`.
 */
export interface HostCapabilities {
  /** Allowlisted executable names or canonical paths (`zgui-js` field: `commands`). */
  readonly commands?: readonly string[];
  /** Read-only canonical absolute media directory prefixes or constrained runtime templates (`zgui-js` field: `imagePrefixes`). */
  readonly imagePrefixes?: readonly string[];
  /** Canonical Unix domain socket paths or constrained runtime templates (`zgui-js` field: `unixSockets`). */
  readonly unixSockets?: readonly string[];
  /** Named Unix socket bindings resolved by the host (`zgui-js` field: `namedSockets`). */
  readonly namedSockets?: readonly string[];
  /** Requests additional `zwlr_layer_shell_v1` shell surfaces (`zgui-js` field: `shellSurfaces`). */
  readonly shellSurfaces?: boolean;
  /** Requests inbound control channel access (`zgui-js` field: `controlChannel`). */
  readonly controlChannel?: boolean;
}

/** Separate daemon-bus permission declarations audited by the plugin composer. */
export interface BusPermissions {
  readonly topicsRead?: readonly string[];
  readonly topicsPublish?: readonly string[];
  readonly commandsRegister?: readonly string[];
  readonly inhibitors?: boolean;
  readonly displayPower?: boolean;
  readonly kdlRead?: readonly string[];
  readonly kdlManage?: readonly string[];
  readonly launcherProviders?: readonly string[];
}

/**
 * Typed descriptor derived from `plugin.toml` (the single source of truth).
 */
export interface PluginManifest<TConfig extends Record<string, unknown> = Record<string, unknown>> {
  /** Canonical plugin ID in `author/plugin` format. */
  readonly id: string;
  /** Package semantic version (`MAJOR.MINOR.PATCH`). */
  readonly version: string;
  /** Cumulative minimum `plugin_api` level required. */
  readonly pluginApi: number;
  readonly title: string;
  readonly description?: string;
  readonly entries: readonly PluginEntryDescriptor[];
  readonly defaults: TConfig;
  readonly hostCapabilities?: HostCapabilities;
  readonly busPermissions?: BusPermissions;
}

/** Per-mounted entry instance metadata (`PluginId → EntryId → InstanceId`). */
export interface EntryInstanceScope {
  readonly entryId: string;
  readonly instanceId: string;
  readonly outputId?: string;
}

/** Numbers retain their original KDL spelling, including values outside JS's exact range. */
export type KdlValueAst =
  | string
  | boolean
  | null
  | { readonly kind: "number"; readonly raw: string };

export interface KdlEntryAst {
  readonly name: string | null;
  readonly ty: string | null;
  readonly value: KdlValueAst;
}

export interface KdlNodeAst {
  readonly name: string;
  readonly ty: string | null;
  readonly entries: readonly KdlEntryAst[];
  readonly children: readonly KdlNodeAst[] | null;
  readonly source_path: string;
}

export interface KdlDocumentAst {
  readonly path: string;
  readonly managed: boolean;
  readonly dialect: "v1" | "v2";
  readonly nodes: readonly KdlNodeAst[];
}

export interface KdlIncludeEdge {
  readonly from: string;
  readonly target: string;
  readonly optional: boolean;
  readonly status: "loaded" | "optional_missing";
  readonly managed: boolean;
}

export interface KdlReadData {
  readonly root: string;
  /** Daemon-resolved canonical configuration root path. */
  readonly root_path?: string;
  readonly exists: boolean;
  readonly revision: number;
  /** User document bytes only; does not advance for managed drop-in writes. */
  readonly user_revision?: number;
  readonly valid: boolean;
  readonly error: string | null;
  readonly documents: readonly KdlDocumentAst[];
  readonly user_nodes: readonly KdlNodeAst[];
  readonly includes: readonly KdlIncludeEdge[];
}

export interface KdlStageData {
  readonly stage_id: string;
  readonly changed: boolean;
}

export interface KdlCommitData {
  readonly commit_id: string;
  readonly fragment: string;
  readonly changed: boolean;
}

export interface KdlRollbackData {
  readonly fragment: string;
  readonly restored: "previous" | "absent";
}

export interface PluginKdlClient {
  read(target: string): Effect.Effect<KdlReadData, BusError>;
  stage(input: {
    target: string;
    fragment: string;
    content: string | null;
    expectedRevision?: number;
  }): Effect.Effect<KdlStageData, BusError>;
  commit(input: { target: string; stageId: string }): Effect.Effect<KdlCommitData, BusError>;
  rollback(input: { target: string; commitId: string }): Effect.Effect<KdlRollbackData, BusError>;
}

export interface PluginRuntimeHooks {
  /** When supplied by the host, restricts registrations to the approved grants. */
  readonly approvedBusPermissions?: BusPermissions;
  readonly kdl?: PluginKdlClient;
  patchPluginSettings?(patch: Readonly<Record<string, unknown>>): Effect.Effect<boolean>;
  dismissShellOverlay?(): Effect.Effect<void>;
  registerOverviewHandler?<E = never, R = never>(
    handler: () => Effect.Effect<void, E, R>,
  ): Effect.Effect<void, never, R | Scope.Scope>;
  registerDisplayPowerProvider?<E = never, R = never>(
    handler: EffectDisplayPowerHandler<E, R>,
  ): Effect.Effect<void, BusError | PluginPermissionError, R | Scope.Scope>;
}

export type {
  BusError,
  EffectCommandHandler as PluginCommandHandler,
  EffectDisplayPowerHandler as PluginDisplayPowerHandler,
  EffectLauncherProviderHandlers as LauncherProviderHandlers,
  EffectSubscribeOptions as PluginSubscribeOptions,
  EffectTopicListener as PluginTopicListener,
} from "@z-shell/sdk/effect";

/**
 * Scoped Effect plugin runtime handle: omits raw `ZShellClient` so plugins interact only through
 * namespace-prefixed, `Scope`-managed operations whose Bus registrations clean up automatically.
 */
export interface PluginContext<
  TConfig extends Record<string, unknown> = Record<string, unknown>,
> extends Omit<PluginRuntimeHooks, "approvedBusPermissions"> {
  readonly pluginId: string;
  readonly config: Readonly<TConfig>;
  readonly instance?: EntryInstanceScope;
  subscribe<T = unknown, R = never>(
    topic: string,
    listenerOrOptions: EffectTopicListener<T, R> | EffectSubscribeOptions<T, R>,
  ): Effect.Effect<TopicSnapshot<T>, BusError, R | Scope.Scope>;
  registerTopic(
    subtopic: string,
    initial: unknown,
  ): Effect.Effect<
    { readonly topic_instance_id: number; readonly revision: number },
    BusError,
    Scope.Scope
  >;
  publishTopic(
    subtopic: string,
    data: unknown,
  ): Effect.Effect<{ readonly revision: number }, BusError>;
  registerCommand<E = never, R = never>(
    subcommand: string,
    description: string,
    handler: EffectCommandHandler<E, R>,
  ): Effect.Effect<void, BusError, R | Scope.Scope>;
  registerLauncherProvider<E = never, R = never>(
    entryName: string,
    handlers: EffectLauncherProviderHandlers<E, R>,
    prefix?: string,
  ): Effect.Effect<void, BusError | PluginPermissionError, R | Scope.Scope>;
  invokeCommand(
    name: string,
    args?: readonly string[],
    payload?: unknown,
  ): Effect.Effect<CommandInvokeResult, BusError>;
  acquireInhibitor(
    scope: InhibitorScope,
    reason: string,
  ): Effect.Effect<{ readonly cookie: number }, BusError>;
  releaseInhibitor(cookie: number): Effect.Effect<void, BusError>;
}

export interface PluginDefinition<
  TConfig extends Record<string, unknown> = Record<string, unknown>,
  E = Error,
  R = never,
> {
  readonly manifest: PluginManifest<TConfig>;
  setup(ctx: PluginContext<TConfig>): Effect.Effect<void, E, R | Scope.Scope>;
}

const SLUG_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;

export function isValidSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SEGMENT_LEN && SLUG_RE.test(value);
}

/** Validates dot-separated topic/command identifiers identically to `z-shell-protocol`. */
export function isValidTopicName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_IDENTIFIER_LEN) {
    return false;
  }
  return value.split(".").every(isValidSlug);
}

export const isValidCommandName = isValidTopicName;

/** Validates canonical `author/plugin` identifiers identically to `z-shell-protocol`. */
export function isValidPluginId(id: string): boolean {
  if (id.length === 0 || id.length > MAX_IDENTIFIER_LEN) {
    return false;
  }
  const parts = id.split("/");
  if (parts.length !== 2) return false;
  const [author, name] = parts;
  return author !== undefined && name !== undefined && isValidSlug(author) && isValidSlug(name);
}

export function formatPluginEntryId(pluginId: string, entryName: string): string {
  if (!isValidPluginId(pluginId)) {
    throw new Error(`invalid plugin id: ${JSON.stringify(pluginId)}`);
  }
  if (!isValidSlug(entryName)) {
    throw new Error(`invalid plugin entry name: ${JSON.stringify(entryName)}`);
  }
  const full = `${pluginId}:${entryName}`;
  if (full.length > MAX_IDENTIFIER_LEN) {
    throw new Error(`plugin entry id exceeds ${MAX_IDENTIFIER_LEN} bytes: ${full}`);
  }
  return full;
}

export function pluginTopicName(pluginId: string, subtopic: string): string {
  if (!isValidPluginId(pluginId)) {
    throw new Error(`invalid plugin id: ${JSON.stringify(pluginId)}`);
  }
  const full = `plugin.${pluginId.replace("/", ".")}.${subtopic}`;
  if (!isValidTopicName(full)) {
    throw new Error(`invalid plugin topic name: ${JSON.stringify(full)}`);
  }
  return full;
}

export function pluginCommandName(pluginId: string, subcommand: string): string {
  if (!isValidPluginId(pluginId)) {
    throw new Error(`invalid plugin id: ${JSON.stringify(pluginId)}`);
  }
  const full = `plugin.${pluginId.replace("/", ".")}.${subcommand}`;
  if (!isValidCommandName(full)) {
    throw new Error(`invalid plugin command name: ${JSON.stringify(full)}`);
  }
  return full;
}

/** Validates manifest identifiers and returns a deeply frozen [`PluginDefinition`]. */
export function definePlugin<TConfig extends Record<string, unknown>, E = Error, R = never>(
  definition: PluginDefinition<TConfig, E, R>,
): PluginDefinition<TConfig, E, R> {
  const { manifest } = definition;
  if (!isValidPluginId(manifest.id)) {
    throw new Error(`invalid plugin id in manifest: ${JSON.stringify(manifest.id)}`);
  }
  if (!Number.isInteger(manifest.pluginApi) || manifest.pluginApi < 1) {
    throw new Error(`pluginApi must be a positive integer, got ${manifest.pluginApi}`);
  }
  const seenEntries = new Set<string>();
  const frozenEntries = manifest.entries.map((entry) => {
    formatPluginEntryId(manifest.id, entry.name);
    if (seenEntries.has(entry.name)) {
      throw new Error(`duplicate entry name ${JSON.stringify(entry.name)} in ${manifest.id}`);
    }
    seenEntries.add(entry.name);
    return Object.freeze({ ...entry });
  });

  const frozenManifest: PluginManifest<TConfig> = Object.freeze({
    ...manifest,
    entries: Object.freeze(frozenEntries),
    defaults: Object.freeze({ ...manifest.defaults }),
  });

  return Object.freeze({
    manifest: frozenManifest,
    setup: definition.setup,
  });
}

/** Creates a scoped Effect [`PluginContext`] without exposing the raw [`ZShellClient`]. */
export function createPluginContext<TConfig extends Record<string, unknown>>(
  pluginId: string,
  client: ZShellClient,
  defaults: TConfig,
  overrides?: Partial<TConfig>,
  instance?: EntryInstanceScope,
  hooks?: PluginRuntimeHooks,
): PluginContext<TConfig> {
  if (!isValidPluginId(pluginId)) {
    throw new Error(`invalid plugin id: ${JSON.stringify(pluginId)}`);
  }
  const config = Object.freeze({ ...defaults, ...overrides }) as Readonly<TConfig>;
  const { approvedBusPermissions, registerDisplayPowerProvider, ...runtimeHooks } = hooks ?? {};
  const launcherEntries =
    approvedBusPermissions && new Set(approvedBusPermissions.launcherProviders);
  const ctxBase: PluginContext<TConfig> = {
    pluginId,
    config,
    ...(instance !== undefined ? { instance: Object.freeze({ ...instance }) } : {}),
    ...runtimeHooks,
    ...(registerDisplayPowerProvider
      ? {
          registerDisplayPowerProvider<E = never, R = never>(
            handler: EffectDisplayPowerHandler<E, R>,
          ) {
            if (approvedBusPermissions && approvedBusPermissions.displayPower !== true) {
              return Effect.fail(
                new PluginPermissionError({
                  message: `Display power provider is not approved: ${pluginId}`,
                }),
              );
            }
            return registerDisplayPowerProvider(handler);
          },
        }
      : {}),
    subscribe(topic, listenerOrOptions) {
      return subscribeScoped(client, topic, listenerOrOptions);
    },
    registerTopic(subtopic, initial) {
      return Effect.try({
        try: () => pluginTopicName(pluginId, subtopic),
        catch: toBusError,
      }).pipe(Effect.flatMap((topic) => registerTopicScoped(client, topic, initial, pluginId)));
    },
    publishTopic(subtopic, data) {
      return Effect.try({
        try: () => pluginTopicName(pluginId, subtopic),
        catch: toBusError,
      }).pipe(Effect.flatMap((topic) => publishTopicEffect(client, topic, data)));
    },
    registerCommand(subcommand, description, handler) {
      return Effect.try({
        try: () => pluginCommandName(pluginId, subcommand),
        catch: toBusError,
      }).pipe(
        Effect.flatMap((name) =>
          registerCommandScoped(client, name, description, handler, pluginId),
        ),
      );
    },
    registerLauncherProvider(entryName, handlers, prefix = "") {
      return Effect.gen(function* () {
        const entryId = yield* Effect.try({
          try: () => formatPluginEntryId(pluginId, entryName),
          catch: toBusError,
        });
        if (launcherEntries && !launcherEntries.has(entryId)) {
          return yield* new PluginPermissionError({
            message: `Launcher provider is not approved: ${entryId}`,
          });
        }
        yield* registerLauncherProviderScoped(client, entryId, prefix, handlers);
      });
    },
    invokeCommand(name, args, payload) {
      return invokeCommandEffect(client, name, args, payload);
    },
    acquireInhibitor(scope, reason) {
      return acquireInhibitorEffect(client, scope, reason, pluginId);
    },
    releaseInhibitor(cookie) {
      return releaseInhibitorEffect(client, cookie);
    },
  };
  return Object.freeze(ctxBase);
}
