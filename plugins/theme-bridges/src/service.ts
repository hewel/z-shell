import {
  PLUGIN_API_LEVEL,
  definePlugin,
  type BusError,
  type PluginContext,
  type PluginDefinition,
} from "@z-shell/plugin-api";
import type { CommandInvokeResult } from "@z-shell/sdk";
import { makeSerialQueue } from "@z-shell/sdk/effect";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

export interface ThemeBridgesConfig extends Record<string, unknown> {
  readonly enable_shojiwm: boolean;
  readonly enable_zen_browser: boolean;
  readonly shojiwm_socket: string;
  readonly zen_chrome_dir: string;
}

export interface ThemeTopicPayload {
  readonly mode: string;
  readonly roles: Readonly<Record<string, string>>;
  readonly revision?: number;
}

export type BridgeTargetState = "disabled" | "idle" | "applied" | "reverted" | "conflict" | "error";

export interface BridgeTargetStatus {
  readonly state: BridgeTargetState;
  readonly target: string | null;
  readonly lastRevision: number | null;
  readonly message: string | null;
}

export interface ThemeBridgesStatus {
  readonly lastThemeRevision: number | null;
  readonly shojiwm: BridgeTargetStatus;
  readonly zenBrowser: BridgeTargetStatus;
}

export interface ShojiWmThemeRequest {
  readonly method: "theme.set";
  readonly params: {
    readonly mode: string;
    readonly roles: Readonly<Record<string, string>>;
    readonly revision: number;
  };
}

export interface ZenRecoveryRecord {
  readonly schemaVersion: 1;
  readonly originalExists: boolean;
  readonly originalContent: string | null;
  readonly managedHash: string;
}

export class BridgeDisabledError extends Data.TaggedError("BridgeDisabledError")<{
  readonly state: "disabled" | "idle" | "reverted";
  readonly target: string | null;
  readonly message: string;
}> {}

export class BridgeConflictError extends Data.TaggedError("BridgeConflictError")<{
  readonly target: string;
  readonly message: string;
}> {}

export class BridgeFailureError extends Data.TaggedError("BridgeFailureError")<{
  readonly target: string | null;
  readonly message: string;
}> {}

export interface ThemeBridgesHostAdapters {
  readonly sendShojiWmTheme?: (
    socketPath: string,
    payload: ShojiWmThemeRequest,
  ) => Effect.Effect<void, BridgeFailureError>;
  readonly readFile?: (
    path: string,
    target: string,
  ) => Effect.Effect<string | null, BridgeFailureError>;
  readonly writeFileAtomic?: (
    path: string,
    content: string,
    target: string,
  ) => Effect.Effect<void, BridgeFailureError>;
  readonly removeFile?: (path: string, target: string) => Effect.Effect<void, BridgeFailureError>;
  readonly hashContent?: (content: string) => string;
}

export interface ThemeBridgesHostService {
  readonly sendShojiWmTheme: (
    socketPath: string,
    payload: ShojiWmThemeRequest,
  ) => Effect.Effect<void, BridgeFailureError>;
  readonly readFile: (
    path: string,
    target: string,
  ) => Effect.Effect<string | null, BridgeFailureError>;
  readonly writeFileAtomic: (
    path: string,
    content: string,
    target: string,
  ) => Effect.Effect<void, BridgeFailureError>;
  readonly removeFile: (path: string, target: string) => Effect.Effect<void, BridgeFailureError>;
  readonly hasZenApplyAdapters: boolean;
  readonly hasZenRevertAdapters: boolean;
  readonly hashContent: (content: string) => string;
}

export class ThemeBridgesHost extends Context.Service<ThemeBridgesHost, ThemeBridgesHostService>()(
  "z-shell/plugins/theme-bridges/ThemeBridgesHost",
) {}

export const THEME_BRIDGES_DEFAULTS: ThemeBridgesConfig = Object.freeze({
  enable_shojiwm: false,
  enable_zen_browser: false,
  shojiwm_socket: "",
  zen_chrome_dir: "",
});

const USER_CHROME_FILE = "userChrome.css";
const RECOVERY_FILE = "z-shell-theme-recovery.json";

/**
 * Pure-ES2022 deterministic 64-bit FNV-1a pair digest (16 hex chars x 2) used when no host SHA-256
 * helper is supplied, guaranteeing zero Node/DOM globals in the embedded runtime.
 */
export function deterministicContentHash(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (code >>> 8) ^ (code & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  const hex1 = h1.toString(16).padStart(8, "0");
  const hex2 = h2.toString(16).padStart(8, "0");
  return `fnv1a:${hex1}${hex2}:${content.length}`;
}

export function makeThemeBridgesHostLayer(
  adapters: ThemeBridgesHostAdapters = {},
): Layer.Layer<ThemeBridgesHost> {
  return Layer.succeed(ThemeBridgesHost, {
    sendShojiWmTheme:
      adapters.sendShojiWmTheme ??
      ((socketPath) =>
        Effect.fail(
          new BridgeFailureError({
            target: socketPath,
            message: "ShojiWM UDS adapter unavailable",
          }),
        )),
    readFile:
      adapters.readFile ??
      ((_path, target) =>
        Effect.fail(
          new BridgeFailureError({ target, message: "Zen Browser file adapter unavailable" }),
        )),
    writeFileAtomic:
      adapters.writeFileAtomic ??
      ((_path, _content, target) =>
        Effect.fail(
          new BridgeFailureError({ target, message: "Zen Browser file adapter unavailable" }),
        )),
    removeFile:
      adapters.removeFile ??
      ((_path, target) =>
        Effect.fail(
          new BridgeFailureError({ target, message: "Zen Browser file adapter unavailable" }),
        )),
    hasZenApplyAdapters: adapters.readFile !== undefined && adapters.writeFileAtomic !== undefined,
    hasZenRevertAdapters:
      adapters.readFile !== undefined &&
      adapters.writeFileAtomic !== undefined &&
      adapters.removeFile !== undefined,
    hashContent: adapters.hashContent ?? deterministicContentHash,
  });
}

function joinPath(dir: string, leaf: string): string {
  const trimmed = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  return `${trimmed}/${leaf}`;
}

function parseThemePayload(raw: unknown, topicRevision: number): ThemeTopicPayload | null {
  if (!Predicate.isObject(raw)) return null;
  const paletteObj = Predicate.isObject(raw.palette) ? raw.palette : raw;
  const rolesRaw = Predicate.isObject(raw.scheme) ? raw.scheme : (paletteObj.roles ?? raw.roles);
  if (!Predicate.isObject(rolesRaw)) return null;
  const roles: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rolesRaw)) {
    if (Predicate.isString(value) && value.length > 0) {
      roles[key] = value;
      count += 1;
    }
  }
  if (count === 0) return null;
  const modeRaw = raw.mode ?? paletteObj.mode;
  const mode =
    Predicate.isString(modeRaw) && modeRaw.length > 0
      ? modeRaw
      : typeof raw.dark === "boolean"
        ? raw.dark
          ? "dark"
          : "light"
        : "dark";
  const revRaw = raw.revision;
  const revision =
    typeof revRaw === "number" && Number.isInteger(revRaw) && revRaw >= 0 ? revRaw : topicRevision;
  return { mode, roles, revision };
}

function parseRecoveryRecord(raw: string): ZenRecoveryRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Predicate.isObject(parsed) || parsed.schemaVersion !== 1) return null;
    if (typeof parsed.originalExists !== "boolean") return null;
    if (parsed.originalContent !== null && !Predicate.isString(parsed.originalContent)) return null;
    if (!Predicate.isString(parsed.managedHash) || parsed.managedHash.length === 0) return null;
    return {
      schemaVersion: 1,
      originalExists: parsed.originalExists,
      originalContent: parsed.originalContent,
      managedHash: parsed.managedHash,
    };
  } catch {
    return null;
  }
}

/**
 * Generates deterministic, self-contained Zen Browser `userChrome.css` variables from a z-shell
 * Material 3 theme payload.
 */
export function generateZenUserChromeCss(theme: ThemeTopicPayload): string {
  const keys = Object.keys(theme.roles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lines: string[] = [
    "/* Generated by z-shell/theme-bridges. Do not edit while managed; run revert first. */",
    `/* mode: ${theme.mode} */`,
    ":root {",
  ];
  for (const key of keys) {
    const cssKey = key.replace(/[^a-zA-Z0-9_-]/g, "-");
    const color = theme.roles[key];
    if (color !== undefined) lines.push(`  --z-shell-${cssKey}: ${color};`);
  }
  const primary = theme.roles.primary ?? theme.roles.accent;
  const surface = theme.roles.surface ?? theme.roles.background;
  const onSurface = theme.roles.on_surface ?? theme.roles.onSurface;
  if (primary !== undefined) lines.push(`  --zen-primary-color: ${primary};`);
  if (surface !== undefined) lines.push(`  --zen-main-browser-background: ${surface};`);
  if (onSurface !== undefined) lines.push(`  --toolbar-color: ${onSurface};`);
  lines.push("}", "");
  return lines.join("\n");
}

function foldBridgeStatus(
  previous: BridgeTargetStatus,
  effect: Effect.Effect<
    BridgeTargetStatus,
    BridgeDisabledError | BridgeConflictError | BridgeFailureError,
    ThemeBridgesHost
  >,
): Effect.Effect<BridgeTargetStatus, never, ThemeBridgesHost> {
  return effect.pipe(
    Effect.catchTags({
      BridgeDisabledError: (error) =>
        Effect.succeed<BridgeTargetStatus>({
          state: error.state,
          target: error.target,
          lastRevision: null,
          message: error.message,
        }),
      BridgeConflictError: (error) =>
        Effect.succeed<BridgeTargetStatus>({
          state: "conflict",
          target: error.target,
          lastRevision: previous.lastRevision,
          message: error.message,
        }),
      BridgeFailureError: (error) =>
        Effect.succeed<BridgeTargetStatus>({
          state: "error",
          target: error.target,
          lastRevision: previous.lastRevision,
          message: error.message,
        }),
    }),
  );
}

export function createThemeBridgesPlugin(
  hostLayer: Layer.Layer<ThemeBridgesHost> = makeThemeBridgesHostLayer(),
): PluginDefinition<ThemeBridgesConfig, BusError> {
  return definePlugin<ThemeBridgesConfig, BusError>({
    manifest: {
      id: "z-shell/theme-bridges",
      version: "0.1.0",
      pluginApi: PLUGIN_API_LEVEL,
      title: "Theme Bridges",
      description:
        "Subscribes to the z-shell theme topic to drive optional ShojiWM theme.set UDS and reversible Zen Browser chrome styling",
      entries: [
        {
          name: "service",
          kind: "service",
          title: "External Theme Bridges",
          description:
            "Propagates z-shell Material 3 palette updates to optional ShojiWM and Zen Browser targets with conflict detection",
        },
        { name: "bridges", kind: "settings_page", title: "Theme Bridges" },
      ],
      defaults: THEME_BRIDGES_DEFAULTS,
      hostCapabilities: {
        controlChannel: true,
        unixSockets: ["$XDG_RUNTIME_DIR/shojiwm-${WAYLAND_DISPLAY}.sock"],
      },
      busPermissions: {
        topicsRead: ["theme"],
        topicsPublish: ["plugin.z-shell.theme-bridges.status"],
        commandsRegister: [
          "plugin.z-shell.theme-bridges.reapply",
          "plugin.z-shell.theme-bridges.revert",
        ],
        inhibitors: false,
      },
    },

    setup(ctx: PluginContext<ThemeBridgesConfig>) {
      return Effect.gen(function* () {
        const enableShojiWm = ctx.config.enable_shojiwm === true;
        const enableZen = ctx.config.enable_zen_browser === true;
        const shojiSocket = Predicate.isString(ctx.config.shojiwm_socket)
          ? ctx.config.shojiwm_socket.trim()
          : "";
        const zenChromeDir = Predicate.isString(ctx.config.zen_chrome_dir)
          ? ctx.config.zen_chrome_dir.trim()
          : "";

        let closed = false;
        let latestTheme: ThemeTopicPayload | null = null;
        let lastThemeRevision: number | null = null;
        const queue = makeSerialQueue();

        let shojiStatus: BridgeTargetStatus = {
          state: enableShojiWm ? "idle" : "disabled",
          target: enableShojiWm && shojiSocket.length > 0 ? shojiSocket : null,
          lastRevision: null,
          message: enableShojiWm ? null : "ShojiWM bridge disabled in settings",
        };
        let zenStatus: BridgeTargetStatus = {
          state: enableZen ? "idle" : "disabled",
          target:
            enableZen && zenChromeDir.length > 0 ? joinPath(zenChromeDir, USER_CHROME_FILE) : null,
          lastRevision: null,
          message: enableZen ? null : "Zen Browser bridge disabled in settings",
        };

        const snapshotStatus = (): ThemeBridgesStatus => ({
          lastThemeRevision,
          shojiwm: { ...shojiStatus },
          zenBrowser: { ...zenStatus },
        });

        const applyShojiWm = Effect.fnUntraced(function* (
          theme: ThemeTopicPayload,
          revision: number,
        ) {
          if (!enableShojiWm) {
            return yield* new BridgeDisabledError({
              state: "disabled",
              target: null,
              message: "ShojiWM bridge disabled in settings",
            });
          }
          if (shojiSocket.length === 0) {
            return yield* new BridgeFailureError({
              target: null,
              message: "shojiwm_socket setting is empty",
            });
          }
          const bridgeHost = yield* ThemeBridgesHost;
          yield* bridgeHost.sendShojiWmTheme(shojiSocket, {
            method: "theme.set",
            params: { mode: theme.mode, roles: theme.roles, revision },
          });
          return {
            state: "applied",
            target: shojiSocket,
            lastRevision: revision,
            message: null,
          } satisfies BridgeTargetStatus;
        });

        const applyZenBrowser = Effect.fnUntraced(function* (
          theme: ThemeTopicPayload,
          revision: number,
        ) {
          if (!enableZen) {
            return yield* new BridgeDisabledError({
              state: "disabled",
              target: null,
              message: "Zen Browser bridge disabled in settings",
            });
          }
          if (zenChromeDir.length === 0) {
            return yield* new BridgeFailureError({
              target: null,
              message: "zen_chrome_dir setting is empty",
            });
          }
          const cssPath = joinPath(zenChromeDir, USER_CHROME_FILE);
          const recoveryPath = joinPath(zenChromeDir, RECOVERY_FILE);
          const bridgeHost = yield* ThemeBridgesHost;
          if (!bridgeHost.hasZenApplyAdapters) {
            return yield* new BridgeFailureError({
              target: cssPath,
              message: "Zen Browser file adapter unavailable",
            });
          }

          const existingCss = yield* bridgeHost.readFile(cssPath, cssPath);
          const existingRecoveryRaw = yield* bridgeHost.readFile(recoveryPath, cssPath);
          let recovery: ZenRecoveryRecord | null = null;

          if (existingRecoveryRaw !== null) {
            recovery = parseRecoveryRecord(existingRecoveryRaw);
            if (recovery === null) {
              return yield* new BridgeConflictError({
                target: cssPath,
                message: "recovery record is corrupted; refusing to overwrite userChrome.css",
              });
            }
            if (
              existingCss !== null &&
              bridgeHost.hashContent(existingCss) !== recovery.managedHash
            ) {
              return yield* new BridgeConflictError({
                target: cssPath,
                message: "userChrome.css was modified externally; refusing to overwrite",
              });
            }
          }

          const cssContent = generateZenUserChromeCss(theme);
          const nextRecord: ZenRecoveryRecord = {
            schemaVersion: 1,
            originalExists: recovery !== null ? recovery.originalExists : existingCss !== null,
            originalContent: recovery !== null ? recovery.originalContent : existingCss,
            managedHash: bridgeHost.hashContent(cssContent),
          };
          yield* bridgeHost.writeFileAtomic(
            recoveryPath,
            `${JSON.stringify(nextRecord, null, 2)}\n`,
            cssPath,
          );
          yield* bridgeHost.writeFileAtomic(cssPath, cssContent, cssPath);
          return {
            state: "applied",
            target: cssPath,
            lastRevision: revision,
            message: null,
          } satisfies BridgeTargetStatus;
        });

        const revertZenBrowser = Effect.fnUntraced(function* (force: boolean) {
          if (zenChromeDir.length === 0) {
            return yield* new BridgeDisabledError({
              state: enableZen ? "idle" : "disabled",
              target: null,
              message: "zen_chrome_dir setting is empty",
            });
          }
          const cssPath = joinPath(zenChromeDir, USER_CHROME_FILE);
          const recoveryPath = joinPath(zenChromeDir, RECOVERY_FILE);
          const bridgeHost = yield* ThemeBridgesHost;
          if (!bridgeHost.hasZenRevertAdapters) {
            return yield* new BridgeFailureError({
              target: cssPath,
              message: "Zen Browser file adapter unavailable",
            });
          }
          const recoveryRaw = yield* bridgeHost.readFile(recoveryPath, cssPath);
          if (recoveryRaw === null) {
            return yield* new BridgeDisabledError({
              state: "reverted",
              target: cssPath,
              message: "no active Zen Browser theme recovery record",
            });
          }
          const recovery = parseRecoveryRecord(recoveryRaw);
          if (recovery === null) {
            return yield* new BridgeConflictError({
              target: cssPath,
              message: "recovery record is corrupted; cannot revert safely",
            });
          }
          const currentCss = yield* bridgeHost.readFile(cssPath, cssPath);
          if (
            !force &&
            currentCss !== null &&
            bridgeHost.hashContent(currentCss) !== recovery.managedHash
          ) {
            return yield* new BridgeConflictError({
              target: cssPath,
              message: "userChrome.css was modified externally; pass force=true to revert",
            });
          }

          if (recovery.originalExists && recovery.originalContent !== null) {
            yield* bridgeHost.writeFileAtomic(cssPath, recovery.originalContent, cssPath);
          } else {
            yield* bridgeHost.removeFile(cssPath, cssPath);
          }
          yield* bridgeHost.removeFile(recoveryPath, cssPath);
          return {
            state: "reverted",
            target: cssPath,
            lastRevision: null,
            message: null,
          } satisfies BridgeTargetStatus;
        });

        const applyAll = Effect.fnUntraced(function* (theme: ThemeTopicPayload, revision: number) {
          if (closed) return snapshotStatus();
          latestTheme = theme;
          lastThemeRevision = revision;
          // Apply each bridge independently so a failure in one never blocks the other.
          shojiStatus = yield* foldBridgeStatus(shojiStatus, applyShojiWm(theme, revision));
          zenStatus = yield* foldBridgeStatus(zenStatus, applyZenBrowser(theme, revision));
          const status = snapshotStatus();
          if (!closed) yield* ctx.publishTopic("status", status).pipe(Effect.ignore);
          return status;
        });

        yield* ctx.registerTopic("status", snapshotStatus());

        const initialTheme = yield* ctx.subscribe("theme", (update) => {
          const parsed = parseThemePayload(update.data, update.revision);
          return parsed !== null
            ? Effect.uninterruptible(
                queue.run(applyAll(parsed, parsed.revision ?? update.revision)),
              ).pipe(Effect.asVoid)
            : Effect.void;
        });

        const initialParsed = parseThemePayload(initialTheme.data, initialTheme.revision);
        if (initialParsed !== null) {
          yield* queue.run(
            applyAll(initialParsed, initialParsed.revision ?? initialTheme.revision),
          );
        }

        yield* ctx.registerCommand(
          "reapply",
          "Re-apply the latest committed shell theme to enabled external bridges",
          (): Effect.Effect<CommandInvokeResult, never, ThemeBridgesHost> =>
            queue.run(
              Effect.gen(function* () {
                const status =
                  latestTheme === null
                    ? snapshotStatus()
                    : yield* applyAll(latestTheme, lastThemeRevision ?? 0);
                return {
                  message:
                    latestTheme === null
                      ? "no theme snapshot received yet"
                      : "theme bridges reapplied",
                  data: status,
                };
              }),
            ),
        );

        yield* ctx.registerCommand(
          "revert",
          "Revert reversible Zen Browser chrome styling back to its pre-bridge state",
          ({ payload }): Effect.Effect<CommandInvokeResult, never, ThemeBridgesHost> => {
            const force =
              Predicate.isObject(payload) && typeof payload.force === "boolean"
                ? payload.force
                : false;
            return queue.run(
              Effect.gen(function* () {
                zenStatus = yield* foldBridgeStatus(zenStatus, revertZenBrowser(force));
                const next = snapshotStatus();
                if (!closed) yield* ctx.publishTopic("status", next).pipe(Effect.ignore);
                return {
                  message:
                    next.zenBrowser.state === "reverted"
                      ? "Zen Browser theme reverted"
                      : (next.zenBrowser.message ?? "Zen Browser revert did not complete"),
                  data: next,
                };
              }),
            );
          },
        );

        // Added last in LIFO scope so teardown marks closed and drains queued bridge I/O before
        // unregistering Bus commands and topics.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }).pipe(Effect.andThen(queue.drain)),
        );
      }).pipe(Effect.provide(hostLayer));
    },
  });
}

export default createThemeBridgesPlugin();
