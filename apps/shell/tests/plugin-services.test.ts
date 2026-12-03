import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { definePlugin, PLUGIN_API_LEVEL, type PluginContext } from "@z-shell/plugin-api";
import { BusRpcError, FixtureTransport, ZShellClient } from "@z-shell/sdk";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ComposedServiceDescriptor } from "../src/plugins/composed.ts";
import {
  createComposedServiceController,
  startComposedPluginServices,
} from "../src/plugins/services.ts";

class TestServiceError extends Data.TaggedError("TestServiceError")<{
  readonly message: string;
}> {}

type ServiceSetup<C extends Record<string, unknown> = Record<string, unknown>> = (
  ctx: PluginContext<C>,
) => Effect.Effect<void, unknown, Scope.Scope>;

function makeServiceDescriptor(
  pluginId: string,
  importKey = `${pluginId}:service`,
  settings: Record<string, unknown> = {},
  approvedBusPermissions: ComposedServiceDescriptor["approvedBusPermissions"] = {},
): ComposedServiceDescriptor {
  return {
    pluginId,
    contentDigest: `sha256:${"a".repeat(64)}`,
    approvedBusPermissions,
    id: "service",
    entryId: `${pluginId}:service`,
    kind: "service",
    entry: "src/service.ts",
    settings: {},
    pluginSettings: settings,
    importKey,
  };
}

function makeServicePlugin<C extends Record<string, unknown> = Record<string, unknown>>(
  id: string,
  setup: ServiceSetup<C>,
  defaults: C = {} as C,
) {
  return {
    default: definePlugin({
      manifest: {
        id,
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: id,
        entries: [{ name: "service", kind: "service", title: id }],
        defaults,
      },
      setup,
    }),
  };
}

function recordLifecycle(events: string[], setupMsg: string, cleanupMsg: string) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      events.push(setupMsg);
    }),
    () =>
      Effect.sync(() => {
        events.push(cleanupMsg);
      }),
  ).pipe(Effect.asVoid);
}

function makePowerServiceController(
  pluginId: string,
  setup: ServiceSetup,
  hostClient: () => ZShellClient | undefined,
  onError?: (service: ComposedServiceDescriptor, error: unknown) => void,
) {
  const service = makeServiceDescriptor(pluginId, "worker", {}, { displayPower: true });
  const publicTransport = new FixtureTransport(() => ({ result: {} }));
  const publicClient = new ZShellClient(publicTransport);
  const controller = createComposedServiceController(
    { services: [service], entryImports: { worker: { default: { setup } } } },
    publicClient,
    onError,
    { hostClient, dismissShellOverlay() {}, registerOverviewHandler: () => () => {} },
  );
  return { service, publicTransport, publicClient, controller };
}

describe("startComposedPluginServices", () => {
  test("starts all composed services, isolates failures, and invokes cleanups synchronously on dispose", async () => {
    const events: string[] = [];
    const errors: Array<{ entryId: string; message: string }> = [];
    const deferredGate = Deferred.makeUnsafe<void>();

    const dispose = startComposedPluginServices(
      {
        entryImports: {
          "z-shell/sync:service": makeServicePlugin(
            "z-shell/sync",
            (ctx) => recordLifecycle(events, `setup:sync:${ctx.config.threshold}`, "cleanup:sync"),
            { threshold: 10 },
          ),
          "z-shell/failing:service": makeServicePlugin("z-shell/failing", () =>
            Effect.fail(new TestServiceError({ message: "boom" })),
          ),
          "z-shell/deferred:service": makeServicePlugin("z-shell/deferred", () =>
            Effect.gen(function* () {
              events.push("setup:deferred");
              yield* Deferred.await(deferredGate);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  events.push("cleanup:deferred");
                }),
              );
            }),
          ),
        },
        services: [
          makeServiceDescriptor("z-shell/sync", "z-shell/sync:service", { threshold: 42 }),
          makeServiceDescriptor("z-shell/failing"),
          makeServiceDescriptor("z-shell/deferred"),
        ],
      },
      {} as ZShellClient,
      (service, error) => {
        errors.push({
          entryId: service.entryId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );

    expect(events).toEqual(["setup:sync:42", "setup:deferred"]);
    expect(errors).toEqual([{ entryId: "z-shell/failing:service", message: "boom" }]);

    // Synchronous teardown runs already-registered cleanups immediately.
    dispose();
    expect(events).toEqual(["setup:sync:42", "setup:deferred", "cleanup:sync"]);

    // Cleanups from in-flight setup effects that finish after disposal are retired immediately.
    Deferred.doneUnsafe(deferredGate, Effect.void);
    await Promise.resolve();
    expect(events).toEqual(["setup:sync:42", "setup:deferred", "cleanup:sync", "cleanup:deferred"]);
  });

  test("restartPlugin tears down and restarts only the targeted plugin with updated settings overrides", () => {
    const events: string[] = [];
    const controller = createComposedServiceController(
      {
        entryImports: {
          "z-shell/alpha:service": makeServicePlugin(
            "z-shell/alpha",
            (ctx) =>
              recordLifecycle(
                events,
                `setup:alpha:${ctx.config.poll}`,
                `cleanup:alpha:${ctx.config.poll}`,
              ),
            { poll: 1000 },
          ),
          "z-shell/beta:service": makeServicePlugin(
            "z-shell/beta",
            (ctx) => recordLifecycle(events, `setup:beta:${ctx.config.enabled}`, "cleanup:beta"),
            { enabled: true },
          ),
        },
        services: [
          makeServiceDescriptor("z-shell/alpha", "z-shell/alpha:service", { poll: 2000 }),
          makeServiceDescriptor("z-shell/beta", "z-shell/beta:service", { enabled: true }),
        ],
      },
      {} as ZShellClient,
    );

    expect(events).toEqual(["setup:alpha:2000", "setup:beta:true"]);

    controller.restartPlugin("z-shell/alpha", { poll: 5000 });
    expect(events).toEqual([
      "setup:alpha:2000",
      "setup:beta:true",
      "cleanup:alpha:2000",
      "setup:alpha:5000",
    ]);

    controller.dispose();
    expect(events).toEqual([
      "setup:alpha:2000",
      "setup:beta:true",
      "cleanup:alpha:2000",
      "setup:alpha:5000",
      "cleanup:alpha:5000",
      "cleanup:beta",
    ]);
  });

  test("forwards async setup and async cleanup failures to onError without breaking sibling services", async () => {
    const events: string[] = [];
    const errors: Array<{ entryId: string; message: string }> = [];

    const controller = createComposedServiceController(
      {
        entryImports: {
          "z-shell/async-setup-fail:service": makeServicePlugin("z-shell/async-setup-fail", () =>
            Effect.yieldNow.pipe(
              Effect.andThen(Effect.fail(new TestServiceError({ message: "async setup failed" }))),
            ),
          ),
          "z-shell/async-cleanup-fail:service": makeServicePlugin(
            "z-shell/async-cleanup-fail",
            (ctx) =>
              Effect.gen(function* () {
                events.push(`setup:${ctx.config.rev}`);
                yield* Effect.addFinalizer(() =>
                  Effect.yieldNow.pipe(
                    Effect.andThen(Effect.die(new Error(`async cleanup failed ${ctx.config.rev}`))),
                  ),
                );
              }),
            { rev: 1 },
          ),
          "z-shell/healthy:service": makeServicePlugin("z-shell/healthy", () =>
            recordLifecycle(events, "setup:healthy", "cleanup:healthy"),
          ),
        },
        services: [
          makeServiceDescriptor("z-shell/async-setup-fail"),
          makeServiceDescriptor(
            "z-shell/async-cleanup-fail",
            "z-shell/async-cleanup-fail:service",
            {
              rev: 1,
            },
          ),
          makeServiceDescriptor("z-shell/healthy"),
        ],
      },
      {} as ZShellClient,
      (service, error) => {
        errors.push({
          entryId: service.entryId,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );

    await Promise.resolve();
    expect(errors).toEqual([
      { entryId: "z-shell/async-setup-fail:service", message: "async setup failed" },
    ]);

    controller.restartPlugin("z-shell/async-cleanup-fail", { rev: 2 });
    await Promise.resolve();
    expect(errors).toEqual([
      { entryId: "z-shell/async-setup-fail:service", message: "async setup failed" },
      { entryId: "z-shell/async-cleanup-fail:service", message: "async cleanup failed 1" },
    ]);

    controller.dispose();
    await Promise.resolve();
    expect(events).toEqual(["setup:1", "setup:healthy", "setup:2", "cleanup:healthy"]);
    expect(errors).toEqual([
      { entryId: "z-shell/async-setup-fail:service", message: "async setup failed" },
      { entryId: "z-shell/async-cleanup-fail:service", message: "async cleanup failed 1" },
      { entryId: "z-shell/async-cleanup-fail:service", message: "async cleanup failed 2" },
    ]);
  });

  test("does not overlap leases while setup or cleanup is pending; only the latest restart runs", async () => {
    const service = makeServiceDescriptor("test/plugin", "worker");
    const events: string[] = [];
    const firstSetup = Deferred.makeUnsafe<void>();
    let releaseCleanup!: () => void;
    const addCleanupFinalizer = Effect.addFinalizer(() =>
      Effect.gen(function* () {
        events.push("unregister:start");
        const gate = Deferred.makeUnsafe<void>();
        releaseCleanup = () => {
          events.push("unregister:done");
          Deferred.doneUnsafe(gate, Effect.void);
        };
        yield* Deferred.await(gate);
      }),
    );
    const client = new ZShellClient(new FixtureTransport(() => ({ result: {} })));
    const controller = createComposedServiceController(
      {
        services: [service],
        entryImports: {
          worker: {
            default: {
              setup(ctx: PluginContext) {
                return Effect.gen(function* () {
                  events.push(`register:${ctx.config.generation ?? 0}`);
                  if (ctx.config.generation === undefined) yield* Deferred.await(firstSetup);
                  yield* addCleanupFinalizer;
                });
              },
            },
          },
        },
      },
      client,
    );

    controller.restartPlugin(service.pluginId, { generation: 1 });
    expect(events).toEqual(["register:0"]);
    Deferred.doneUnsafe(firstSetup, Effect.void);
    await Promise.resolve();
    expect(events).toEqual(["register:0", "unregister:start"]);
    controller.restartPlugin(service.pluginId, { generation: 2 });
    releaseCleanup();
    await Promise.resolve();
    expect(events.slice(-2)).toEqual(["unregister:done", "register:2"]);

    controller.restartPlugin(service.pluginId, { generation: 3 });
    controller.dispose();
    releaseCleanup();
    await Promise.resolve();
    expect(events).toEqual([
      "register:0",
      "unregister:start",
      "unregister:done",
      "register:2",
      "unregister:start",
      "unregister:done",
    ]);
    client.close();
  });

  test("scopes host KDL and settings calls to the verified service identity and preserves Bus errors", async () => {
    const service = makeServiceDescriptor(
      "test/plugin",
      "worker",
      {},
      { kdlRead: ["niri"], kdlManage: ["niri"] },
    );
    const publicTransport = new FixtureTransport(() => ({ result: {} }));
    const hostTransport = new FixtureTransport(({ params }) => {
      const { name } = params as { name: string };
      switch (name) {
        case "kdl.read":
          return {
            result: {
              data: {
                root: "config.kdl",
                exists: false,
                revision: 4,
                valid: true,
                error: null,
                documents: [],
                user_nodes: [],
                includes: [],
              },
            },
          };
        case "kdl.dropin.stage":
          return { result: { data: { stage_id: "stage-1", changed: true } } };
        case "kdl.dropin.commit":
          return { result: { data: { commit_id: "commit-1", fragment: "rules", changed: true } } };
        case "kdl.dropin.rollback":
          return {
            error: {
              code: "invalid_params",
              message: "managed KDL file changed on disk",
              data: { reason: "disk_conflict" },
            },
          };
        default:
          return { result: {} };
      }
    });
    const hostClient = new ZShellClient(hostTransport);
    const client = new ZShellClient(publicTransport);
    let ctx!: PluginContext;
    let toggleOverview: (() => void | Promise<void>) | undefined;
    const uiEvents: string[] = [];
    const controller = createComposedServiceController(
      {
        services: [service],
        entryImports: {
          worker: {
            default: {
              setup(context: PluginContext) {
                ctx = context;
                return Effect.void;
              },
            },
          },
        },
      },
      client,
      undefined,
      {
        hostClient: () => hostClient,
        dismissShellOverlay: () => {
          uiEvents.push("dismissed");
        },
        registerOverviewHandler(handler) {
          toggleOverview = handler;
          return () => {
            toggleOverview = undefined;
          };
        },
      },
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const kdl = ctx.kdl!;
          const { revision } = yield* kdl.read("niri");
          const { stage_id } = yield* kdl.stage({
            target: "niri",
            fragment: "rules",
            content: null,
            expectedRevision: revision,
          });
          const { commit_id } = yield* kdl.commit({ target: "niri", stageId: stage_id });
          const rollbackOutcome = yield* kdl
            .rollback({ target: "niri", commitId: commit_id })
            .pipe(Effect.result);
          expect(rollbackOutcome._tag).toBe("Failure");
          if (rollbackOutcome._tag === "Failure") {
            expect(rollbackOutcome.failure).toBeInstanceOf(BusRpcError);
            expect(rollbackOutcome.failure).toMatchObject({
              code: "invalid_params",
              data: { reason: "disk_conflict" },
            });
          }
          expect(yield* ctx.patchPluginSettings!({ sync: false })).toBe(true);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* ctx.registerOverviewHandler!(() => ctx.dismissShellOverlay!());
              yield* Effect.promise(async () => {
                await toggleOverview?.();
              });
            }),
          );
          expect(toggleOverview).toBeUndefined();
          expect(uiEvents).toEqual(["dismissed"]);
        }),
      );

      const scope = {
        target: "niri",
        plugin_id: service.pluginId,
        content_digest: service.contentDigest,
      };
      expect(publicTransport.sentFrames).toEqual([]);
      expect(hostTransport.sentFrames.map((frame) => frame.params)).toEqual([
        { name: "kdl.read", args: [], payload: scope },
        {
          name: "kdl.dropin.stage",
          args: [],
          payload: { ...scope, fragment: "rules", content: null, expected_revision: 4 },
        },
        { name: "kdl.dropin.commit", args: [], payload: { ...scope, stage_id: "stage-1" } },
        { name: "kdl.dropin.rollback", args: [], payload: { ...scope, commit_id: "commit-1" } },
        {
          name: "settings.patch-plugin",
          args: [],
          payload: { plugin_id: service.pluginId, settings: { sync: false } },
        },
      ]);
    } finally {
      controller.dispose();
      client.close();
      hostClient.close();
    }
  });

  test("display power uses the verified Host lease and follows Host connection and service replacements", async () => {
    const seen: string[] = [];
    const errors: unknown[] = [];
    function host(base: number) {
      let leaseId = base;
      const emit = (request_id: number, lease_id: number, mode: "on" | "off") =>
        transport.emitRaw({
          jsonrpc: "2.0",
          method: "host.display-power.dispatch",
          params: { request_id, lease_id, mode },
        });
      const transport = new FixtureTransport(({ params }) => {
        if ((params as { name: string }).name === "host.display-power.register") {
          ++leaseId;
          // A public power command can reach the new lease before the register reply.
          emit(1, leaseId, "off");
          return { result: { data: { lease_id: leaseId } } };
        }
        return { result: {} };
      });
      return {
        client: new ZShellClient(transport),
        emit,
        frames: () => transport.sentFrames.map((frame) => frame.params),
      };
    }
    const first = host(10);
    const second = host(20);
    let hostClient: ZShellClient | undefined = first.client;
    const { service, publicTransport, publicClient, controller } = makePowerServiceController(
      "test/plugin",
      (ctx) =>
        ctx.registerDisplayPowerProvider!((mode) => {
          seen.push(`${ctx.config.generation ?? 0}:${mode}`);
          return mode === "on"
            ? Effect.fail(new TestServiceError({ message: "backend rejected wake" }))
            : Effect.void;
        }),
      () => hostClient,
      (_, error) => errors.push(error),
    );
    const scope = { plugin_id: service.pluginId, content_digest: service.contentDigest };
    const rpc = (name: string, payload: unknown) => ({
      name: `host.display-power.${name}`,
      args: [],
      payload,
    });
    try {
      await setImmediate();
      expect(first.frames()).toEqual([
        rpc("register", scope),
        rpc("reply", { request_id: 1, lease_id: 11, ok: true }),
      ]);
      first.emit(2, 99, "on");
      first.emit(3, 11, "on");
      await setImmediate();
      expect(first.frames().at(-1)).toEqual(
        rpc("reply", { request_id: 3, lease_id: 11, ok: false, error: "backend rejected wake" }),
      );

      hostClient = second.client;
      controller.refreshHostClient();
      first.emit(4, 11, "off");
      await setImmediate();
      expect(first.frames().slice(-2)).toEqual([
        rpc("unregister", { lease_id: 11 }),
        rpc("reply", {
          request_id: 4,
          lease_id: 11,
          ok: false,
          error: "display power provider is retiring",
        }),
      ]);
      expect(second.frames()).toEqual([
        rpc("register", scope),
        rpc("reply", { request_id: 1, lease_id: 21, ok: true }),
      ]);

      controller.restartPlugin(service.pluginId, { generation: 1 });
      await setImmediate();
      expect(second.frames().slice(2)).toEqual([
        rpc("unregister", { lease_id: 21 }),
        rpc("register", scope),
        rpc("reply", { request_id: 1, lease_id: 22, ok: true }),
      ]);
      expect(seen).toEqual(["0:off", "0:on", "0:off", "1:off"]);
      expect(publicTransport.sentFrames).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      controller.dispose();
      await setImmediate();
      first.client.close();
      second.client.close();
      publicClient.close();
    }
  });

  test("a failed setup retires its provider and does not rebind it to a new Host", async () => {
    const retired = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const oldHost = new ZShellClient(
      new FixtureTransport(({ params }) => {
        if ((params as { name: string }).name === "host.display-power.unregister")
          retired.resolve();
        return { result: { data: { lease_id: 1 } } };
      }),
    );
    const replacementTransport = new FixtureTransport(() => ({
      result: { data: { lease_id: 2 } },
    }));
    const replacement = new ZShellClient(replacementTransport);
    let hostClient = oldHost;
    const { publicClient, controller } = makePowerServiceController(
      "test/power",
      (ctx) =>
        Effect.gen(function* () {
          yield* ctx.registerDisplayPowerProvider!(() => Effect.void);
          return yield* new TestServiceError({ message: "setup failed after registering" });
        }),
      () => hostClient,
      (_, error) => errors.push(error),
    );
    try {
      await retired.promise;
      expect(errors).toEqual([new TestServiceError({ message: "setup failed after registering" })]);
      hostClient = replacement;
      controller.refreshHostClient();
      await setImmediate();
      expect(replacementTransport.sentFrames).toEqual([]);
    } finally {
      controller.dispose();
      oldHost.close();
      replacement.close();
      publicClient.close();
    }
  });

  test("Host handoff retries retirement and waits for the shared authority before taking over", async () => {
    const installed = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const handled = Promise.withResolvers<void>();
    const seen: string[] = [];
    let owner: "old" | "delayed" | "new" | undefined;
    let retireAttempts = 0;
    const oldHost = new ZShellClient(
      new FixtureTransport(({ params }) => {
        const { name } = params as { name: string };
        if (name === "host.display-power.register") {
          owner = "old";
          return { result: { data: { lease_id: 1 } } };
        }
        if (name === "host.display-power.unregister") {
          if (++retireAttempts === 1) {
            seen.push("old:busy");
            return { error: { code: "resource_exhausted", message: "try again" } };
          }
          seen.push("old:retired");
          owner = "delayed";
        }
        return { result: {} };
      }),
    );
    const replacementTransport = new FixtureTransport(({ params }) => {
      const { name } = params as { name: string };
      if (name === "host.display-power.register") {
        if (owner) {
          seen.push(`new:blocked-by-${owner}`);
          if (owner === "delayed") owner = undefined;
          return { error: { code: "already_exists", message: "lease held" } };
        }
        seen.push("new:registered");
        owner = "new";
        replacementTransport.emitRaw({
          jsonrpc: "2.0",
          method: "host.display-power.dispatch",
          params: { request_id: 3, lease_id: 2, mode: "on" },
        });
        return { result: { data: { lease_id: 2 } } };
      }
      if (name === "host.display-power.unregister") {
        owner = undefined;
        released.resolve();
      }
      return { result: {} };
    });
    const replacement = new ZShellClient(replacementTransport);
    let hostClient = oldHost;
    const { publicClient, controller } = makePowerServiceController(
      "test/power",
      (ctx) =>
        Effect.gen(function* () {
          yield* ctx.registerDisplayPowerProvider!((mode) =>
            Effect.sync(() => {
              if (mode === "on") handled.resolve();
            }),
          );
          installed.resolve();
        }),
      () => hostClient,
    );
    try {
      await installed.promise;
      hostClient = replacement;
      controller.refreshHostClient();
      await handled.promise;
      expect(seen).toEqual(["old:busy", "old:retired", "new:blocked-by-delayed", "new:registered"]);
      controller.dispose();
      await released.promise;
      expect(owner).toBeUndefined();
    } finally {
      controller.dispose();
      oldHost.close();
      replacement.close();
      publicClient.close();
    }
  });
});
