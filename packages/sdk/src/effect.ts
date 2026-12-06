/** Shared embedded-runtime-safe Effect runtime, Clock, Scope, and Bus resource layer for z-shell services. */

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ZShellClient, type ClientOptions } from "./client.ts";
import {
  BusRpcError,
  type CommandInvokeResult,
  type InhibitorScope,
  type LauncherProviderHandlers,
  type LauncherProviderReplyItem,
  type TopicRemovedNotification,
  type TopicResetNotification,
  type TopicSnapshot,
  type TopicUpdate,
} from "./protocol.ts";
import type { BusTransport } from "./transport.ts";

export type Cancel = () => void;

export class BusTransportError extends Data.TaggedError("BusTransportError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class BusTimeoutError extends Data.TaggedError("BusTimeoutError")<{
  readonly message: string;
}> {}

export type BusError = BusRpcError | BusTransportError;

export type EffectTopicListener<T = unknown, R = never> = (
  update: TopicUpdate<T>,
) => Effect.Effect<void, never, R>;

export interface EffectSubscribeOptions<T = unknown, R = never> {
  readonly onUpdate: EffectTopicListener<T, R>;
  readonly onRemoved?: (event: TopicRemovedNotification) => Effect.Effect<void, never, R>;
  readonly onReset?: (event: TopicResetNotification) => Effect.Effect<void, never, R>;
}

export type EffectCommandHandler<E = never, R = never> = (input: {
  readonly name: string;
  readonly args: readonly string[];
  readonly payload?: unknown;
}) => Effect.Effect<CommandInvokeResult, E, R>;

export interface EffectLauncherProviderHandlers<E = never, R = never> {
  onQuery(
    input: Parameters<LauncherProviderHandlers["onQuery"]>[0],
  ): Effect.Effect<readonly LauncherProviderReplyItem[], E, R>;
  onActivate(
    input: Parameters<LauncherProviderHandlers["onActivate"]>[0],
  ): Effect.Effect<boolean, E, R>;
}

export type EffectDisplayPowerHandler<E = never, R = never> = (
  mode: "on" | "off",
) => Effect.Effect<void, E, R>;

export interface ServiceRuntime {
  readonly context: Context.Context<never>;
  provide<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  runPromise<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  runPromiseExit<A, E>(effect: Effect.Effect<A, E>): Promise<Exit.Exit<A, E>>;
  fork<A, E>(effect: Effect.Effect<A, E>): Fiber.Fiber<A, E>;
}

export interface SerialQueue {
  run<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  readonly drain: Effect.Effect<void>;
}

export type ScopedForker<R = never> = <A, E>(
  effect: Effect.Effect<A, E, R>,
  options?: {
    readonly startImmediately?: boolean;
    readonly uninterruptible?: boolean | "inherit";
  },
) => Fiber.Fiber<A, E>;

/** Sync microtask scheduler avoiding host setTimeout(0) hops in zgui-host and deterministic tests. */
export const syncScheduler = new Scheduler.MixedScheduler("sync");

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toBusError(cause: unknown): BusError {
  if (cause instanceof BusRpcError || cause instanceof BusTransportError) {
    return cause;
  }
  return new BusTransportError({ message: errorText(cause), cause });
}

export function makeClockFromTimeout(
  scheduleTimeout: (callback: () => void, delayMs: number) => Cancel,
  now: () => number = Date.now,
): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => now(),
    currentTimeMillis: Effect.sync(() => now()),
    currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const cancel = scheduleTimeout(() => resume(Effect.void), Duration.toMillis(duration));
        return Effect.sync(cancel);
      }),
  };
}

export function createServiceRuntime(clock?: Clock.Clock): ServiceRuntime {
  const context = clock
    ? Context.make(Clock.Clock, clock).pipe(Context.add(Scheduler.Scheduler, syncScheduler))
    : Context.make(Scheduler.Scheduler, syncScheduler);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    clock
      ? effect.pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(Scheduler.Scheduler, syncScheduler),
        )
      : Effect.provideService(effect, Scheduler.Scheduler, syncScheduler);
  return {
    context,
    provide,
    runPromise: Effect.runPromiseWith(context),
    runPromiseExit: Effect.runPromiseExitWith(context),
    fork: Effect.runForkWith(context),
  };
}

/** Single-permit FIFO serializer for non-UI side effects (KDL writes, bridge I/O, lease updates). */
export function makeSerialQueue(): SerialQueue {
  const semaphore = Semaphore.makeUnsafe(1);
  return {
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) => semaphore.withPermits(1)(effect),
    drain: semaphore.withPermits(1)(Effect.void),
  };
}

/**
 * Captures the current `Scope` and `Context` (including `Clock`, `TestClock`, `Scheduler`, and
 * services) so synchronous external callbacks can fork fibers owned by the enclosing `Scope`.
 */
export function makeScopedForker<R = never>(): Effect.Effect<
  ScopedForker<R>,
  never,
  R | Scope.Scope
> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const runFork = Effect.runForkWith(context);
    return <A, E>(
      effect: Effect.Effect<A, E, R>,
      options?: {
        readonly startImmediately?: boolean;
        readonly uninterruptible?: boolean | "inherit";
      },
    ) => {
      let spawned!: Fiber.Fiber<A, E>;
      runFork(
        Effect.forkIn(effect, scope, options).pipe(
          Effect.tap((fiber) =>
            Effect.sync(() => {
              spawned = fiber;
            }),
          ),
        ),
      );
      return spawned;
    };
  });
}

/** Runs an Effect inside a captured `Context` for Promise-based host/client callback edges. */
export function runEffectInContext<A, E, R>(
  context: Context.Context<R>,
  effect: Effect.Effect<A, E, R>,
): Promise<A> {
  return Effect.runPromiseExitWith(context)(effect).then((exit) => {
    if (Exit.isFailure(exit)) {
      throw Cause.squash(exit.cause);
    }
    return exit.value;
  });
}

export function busEffect<A>(evaluate: () => Promise<A>): Effect.Effect<A, BusError> {
  return Effect.tryPromise({
    try: evaluate,
    catch: toBusError,
  });
}

export interface ScopedBusConnection {
  readonly client: ZShellClient;
  readonly transport: BusTransport;
  readonly closed: Deferred.Deferred<void>;
}

/**
 * Opens a `BusTransport`, watches peer close via a `Deferred`, completes `bus.hello`, and guarantees
 * transport/client teardown when the enclosing `Scope` closes.
 */
export function connectClientScoped(
  openTransport: () => BusTransport,
  clientName: string,
  options?: ClientOptions,
): Effect.Effect<ScopedBusConnection, BusError, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const closed = Deferred.makeUnsafe<void>();
      const transport = yield* Effect.try({
        try: openTransport,
        catch: toBusError,
      });
      const stopWatchingClose = transport.onClose(() => {
        Deferred.doneUnsafe(closed, Effect.void);
      });
      const client = yield* busEffect(() =>
        ZShellClient.connect(transport, clientName, options),
      ).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            stopWatchingClose();
            transport.close();
          }),
        ),
      );
      return { client, transport, closed, stopWatchingClose };
    }),
    ({ client, stopWatchingClose }) =>
      Effect.sync(() => {
        stopWatchingClose();
        client.close();
      }),
  ).pipe(Effect.map(({ client, transport, closed }) => ({ client, transport, closed })));
}

export function invokeCommandEffect(
  client: ZShellClient,
  name: string,
  args: readonly string[] = [],
  payload?: unknown,
): Effect.Effect<CommandInvokeResult, BusError> {
  return busEffect(() => client.invokeCommand(name, args, payload));
}

export function subscribeScoped<T = unknown, R = never>(
  client: ZShellClient,
  topic: string,
  listenerOrOptions: EffectTopicListener<T, R> | EffectSubscribeOptions<T, R>,
): Effect.Effect<TopicSnapshot<T>, BusError, R | Scope.Scope> {
  return Effect.gen(function* () {
    const fork = yield* makeScopedForker<R>();
    const opts: EffectSubscribeOptions<T, R> =
      typeof listenerOrOptions === "function" ? { onUpdate: listenerOrOptions } : listenerOrOptions;
    const { snapshot } = yield* Effect.acquireRelease(
      busEffect(() =>
        client.subscribe<T>(topic, {
          onUpdate: (update) => {
            fork(opts.onUpdate(update), { startImmediately: true });
          },
          ...(opts.onRemoved
            ? {
                onRemoved: (event) => {
                  fork(opts.onRemoved!(event), { startImmediately: true });
                },
              }
            : {}),
          ...(opts.onReset
            ? {
                onReset: (event) => {
                  fork(opts.onReset!(event), { startImmediately: true });
                },
              }
            : {}),
        }),
      ),
      ({ unsubscribe }) => busEffect(() => unsubscribe()).pipe(Effect.ignore),
    );
    return snapshot;
  });
}

export function registerTopicScoped(
  client: ZShellClient,
  topic: string,
  initial: unknown,
  pluginId?: string,
): Effect.Effect<
  { readonly topic_instance_id: number; readonly revision: number },
  BusError,
  Scope.Scope
> {
  return Effect.acquireRelease(
    busEffect(() => client.registerTopic(topic, initial, pluginId)),
    () => busEffect(() => client.unregisterTopic(topic)).pipe(Effect.ignore),
  );
}

export function publishTopicEffect(
  client: ZShellClient,
  topic: string,
  data: unknown,
): Effect.Effect<{ readonly revision: number }, BusError> {
  return busEffect(() => client.publishTopic(topic, data));
}

export function registerCommandScoped<E = never, R = never>(
  client: ZShellClient,
  name: string,
  description: string,
  handler: EffectCommandHandler<E, R>,
  pluginId?: string,
): Effect.Effect<void, BusError, R | Scope.Scope> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    yield* Effect.acquireRelease(
      busEffect(() =>
        client.registerCommand(
          name,
          description,
          (input) => runEffectInContext(context, handler(input)),
          pluginId,
        ),
      ),
      (unregister) => busEffect(() => unregister()).pipe(Effect.ignore),
    );
  });
}

export function registerLauncherProviderScoped<E = never, R = never>(
  client: ZShellClient,
  entry: string,
  prefix: string,
  handlers: EffectLauncherProviderHandlers<E, R>,
): Effect.Effect<void, BusError, R | Scope.Scope> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    yield* Effect.acquireRelease(
      busEffect(() =>
        client.registerLauncherProvider(entry, prefix, {
          onQuery: (input) => runEffectInContext(context, handlers.onQuery(input)),
          onActivate: (input) => runEffectInContext(context, handlers.onActivate(input)),
        }),
      ),
      (unregister) => busEffect(() => unregister()).pipe(Effect.ignore),
    );
  });
}

export interface DisplayPowerLease {
  readonly release: Effect.Effect<void, BusError>;
}

export function registerDisplayPowerProviderEffect<E = never, R = never>(
  client: ZShellClient,
  pluginId: string,
  contentDigest: string,
  handler: EffectDisplayPowerHandler<E, R>,
): Effect.Effect<DisplayPowerLease, BusError, R> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const release = yield* busEffect(() =>
      client.registerDisplayPowerProvider(pluginId, contentDigest, (mode) =>
        runEffectInContext(context, handler(mode)),
      ),
    );
    return { release: busEffect(() => release()) };
  });
}

export function acquireInhibitorEffect(
  client: ZShellClient,
  scope: InhibitorScope,
  reason: string,
  pluginId?: string,
): Effect.Effect<{ readonly cookie: number }, BusError> {
  return busEffect(() => client.acquireInhibitor(scope, reason, pluginId));
}

export function releaseInhibitorEffect(
  client: ZShellClient,
  cookie: number,
): Effect.Effect<void, BusError> {
  return busEffect(() => client.releaseInhibitor(cookie));
}
