import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createPluginContext } from "@z-shell/plugin-api";
import { syncScheduler } from "@z-shell/sdk/effect";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { createMockBusFixture } from "../../../packages/sdk/tests/mock-bus.ts";
import {
  AiUsageHost,
  AiUsageRequestError,
  createAiUsagePlugin,
  type AiUsageConfig,
  type AiUsageHostService,
  type AiUsageSnapshot,
} from "../src/service.ts";

const command = "plugin.z-shell.ai-usage.refresh";
const topic = "plugin.z-shell.ai-usage.quotas";
const feedUrl = "https://codex-resets.example/api/v1/status";
const resetTime = "2030-01-06T00:00:00Z";
const feed = {
  meta: { api_version: "v1", generated_at: "2030-01-01T00:00:00Z" },
  data: {
    scheduled_reset: { reset_type: "regular", scheduled_for: resetTime },
    active_watch: { reset_chance_percent: 42 },
  },
};

const usage = (percent = 24) =>
  JSON.stringify({
    schema_version: 1,
    entries: [
      {
        id: "openai@work",
        display_name: "Work",
        status: "ready",
        reset_credits: { available: 1, credits: [{ title: "Full reset", expires_at: resetTime }] },
        metrics: [
          { label: "Session", percent, detail: "Resets in 2h" },
          { label: "Weekly", percent: 143, reset_at: resetTime },
          { label: "Credits", value: "Unknown" },
        ],
      },
    ],
  });

const settle = Effect.promise(() => setImmediate()).pipe(Effect.andThen(Effect.yieldNow));
const runScoped = <A, E>(effect: Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>) =>
  Effect.runPromise(Effect.provide(Effect.scoped(effect), TestClock.layer()), {
    scheduler: syncScheduler,
  });

function mount(
  options: {
    offline?: boolean;
    initialTime?: number;
    config?: Partial<AiUsageConfig>;
    host?: Partial<AiUsageHostService>;
  } = {},
) {
  return Effect.gen(function* () {
    if (options.initialTime !== undefined) yield* TestClock.setTime(options.initialTime);
    const calls: { cmd: string; args: readonly string[]; timeout: number }[] = [];
    const fetches: { url: string; timeout: number }[] = [];
    const bus = createMockBusFixture({
      initialTopics: { "daemon.status": { offline_mode: options.offline ?? false } },
    });
    const client = yield* Effect.promise(() => bus.connect("ai-usage-test"));
    const hostLayer = Layer.succeed(AiUsageHost, {
      execCommand(cmd, args, timeout) {
        calls.push({ cmd, args, timeout });
        return options.host?.execCommand?.(cmd, args, timeout) ?? Effect.succeed(usage());
      },
      fetchJson(url, timeout) {
        fetches.push({ url, timeout });
        return options.host?.fetchJson?.(url, timeout) ?? Effect.succeed(feed);
      },
    });
    const plugin = createAiUsagePlugin(hostLayer);
    const pluginScope = Scope.makeUnsafe("sequential");
    yield* Scope.provide(
      plugin.setup(
        createPluginContext(plugin.manifest.id, client, plugin.manifest.defaults, options.config),
      ),
      pluginScope,
    );
    const stop = Scope.close(pluginScope, Exit.void);
    yield* Effect.addFinalizer(() => stop.pipe(Effect.andThen(Effect.sync(() => client.close()))));
    return {
      calls,
      fetches,
      replies: bus.replies,
      get states() {
        return (bus.topics.get(topic)?.history ?? []) as AiUsageSnapshot[];
      },
      get snapshot() {
        return bus.topics.get(topic)?.data as AiUsageSnapshot | undefined;
      },
      offline: (offline_mode: boolean) =>
        void bus.emitTopicUpdate("daemon.status", { offline_mode }),
      refresh: (callId: number) => void bus.dispatchCommand(command, { callId }),
      stop,
    };
  });
}

test("polls the CLI and the public feed, publishing normalized quota windows", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({ initialTime: 1234, config: { codex_resets_url: feedUrl } });
      yield* settle;
      expect(app.calls).toEqual([{ cmd: "ai-usagebar", args: ["usage", "--json"], timeout: 5000 }]);
      expect(app.fetches).toEqual([{ url: feedUrl, timeout: 5000 }]);
      expect(app.snapshot).toEqual({
        quotas: [
          {
            provider: "openai@work",
            label: "Session",
            usedPercent: 24,
            remainingPercent: 76,
            resetsAt: null,
            detail: "Resets in 2h",
            status: "ready",
          },
          {
            provider: "openai@work",
            label: "Weekly",
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: resetTime,
            detail: null,
            status: "ready",
          },
          {
            provider: "openai@work",
            label: "Credits",
            usedPercent: null,
            remainingPercent: null,
            resetsAt: null,
            detail: null,
            status: "ready",
          },
        ],
        resetCredits: [
          {
            provider: "openai@work",
            available: 1,
            credits: [{ title: "Full reset", expiresAt: resetTime }],
          },
        ],
        codexResets: {
          latest: null,
          scheduled: { kind: "regular", announcedAt: null, scheduledFor: resetTime },
          forecastChancePercent: 42,
          generatedAt: "2030-01-01T00:00:00Z",
        },
        updatedAt: 1234,
        stale: false,
        offlineBlocked: false,
        lastError: null,
        backoffMs: 0,
      });
      yield* TestClock.adjust(Duration.millis(299_999));
      expect(app.calls).toHaveLength(1);
      yield* TestClock.adjust(Duration.millis(1));
      yield* settle;
      expect(app.calls).toHaveLength(2);
    }),
  ));

test("honors offline mode from the initial snapshot and live updates", () =>
  runScoped(
    Effect.gen(function* () {
      let cancelled = false;
      const gate = Deferred.makeUnsafe<unknown>();
      const app = yield* mount({
        offline: true,
        config: { codex_resets_url: feedUrl },
        host: {
          fetchJson: () =>
            Deferred.await(gate).pipe(
              Effect.onInterrupt(() => Effect.sync(() => void (cancelled = true))),
            ),
        },
      });
      yield* settle;
      expect(app.fetches).toEqual([]);
      expect(app.snapshot).toMatchObject({
        offlineBlocked: true,
        stale: false,
        codexResets: null,
        quotas: expect.arrayContaining([expect.objectContaining({ remainingPercent: 76 })]),
      });

      app.offline(false);
      app.refresh(1);
      yield* settle;
      expect(app.fetches).toHaveLength(1);
      app.offline(true);
      Deferred.doneUnsafe(gate, Effect.succeed(feed));
      yield* settle;
      expect(cancelled).toBe(true);
      expect(app.replies.get(1)?.result?.data).toMatchObject({
        offlineBlocked: true,
        stale: false,
        codexResets: null,
      });
      expect(app.snapshot?.quotas[0]?.remainingPercent).toBe(76);
      yield* TestClock.adjust(Duration.millis(300_000));
      yield* settle;
      expect(app.fetches).toHaveLength(1);
    }),
  ));

test("timeouts, command failures, and network failures retain last good data, back off, and coalesce manual recovery", () =>
  runScoped(
    Effect.gen(function* () {
      let attempts = 0;
      let timedOut = false;
      const app = yield* mount({
        initialTime: 100,
        config: { refresh_seconds: 30, timeout_ms: 500, codex_resets_url: feedUrl },
        host: {
          execCommand: () => {
            switch (++attempts) {
              case 1:
                return Effect.succeed(usage(24));
              case 2:
                return Effect.never.pipe(
                  Effect.onInterrupt(() => Effect.sync(() => void (timedOut = true))),
                );
              case 3:
                return Effect.succeed({ status: 1, stdout: "private credential" });
              case 4:
                return Effect.succeed(usage(99));
              default:
                return Effect.succeed(usage(-4));
            }
          },
          fetchJson: () =>
            attempts === 4
              ? Effect.fail(
                  new AiUsageRequestError({ source: "network", cause: new Error(feedUrl) }),
                )
              : Effect.succeed(feed),
        },
      });
      yield* settle;
      const good = app.snapshot!;
      expect(good.quotas[0]?.usedPercent).toBe(24);
      expect(good.codexResets?.scheduled?.scheduledFor).toBe(resetTime);

      // Timeout -> retains snapshot and doubles backoff.
      yield* TestClock.adjust(Duration.millis(30_000));
      yield* settle;
      yield* TestClock.adjust(Duration.millis(500));
      yield* settle;
      expect(timedOut).toBe(true);
      expect(app.snapshot).toMatchObject({
        stale: true,
        updatedAt: 100,
        quotas: good.quotas,
        backoffMs: 60_000,
        lastError: { source: "command", code: "timeout" },
      });

      // Command failure -> retains snapshot, backs off again, redacts stdout.
      yield* TestClock.adjust(Duration.millis(60_000));
      yield* settle;
      expect(app.snapshot).toMatchObject({
        stale: true,
        updatedAt: 100,
        quotas: good.quotas,
        backoffMs: 120_000,
        lastError: { source: "command", code: "failed" },
      });
      expect(app.snapshot?.lastError?.message).not.toContain("private credential");

      // Network failure -> preserves both CLI and feed sources from previous good snapshot.
      yield* TestClock.adjust(Duration.millis(120_000));
      yield* settle;
      expect(app.snapshot).toMatchObject({
        stale: true,
        updatedAt: 100,
        quotas: good.quotas,
        codexResets: good.codexResets,
        lastError: { source: "network", code: "failed" },
      });
      expect(app.snapshot?.lastError?.message).not.toContain(feedUrl);

      // Coalesced manual refresh clears stale/backoff and restores normal 30s cadence.
      app.refresh(1);
      app.refresh(2);
      yield* settle;
      expect(attempts).toBe(5);
      expect(app.replies.get(1)?.result?.data).toEqual(app.snapshot);
      expect(app.replies.get(2)?.result?.data).toEqual(app.snapshot);
      expect(app.snapshot).toMatchObject({ stale: false, lastError: null, backoffMs: 0 });
      expect(app.snapshot?.quotas[0]?.usedPercent).toBe(0);

      yield* TestClock.adjust(Duration.millis(29_999));
      expect(attempts).toBe(5);
      yield* TestClock.adjust(Duration.millis(1));
      yield* settle;
      expect(attempts).toBe(6);
    }),
  ));

test("stops polling and ignores late events on Scope close", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount();
      yield* settle;
      const beforeStop = app.states.length;
      yield* app.stop;
      yield* TestClock.adjust(Duration.millis(300_000));
      app.offline(true);
      app.refresh(1);
      yield* settle;
      expect([app.calls.length, app.states.length]).toEqual([1, beforeStop]);
      expect(app.replies.get(1)?.error).toBeDefined();
    }),
  ));
