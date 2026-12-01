import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { computeContentDigest, parsePluginManifest } from "@z-shell/composer";
import { createPluginContext } from "@z-shell/plugin-api";
import { FixtureTransport, METHODS, PROTOCOL_VERSION, ZShellClient } from "@z-shell/sdk";
import { syncScheduler } from "@z-shell/sdk/effect";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import {
  AiUsageHost,
  AiUsageRequestError,
  createAiUsagePlugin,
  type AiUsageConfig,
  type AiUsageHostService,
  type AiUsageSnapshot,
} from "../src/service.ts";

const pluginDir = `${import.meta.dir}/..`;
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

function usage(percent = 24): string {
  return JSON.stringify({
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
}

function runWithTestClock<A, E>(effect: Effect.Effect<A, E, TestClock.TestClock>): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, TestClock.layer()), { scheduler: syncScheduler });
}

const settle = Effect.promise(() => setImmediate()).pipe(Effect.andThen(Effect.yieldNow));

function mount(
  options: {
    offline?: boolean;
    initialTime?: number;
    config?: Partial<AiUsageConfig>;
    host?: Partial<AiUsageHostService>;
  } = {},
) {
  return Effect.gen(function* () {
    if (options.initialTime !== undefined) {
      yield* TestClock.setTime(options.initialTime);
    }
    let statusRevision = 1;
    const calls: { cmd: string; args: readonly string[]; timeout: number }[] = [];
    const fetches: { url: string; timeout: number }[] = [];
    const states: AiUsageSnapshot[] = [];
    const replies = new Map<number, { result?: { data: AiUsageSnapshot }; error?: string }>();
    const fixture = new FixtureTransport((frame) => {
      switch (frame.method) {
        case METHODS.BUS_HELLO:
          return {
            result: {
              protocol_version: PROTOCOL_VERSION,
              daemon_version: "0.1.0",
              daemon_instance_id: "daemon",
              client_id: 1,
              role: "public",
              media_dir: "/tmp/media",
            },
          };
        case METHODS.TOPIC_SUBSCRIBE:
          return {
            result: {
              daemon_instance_id: "daemon",
              topic_instance_id: 1,
              revision: statusRevision,
              topic: "daemon.status",
              data: { offline_mode: options.offline ?? false },
            },
          };
        case METHODS.TOPIC_REGISTER: {
          const params = frame.params as { topic: string; initial: AiUsageSnapshot };
          if (params.topic === topic) states.push(params.initial);
          return { result: { topic_instance_id: 2, revision: states.length } };
        }
        case METHODS.TOPIC_PUBLISH: {
          const params = frame.params as { topic: string; data: AiUsageSnapshot };
          if (params.topic === topic) states.push(params.data);
          return { result: { revision: states.length } };
        }
        case METHODS.COMMAND_REPLY: {
          const params = frame.params as {
            call_id: number;
            result?: { data: AiUsageSnapshot };
            error?: string;
          };
          replies.set(params.call_id, params);
          break;
        }
      }
      return { result: {} };
    });
    const client = yield* Effect.promise(() => ZShellClient.connect(fixture, "ai-usage-test"));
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
    yield* Effect.addFinalizer(() =>
      stop.pipe(
        Effect.andThen(
          Effect.sync(() => {
            client.close();
          }),
        ),
      ),
    );
    return {
      calls,
      fetches,
      fixture,
      states,
      replies,
      get snapshot() {
        return states.at(-1);
      },
      offline(offline_mode: boolean) {
        fixture.emitTopicUpdate({
          topic: "daemon.status",
          daemon_instance_id: "daemon",
          topic_instance_id: 1,
          revision: ++statusRevision,
          source_baseline: false,
          data: { offline_mode },
        });
      },
      refresh(call_id: number) {
        fixture.emitCommandDispatch({ name: command, call_id, args: [] });
      },
      stop,
    };
  });
}

test("manifest resolves an approved command, service and UI entries, and digest", () => {
  const manifest = parsePluginManifest(pluginDir);
  expect(manifest.id).toBe("z-shell/ai-usage");
  expect(manifest.hostCapabilities).toEqual({ commands: ["ai-usagebar"], controlChannel: true });
  expect(manifest.busPermissions).toEqual({
    topicsRead: ["daemon.status"],
    topicsPublish: [topic],
    commandsRegister: [command],
    inhibitors: false,
  });
  expect(manifest.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "service",
        kind: "service",
        entry: "src/zgui-adapter.ts",
        title: "AI Usage Poller",
      }),
      expect.objectContaining({
        id: "bar-quota",
        kind: "widget",
        entry: "src/widget.tsx",
        title: "AI Usage Bar Quota",
      }),
      expect.objectContaining({
        id: "panel",
        kind: "panel",
        entry: "src/panel.tsx",
        title: "AI Usage Panel",
      }),
    ]),
  );
  expect(computeContentDigest(pluginDir)).toMatch(/^sha256:[0-9a-f]{64}$/);
});

test("polls the CLI and the public feed, publishing normalized quota windows", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ initialTime: 1234, config: { codex_resets_url: feedUrl } });
        yield* settle;
        expect(app.calls).toEqual([
          { cmd: "ai-usagebar", args: ["usage", "--json"], timeout: 5000 },
        ]);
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
    ),
  ));

test("honors offline mode from the initial snapshot and live updates", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        let cancelled = false;
        const gate = Deferred.makeUnsafe<unknown>();
        const app = yield* mount({
          offline: true,
          config: { codex_resets_url: feedUrl },
          host: {
            fetchJson: () =>
              Deferred.await(gate).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    cancelled = true;
                  }),
                ),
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
    ),
  ));

test("timeouts and failures retain the last good data, back off, and coalesce manual recovery", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        let timedOut = false;
        const app = yield* mount({
          initialTime: 100,
          config: { refresh_seconds: 30, timeout_ms: 500 },
          host: {
            execCommand: () => {
              switch (++attempts) {
                case 1:
                  return Effect.succeed(usage());
                case 2:
                  return Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        timedOut = true;
                      }),
                    ),
                  );
                case 3:
                  return Effect.succeed({ status: 1, stdout: "private credential" });
                default:
                  return Effect.succeed(usage(-4));
              }
            },
          },
        });
        yield* settle;
        const good = app.snapshot;
        expect(good?.quotas[0]?.usedPercent).toBe(24);
        expect(good?.updatedAt).toBe(100);

        yield* TestClock.adjust(Duration.millis(30_000));
        yield* settle;
        yield* TestClock.adjust(Duration.millis(500));
        yield* settle;
        expect(timedOut).toBe(true);
        expect(app.snapshot).toMatchObject({
          stale: true,
          updatedAt: 100,
          quotas: good?.quotas,
          backoffMs: 60_000,
          lastError: { source: "command", code: "timeout", message: "ai-usagebar timed out" },
        });

        yield* TestClock.adjust(Duration.millis(60_000));
        yield* settle;
        expect(app.snapshot).toMatchObject({
          stale: true,
          updatedAt: 100,
          quotas: good?.quotas,
          backoffMs: 120_000,
          lastError: { source: "command", code: "failed", message: "ai-usagebar request failed" },
        });

        app.refresh(1);
        app.refresh(2);
        yield* settle;
        expect(attempts).toBe(4);
        expect(app.replies.get(1)?.result?.data).toEqual(app.snapshot);
        expect(app.replies.get(2)?.result?.data).toEqual(app.snapshot);
        expect(app.snapshot?.quotas[0]?.usedPercent).toBe(0);
        expect(app.snapshot).toMatchObject({
          stale: false,
          lastError: null,
          backoffMs: 0,
          updatedAt: 90_600,
        });

        yield* TestClock.adjust(Duration.millis(29_999));
        expect(attempts).toBe(4);
        yield* TestClock.adjust(Duration.millis(1));
        yield* settle;
        expect(attempts).toBe(5);
      }),
    ),
  ));

test("network failure preserves both sources of the previous good snapshot", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        let failed = false;
        const app = yield* mount({
          initialTime: 1234,
          config: { codex_resets_url: feedUrl },
          host: {
            execCommand: () => Effect.succeed(usage(failed ? 99 : 24)),
            fetchJson: () =>
              failed
                ? Effect.fail(
                    new AiUsageRequestError({ source: "network", cause: new Error(feedUrl) }),
                  )
                : Effect.succeed(feed),
          },
        });
        yield* settle;
        const good = app.snapshot;
        expect(good?.codexResets?.scheduled?.scheduledFor).toBe(resetTime);
        failed = true;
        app.refresh(1);
        yield* settle;
        expect(app.snapshot).toEqual({
          ...good,
          stale: true,
          backoffMs: 600_000,
          lastError: { source: "network", code: "failed", message: "Codex Resets request failed" },
        });
      }),
    ),
  ));

test("cleanup leaves no pending poll, Bus subscription, topic, or refresh handler", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount();
        yield* settle;
        yield* app.stop;
        yield* TestClock.adjust(Duration.millis(300_000));
        yield* settle;
        expect(app.fixture.sentFrames).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              method: METHODS.TOPIC_UNSUBSCRIBE,
              params: { topic: "daemon.status" },
            }),
            expect.objectContaining({
              method: METHODS.COMMAND_UNREGISTER,
              params: { name: command },
            }),
            expect.objectContaining({ method: METHODS.TOPIC_UNREGISTER, params: { topic } }),
          ]),
        );
        const count = app.states.length;
        app.offline(true);
        app.refresh(1);
        yield* settle;
        expect(app.replies.get(1)?.error).toContain("no local handler");
        expect(app.calls).toHaveLength(1);
        expect(app.states).toHaveLength(count);
      }),
    ),
  ));
