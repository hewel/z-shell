import { definePlugin, type BusError, type PluginDefinition } from "@z-shell/plugin-api";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

export type AiUsageConfig = {
  refresh_seconds: number;
  codex_resets_url: string;
  timeout_ms: number;
};

export interface QuotaEntry {
  readonly provider: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly remainingPercent: number | null;
  readonly resetsAt: string | null;
  readonly detail: string | null;
  readonly status: string;
}

interface ProviderResetCredits {
  readonly provider: string;
  readonly available: number;
  readonly credits: readonly { readonly title: string; readonly expiresAt: string | null }[];
}

interface CodexReset {
  readonly kind: string | null;
  readonly announcedAt: string | null;
  readonly scheduledFor: string | null;
}

interface CodexResets {
  readonly latest: CodexReset | null;
  readonly scheduled: CodexReset | null;
  readonly forecastChancePercent: number | null;
  readonly generatedAt: string | null;
}

type PollSource = "command" | "network";
type ErrorCode = "timeout" | "failed" | "invalid_response";

export interface AiUsageSnapshot {
  readonly quotas: readonly QuotaEntry[];
  readonly resetCredits: readonly ProviderResetCredits[];
  readonly codexResets: CodexResets | null;
  readonly updatedAt: number | null;
  readonly lastError: {
    readonly source: PollSource;
    readonly code: ErrorCode;
    readonly message: string;
  } | null;
  readonly stale: boolean;
  readonly offlineBlocked: boolean;
  readonly backoffMs: number;
}

export type CommandResult = { readonly stdout: string; readonly status: number | null };

export class AiUsageTimeoutError extends Data.TaggedError("AiUsageTimeoutError")<{
  readonly source: PollSource;
}> {}

export class AiUsageInvalidResponseError extends Data.TaggedError("AiUsageInvalidResponseError")<{
  readonly source: PollSource;
}> {}

export class AiUsageRequestError extends Data.TaggedError("AiUsageRequestError")<{
  readonly source: PollSource;
  readonly cause: unknown;
}> {}

export type AiUsagePollError =
  | AiUsageTimeoutError
  | AiUsageInvalidResponseError
  | AiUsageRequestError;

export interface AiUsageHostService {
  readonly execCommand: (
    cmd: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Effect.Effect<CommandResult | string, AiUsageRequestError>;
  readonly fetchJson: (
    url: string,
    timeoutMs: number,
  ) => Effect.Effect<unknown, AiUsageRequestError>;
}

export class AiUsageHost extends Context.Service<AiUsageHost, AiUsageHostService>()(
  "z-shell/plugins/ai-usage/AiUsageHost",
) {}

interface ZguiHost {
  readonly __zguiServices?: {
    spawnCommand(
      cmd: string,
      args: readonly string[],
    ): { readonly promise: Promise<CommandResult>; readonly cancel: () => void };
  };
}

const host = globalThis as ZguiHost;
export const defaultAiUsageHostLayer: Layer.Layer<AiUsageHost> = Layer.succeed(AiUsageHost, {
  execCommand: (cmd, args) =>
    Effect.callback((resume) => {
      if (!host.__zguiServices) {
        resume(
          Effect.fail(
            new AiUsageRequestError({
              source: "command",
              cause: new Error("zgui-js command service unavailable"),
            }),
          ),
        );
        return;
      }
      const request = host.__zguiServices.spawnCommand(cmd, args);
      let cancelled = false;
      void request.promise.then(
        (result) => resume(Effect.succeed(result)),
        (cause: unknown) =>
          resume(Effect.fail(new AiUsageRequestError({ source: "command", cause }))),
      );
      return Effect.sync(() => {
        if (cancelled) return;
        cancelled = true;
        request.cancel();
      });
    }),
  fetchJson: () =>
    // zgui-js has no HTTP host service. A composition enabling the feed supplies an HTTP adapter.
    Effect.fail(
      new AiUsageRequestError({ source: "network", cause: new Error("HTTP adapter unavailable") }),
    ),
});

const BACKOFF_CAP_MS = 3_600_000;

function nonEmptyText(value: unknown): string | null {
  return Predicate.isString(value) && value.length > 0 ? value : null;
}

function clampPercent(value: unknown): number | null {
  const numeric = Predicate.isString(value) && value.trim() !== "" ? Number(value) : value;
  return Predicate.isNumber(numeric) && Number.isFinite(numeric)
    ? Math.max(0, Math.min(100, numeric))
    : null;
}

const parseQuotas = Effect.fnUntraced(function* (
  result: CommandResult | string,
): Effect.fn.Return<
  Pick<AiUsageSnapshot, "quotas" | "resetCredits">,
  AiUsageInvalidResponseError | AiUsageRequestError
> {
  if (!Predicate.isString(result) && result.status !== 0) {
    return yield* new AiUsageRequestError({
      source: "command",
      cause: new Error("nonzero command status"),
    });
  }
  const raw = yield* Effect.try({
    try: () => JSON.parse(Predicate.isString(result) ? result : result.stdout) as unknown,
    catch: () => new AiUsageInvalidResponseError({ source: "command" }),
  });
  if (!Predicate.isObject(raw) || raw.schema_version !== 1 || !Array.isArray(raw.entries)) {
    return yield* new AiUsageInvalidResponseError({ source: "command" });
  }
  const quotas: QuotaEntry[] = [];
  const resetCredits: ProviderResetCredits[] = [];
  for (const item of raw.entries as unknown[]) {
    if (!Predicate.isObject(item))
      return yield* new AiUsageInvalidResponseError({ source: "command" });
    const provider = nonEmptyText(item.id);
    if (!provider) return yield* new AiUsageInvalidResponseError({ source: "command" });
    const resets = item.reset_credits;
    if (
      Predicate.isObject(resets) &&
      typeof resets.available === "number" &&
      Number.isSafeInteger(resets.available) &&
      resets.available >= 0
    ) {
      const credits = [];
      for (const credit of Array.isArray(resets.credits) ? resets.credits : []) {
        if (!Predicate.isObject(credit)) continue;
        credits.push({
          title: nonEmptyText(credit.title) ?? "Reset credit",
          expiresAt: nonEmptyText(credit.expires_at),
        });
      }
      resetCredits.push({ provider, available: resets.available, credits });
    }
    const status = nonEmptyText(item.status) ?? "unknown";
    if (item.metrics !== undefined && !Array.isArray(item.metrics)) {
      return yield* new AiUsageInvalidResponseError({ source: "command" });
    }
    const metrics: readonly unknown[] = item.metrics ?? [];
    if (metrics.length === 0) {
      quotas.push({
        provider,
        label: nonEmptyText(item.display_name) ?? provider,
        usedPercent: null,
        remainingPercent: null,
        resetsAt: null,
        detail: null,
        status,
      });
    }
    for (const metricItem of metrics) {
      if (!Predicate.isObject(metricItem))
        return yield* new AiUsageInvalidResponseError({ source: "command" });
      const usedPercent = clampPercent(metricItem.percent);
      quotas.push({
        provider,
        label: nonEmptyText(metricItem.label) ?? nonEmptyText(item.display_name) ?? provider,
        usedPercent,
        remainingPercent: usedPercent === null ? null : 100 - usedPercent,
        resetsAt: nonEmptyText(metricItem.reset_at),
        detail: nonEmptyText(metricItem.detail),
        status,
      });
    }
  }
  return { quotas, resetCredits };
});

function parseResetEvent(value: unknown): CodexReset | null {
  if (!Predicate.isObject(value)) return null;
  return {
    kind: nonEmptyText(value.reset_type),
    announcedAt: nonEmptyText(value.announced_at),
    scheduledFor: nonEmptyText(value.scheduled_for),
  };
}

const parseResets = Effect.fnUntraced(function* (
  value: unknown,
): Effect.fn.Return<CodexResets, AiUsageInvalidResponseError> {
  if (
    !Predicate.isObject(value) ||
    !Predicate.isObject(value.meta) ||
    !Predicate.isObject(value.data)
  ) {
    return yield* new AiUsageInvalidResponseError({ source: "network" });
  }
  const { meta, data } = value;
  if (meta.api_version !== "v1")
    return yield* new AiUsageInvalidResponseError({ source: "network" });
  const activeWatch = Predicate.isObject(data.active_watch) ? data.active_watch : undefined;
  return {
    latest: parseResetEvent(data.latest_reset),
    scheduled: parseResetEvent(data.scheduled_reset),
    forecastChancePercent: clampPercent(activeWatch?.reset_chance_percent),
    generatedAt: nonEmptyText(meta.generated_at),
  };
});

function formatPollError(error: AiUsagePollError): NonNullable<AiUsageSnapshot["lastError"]> {
  const code: ErrorCode =
    error._tag === "AiUsageTimeoutError"
      ? "timeout"
      : error._tag === "AiUsageInvalidResponseError"
        ? "invalid_response"
        : "failed";
  const name = error.source === "command" ? "ai-usagebar" : "Codex Resets";
  const detail =
    code === "timeout"
      ? "timed out"
      : code === "invalid_response"
        ? "returned invalid JSON data"
        : "request failed";
  // Command stderr, transport errors and the configured URL can contain credentials.
  return { source: error.source, code, message: `${name} ${detail}` };
}

function withSourceTimeout<A>(
  source: PollSource,
  timeoutMs: number,
  effect: Effect.Effect<A, AiUsageRequestError>,
): Effect.Effect<A, AiUsageRequestError | AiUsageTimeoutError> {
  return effect.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.fail(new AiUsageTimeoutError({ source })),
    }),
  );
}

export function createAiUsagePlugin(
  hostLayer: Layer.Layer<AiUsageHost> = defaultAiUsageHostLayer,
): PluginDefinition<AiUsageConfig, BusError> {
  return definePlugin<AiUsageConfig, BusError>({
    manifest: {
      id: "z-shell/ai-usage",
      title: "AI Usage",
      version: "0.1.0",
      pluginApi: 1,
      entries: [{ name: "service", kind: "service", title: "AI Usage Poller" }],
      defaults: { refresh_seconds: 300, codex_resets_url: "", timeout_ms: 5000 },
    },
    setup(ctx) {
      return Effect.gen(function* () {
        const aiHost = yield* AiUsageHost;
        const scope = yield* Effect.scope;
        const { refresh_seconds, timeout_ms, codex_resets_url } = ctx.config;
        const interval = Math.min(3600, Math.max(30, refresh_seconds)) * 1000;
        const timeout = Math.min(30_000, Math.max(500, timeout_ms));
        const url = codex_resets_url.trim();
        let offlineMode = true; // Fail closed until the subscription snapshot says otherwise.
        let topicRegistered = false;
        let snapshot: AiUsageSnapshot = {
          quotas: [],
          resetCredits: [],
          codexResets: null,
          updatedAt: null,
          lastError: null,
          stale: true,
          offlineBlocked: url !== "",
          backoffMs: 0,
        };
        let activeRefresh: Deferred.Deferred<AiUsageSnapshot> | undefined;
        let activeRemoteFiber:
          | Fiber.Fiber<unknown, AiUsageRequestError | AiUsageTimeoutError>
          | undefined;
        let interruptedForOffline = false;
        let scheduledFiber: Fiber.Fiber<void> | undefined;

        const cancelScheduledPoll = (): void => {
          const fiber = scheduledFiber;
          scheduledFiber = undefined;
          fiber?.interruptUnsafe();
        };

        const applyPolicy = Effect.fnUntraced(function* (
          data: { readonly offline_mode?: boolean } | undefined,
        ) {
          offlineMode = data?.offline_mode !== false;
          if (offlineMode && activeRemoteFiber) {
            interruptedForOffline = true;
            activeRemoteFiber.interruptUnsafe();
          }
          const offlineBlocked = url !== "" && offlineMode;
          if (snapshot.offlineBlocked === offlineBlocked) return;
          snapshot = { ...snapshot, offlineBlocked };
          if (topicRegistered) {
            yield* ctx.publishTopic("quotas", snapshot).pipe(Effect.ignore);
          }
        });

        const fetchCodexResets = Effect.fnUntraced(function* () {
          interruptedForOffline = false;
          const remote = yield* Effect.forkChild(
            withSourceTimeout("network", timeout, aiHost.fetchJson(url, timeout)),
          );
          activeRemoteFiber = remote;
          const exit = yield* Fiber.await(remote).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeRemoteFiber === remote) activeRemoteFiber = undefined;
              }),
            ),
          );
          if (Exit.isSuccess(exit)) {
            if (offlineMode) return snapshot.codexResets;
            return yield* parseResets(exit.value);
          }
          if (interruptedForOffline && Cause.hasInterruptsOnly(exit.cause)) {
            return snapshot.codexResets;
          }
          return yield* Effect.failCause(exit.cause);
        });

        const pollOnce = Effect.fnUntraced(function* () {
          const outcome = yield* Effect.gen(function* () {
            const commandOutput = yield* withSourceTimeout(
              "command",
              timeout,
              aiHost.execCommand("ai-usagebar", ["usage", "--json"], timeout),
            );
            const usage = yield* parseQuotas(commandOutput);

            let codexResets = snapshot.codexResets;
            if (url !== "" && !offlineMode) {
              codexResets = yield* fetchCodexResets();
            }

            const updatedAt = yield* Clock.currentTimeMillis;
            return {
              ...snapshot,
              ...usage,
              codexResets,
              updatedAt,
              lastError: null,
              stale: false,
              backoffMs: 0,
            } satisfies AiUsageSnapshot;
          }).pipe(Effect.result);

          if (outcome._tag === "Success") {
            snapshot = outcome.success;
          } else {
            snapshot = {
              ...snapshot,
              lastError: formatPollError(outcome.failure),
              stale: true,
              backoffMs: Math.min(BACKOFF_CAP_MS, (snapshot.backoffMs || interval) * 2),
            };
          }
          yield* ctx.publishTopic("quotas", snapshot).pipe(Effect.ignore);
          return snapshot;
        });

        const scheduleNextPoll = Effect.fnUntraced(function* () {
          cancelScheduledPoll();
          const delayMs = snapshot.backoffMs || interval;
          const fiber: Fiber.Fiber<void> = yield* Effect.forkIn(
            Effect.sleep(Duration.millis(delayMs)).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (scheduledFiber === fiber) scheduledFiber = undefined;
                  return refresh().pipe(Effect.asVoid);
                }),
              ),
            ),
            scope,
          );
          scheduledFiber = fiber;
        });

        const refresh = Effect.fnUntraced(function* (): Effect.fn.Return<AiUsageSnapshot> {
          if (activeRefresh) return yield* Deferred.await(activeRefresh);
          cancelScheduledPoll();
          const deferred = Deferred.makeUnsafe<AiUsageSnapshot>();
          activeRefresh = deferred;
          yield* Effect.forkIn(
            Effect.yieldNow.pipe(
              Effect.andThen(pollOnce()),
              Effect.tap((latest) => Deferred.succeed(deferred, latest)),
              Effect.tap(() => scheduleNextPoll()),
              Effect.ensuring(
                Effect.sync(() => {
                  Deferred.doneUnsafe(deferred, Effect.succeed(snapshot));
                  if (activeRefresh === deferred) activeRefresh = undefined;
                }),
              ),
            ),
            scope,
          );
          return yield* Deferred.await(deferred);
        });

        const status = yield* ctx.subscribe<{ readonly offline_mode?: boolean }>("daemon.status", {
          onUpdate: ({ data }) => applyPolicy(data),
          onRemoved: () => applyPolicy(undefined),
          onReset: () => applyPolicy(undefined),
        });
        yield* applyPolicy(status.data);
        const initial = snapshot;
        yield* ctx.registerTopic("quotas", initial);
        topicRegistered = true;
        if (snapshot !== initial) {
          yield* ctx.publishTopic("quotas", snapshot);
        }
        yield* ctx.registerCommand("refresh", "Refresh AI quotas", () =>
          refresh().pipe(Effect.map((data) => ({ data }))),
        );

        yield* Effect.forkIn(refresh().pipe(Effect.asVoid), scope);
      }).pipe(Effect.provide(hostLayer));
    },
  });
}

export default createAiUsagePlugin();
