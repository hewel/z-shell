import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { definePlugin, PLUGIN_API_LEVEL, type PluginContext } from "@z-shell/plugin-api";
import { BusRpcError, FixtureTransport, ZShellClient } from "@z-shell/sdk";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { ComposedServiceDescriptor } from "../src/plugins/composed.ts";
import {
  createComposedServiceController,
  startComposedPluginServices,
} from "../src/plugins/services.ts";

class TestServiceError extends Data.TaggedError("TestServiceError")<{
  readonly message: string;
}> {}

function makeServiceDescriptor(
  pluginId: string,
  importKey: string,
  settings: Record<string, unknown> = {},
): ComposedServiceDescriptor {
  return {
    pluginId,
    contentDigest: `sha256:${"a".repeat(64)}`,
    approvedBusPermissions: {},
    id: "service",
    entryId: `${pluginId}:service`,
    kind: "service",
    entry: "src/service.ts",
    settings: {},
    pluginSettings: settings,
    importKey,
  };
}

describe("startComposedPluginServices", () => {
  test("starts all composed services, isolates failures, and invokes cleanups synchronously on dispose", async () => {
    const events: string[] = [];
    const errors: Array<{ entryId: string; message: string }> = [];
    const deferredGate = Deferred.makeUnsafe<void>();

    const syncPlugin = definePlugin({
      manifest: {
        id: "z-shell/sync",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Sync",
        entries: [{ name: "service", kind: "service", title: "Sync" }],
        defaults: { threshold: 10 },
      },
      setup(ctx) {
        return Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`setup:sync:${ctx.config.threshold}`);
          }),
          () =>
            Effect.sync(() => {
              events.push("cleanup:sync");
            }),
        ).pipe(Effect.asVoid);
      },
    });

    const failingPlugin = definePlugin({
      manifest: {
        id: "z-shell/failing",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Failing",
        entries: [{ name: "service", kind: "service", title: "Failing" }],
        defaults: {},
      },
      setup() {
        return Effect.fail(new TestServiceError({ message: "boom" }));
      },
    });

    const deferredPlugin = definePlugin({
      manifest: {
        id: "z-shell/deferred",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Deferred",
        entries: [{ name: "service", kind: "service", title: "Deferred" }],
        defaults: {},
      },
      setup() {
        return Effect.gen(function* () {
          events.push("setup:deferred");
          yield* Deferred.await(deferredGate);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("cleanup:deferred");
            }),
          );
        });
      },
    });

    const dispose = startComposedPluginServices(
      {
        entryImports: {
          "z-shell/sync:service": { default: syncPlugin },
          "z-shell/failing:service": { default: failingPlugin },
          "z-shell/deferred:service": { default: deferredPlugin },
        },
        services: [
          makeServiceDescriptor("z-shell/sync", "z-shell/sync:service", { threshold: 42 }),
          makeServiceDescriptor("z-shell/failing", "z-shell/failing:service"),
          makeServiceDescriptor("z-shell/deferred", "z-shell/deferred:service"),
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

    const alphaPlugin = definePlugin({
      manifest: {
        id: "z-shell/alpha",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Alpha",
        entries: [{ name: "service", kind: "service", title: "Alpha" }],
        defaults: { poll: 1000 },
      },
      setup(ctx) {
        return Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`setup:alpha:${ctx.config.poll}`);
          }),
          () =>
            Effect.sync(() => {
              events.push(`cleanup:alpha:${ctx.config.poll}`);
            }),
        ).pipe(Effect.asVoid);
      },
    });

    const betaPlugin = definePlugin({
      manifest: {
        id: "z-shell/beta",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Beta",
        entries: [{ name: "service", kind: "service", title: "Beta" }],
        defaults: { enabled: true },
      },
      setup(ctx) {
        return Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`setup:beta:${ctx.config.enabled}`);
          }),
          () =>
            Effect.sync(() => {
              events.push("cleanup:beta");
            }),
        ).pipe(Effect.asVoid);
      },
    });

    const controller = createComposedServiceController(
      {
        entryImports: {
          "z-shell/alpha:service": { default: alphaPlugin },
          "z-shell/beta:service": { default: betaPlugin },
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

    const asyncSetupFail = definePlugin({
      manifest: {
        id: "z-shell/async-setup-fail",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "AsyncSetupFail",
        entries: [{ name: "service", kind: "service", title: "AsyncSetupFail" }],
        defaults: {},
      },
      setup() {
        return Effect.yieldNow.pipe(
          Effect.andThen(Effect.fail(new TestServiceError({ message: "async setup failed" }))),
        );
      },
    });

    const asyncCleanupFail = definePlugin({
      manifest: {
        id: "z-shell/async-cleanup-fail",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "AsyncCleanupFail",
        entries: [{ name: "service", kind: "service", title: "AsyncCleanupFail" }],
        defaults: { rev: 1 },
      },
      setup(ctx) {
        return Effect.gen(function* () {
          events.push(`setup:${ctx.config.rev}`);
          yield* Effect.addFinalizer(() =>
            Effect.yieldNow.pipe(
              Effect.andThen(Effect.die(new Error(`async cleanup failed ${ctx.config.rev}`))),
            ),
          );
        });
      },
    });

    const healthySibling = definePlugin({
      manifest: {
        id: "z-shell/healthy",
        version: "0.1.0",
        pluginApi: PLUGIN_API_LEVEL,
        title: "Healthy",
        entries: [{ name: "service", kind: "service", title: "Healthy" }],
        defaults: {},
      },
      setup() {
        return Effect.acquireRelease(
          Effect.sync(() => {
            events.push("setup:healthy");
          }),
          () =>
            Effect.sync(() => {
              events.push("cleanup:healthy");
            }),
        ).pipe(Effect.asVoid);
      },
    });

    const controller = createComposedServiceController(
      {
        entryImports: {
          "z-shell/async-setup-fail:service": { default: asyncSetupFail },
          "z-shell/async-cleanup-fail:service": { default: asyncCleanupFail },
          "z-shell/healthy:service": { default: healthySibling },
        },
        services: [
          makeServiceDescriptor("z-shell/async-setup-fail", "z-shell/async-setup-fail:service"),
          makeServiceDescriptor(
            "z-shell/async-cleanup-fail",
            "z-shell/async-cleanup-fail:service",
            { rev: 1 },
          ),
          makeServiceDescriptor("z-shell/healthy", "z-shell/healthy:service"),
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
    const service = {
      ...makeServiceDescriptor("test/plugin", "worker"),
      approvedBusPermissions: { kdlRead: ["niri"], kdlManage: ["niri"] },
    };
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
    const service = {
      ...makeServiceDescriptor("test/plugin", "worker"),
      approvedBusPermissions: { displayPower: true },
    };
    const scope = { plugin_id: service.pluginId, content_digest: service.contentDigest };
    const seen: string[] = [];
    const errors: unknown[] = [];
    const publicTransport = new FixtureTransport(() => ({ result: {} }));
    const publicClient = new ZShellClient(publicTransport);
    function host(base: number) {
      let leaseId = base;
      const emit = (request_id: number, lease_id: number, mode: "on" | "off") =>
        transport.emitRaw({
          jsonrpc: "2.0",
          method: "host.display-power.dispatch",
          params: { request_id, lease_id, mode },
        });
      const transport = new FixtureTransport(({ params }) => {
        const { name } = params as { name: string };
        if (name === "host.display-power.register") {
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
    const first = host(10),
      second = host(20);
    let hostClient: ZShellClient | undefined = first.client;
    const controller = createComposedServiceController(
      {
        services: [service],
        entryImports: {
          worker: {
            default: {
              setup(ctx: PluginContext) {
                return ctx.registerDisplayPowerProvider!((mode) => {
                  seen.push(`${ctx.config.generation ?? 0}:${mode}`);
                  return mode === "on"
                    ? Effect.fail(new TestServiceError({ message: "backend rejected wake" }))
                    : Effect.void;
                });
              },
            },
          },
        },
      },
      publicClient,
      (_, error) => errors.push(error),
      {
        hostClient: () => hostClient,
        dismissShellOverlay() {},
        registerOverviewHandler: () => () => {},
      },
    );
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
    const service = {
      ...makeServiceDescriptor("test/power", "worker"),
      approvedBusPermissions: { displayPower: true },
    };
    const retired = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const oldHost = new ZShellClient(
      new FixtureTransport(({ params }) => {
        const { name } = params as { name: string };
        if (name === "host.display-power.unregister") retired.resolve();
        return { result: { data: { lease_id: 1 } } };
      }),
    );
    const replacementTransport = new FixtureTransport(() => ({
      result: { data: { lease_id: 2 } },
    }));
    const replacement = new ZShellClient(replacementTransport);
    const publicClient = new ZShellClient(new FixtureTransport(() => ({ result: {} })));
    let hostClient = oldHost;
    const controller = createComposedServiceController(
      {
        services: [service],
        entryImports: {
          worker: {
            default: {
              setup(ctx: PluginContext) {
                return Effect.gen(function* () {
                  yield* ctx.registerDisplayPowerProvider!(() => Effect.void);
                  return yield* new TestServiceError({ message: "setup failed after registering" });
                });
              },
            },
          },
        },
      },
      publicClient,
      (_, error) => errors.push(error),
      {
        hostClient: () => hostClient,
        dismissShellOverlay() {},
        registerOverviewHandler: () => () => {},
      },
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
    const service = {
      ...makeServiceDescriptor("test/power", "worker"),
      approvedBusPermissions: { displayPower: true },
    };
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
    const publicClient = new ZShellClient(new FixtureTransport(() => ({ result: {} })));
    let hostClient = oldHost;
    const controller = createComposedServiceController(
      {
        services: [service],
        entryImports: {
          worker: {
            default: {
              setup(ctx: PluginContext) {
                return Effect.gen(function* () {
                  yield* ctx.registerDisplayPowerProvider!((mode) =>
                    Effect.sync(() => {
                      if (mode === "on") handled.resolve();
                    }),
                  );
                  installed.resolve();
                });
              },
            },
          },
        },
      },
      publicClient,
      undefined,
      {
        hostClient: () => hostClient,
        dismissShellOverlay() {},
        registerOverviewHandler: () => () => {},
      },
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
