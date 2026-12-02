import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
  createPluginContext,
  type KdlNodeAst,
  type KdlReadData,
  type PluginKdlClient,
} from "@z-shell/plugin-api";
import {
  BusRpcError,
  FixtureTransport,
  METHODS,
  PROTOCOL_VERSION,
  ZShellClient,
} from "@z-shell/sdk";
import { errorText, syncScheduler } from "@z-shell/sdk/effect";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { createNiriPlugin, type NiriConfig, type NiriSnapshot } from "../src/service.ts";
import { NiriTransport, layerFromNiriHost, type NiriHost } from "../src/socket.ts";

const provider = "z-shell/niri:launcher";
const prefix = "plugin.z-shell.niri.";
const theme = {
  dark: true,
  roles: { primary: "#aaccff", outline_variant: "#41454c", error: "#ffb4ab", surface: "#111318" },
};
const outputs = {
  "DP-1": {
    name: "DP-1",
    make: "Acme",
    model: "Display Pro",
    serial: "123",
    modes: [{ width: 1920, height: 1080, refresh_rate: 60000, is_preferred: true }],
    current_mode: 0,
    logical: { x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: "Normal" },
    vrr_supported: true,
    vrr_enabled: false,
  },
};
const workspaces = [
  { id: 10, idx: 1, output: "DP-1", name: "Work", is_active: true, is_focused: true },
];
const windows = [
  {
    id: 42,
    workspace_id: 10,
    title: "Terminal",
    app_id: "org.example.Terminal",
    is_floating: false,
    is_focused: true,
    is_urgent: false,
    layout: {
      pos_in_scrolling_layout: [2, 1],
      tile_pos_in_workspace_view: [10, 20],
      tile_size: [900, 800],
    },
  },
];

function runWithTestClock<A, E>(effect: Effect.Effect<A, E, TestClock.TestClock>): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, TestClock.layer()), { scheduler: syncScheduler });
}

const settle = Effect.promise(() => setImmediate()).pipe(Effect.andThen(Effect.yieldNow));

function compositor(short = false, delayConfigStatus = false, delayEventStream = false) {
  let liveOutputs: Readonly<Record<string, unknown>> = outputs;
  let overviewOpen = false,
    overviewAtHandshake = false,
    dropRequests = false;
  const boot = new Map<string, unknown>([
    ["Version", { Version: "26.04" }],
    ["Workspaces", { Workspaces: workspaces }],
    ["Windows", { Windows: windows }],
    ["KeyboardLayouts", { KeyboardLayouts: { names: ["English", "German"], current_idx: 0 } }],
  ]);
  const connections: {
    frames: unknown[];
    closed: boolean;
    emit(value: unknown): void;
    disconnect(): void;
  }[] = [];
  let oneShotReply = { Ok: "Handled" } as { Ok?: unknown; Err?: string };
  const beginStreaming = (connection: (typeof connections)[number]) => {
    connection.emit({ Ok: "Handled" });
    connection.emit({ OverviewOpenedOrClosed: { is_open: overviewOpen } });
    if (!delayConfigStatus) connection.emit({ ConfigLoaded: { failed: true } });
  };
  let outputReply = { Ok: { OutputConfigChanged: "Applied" } };
  const host: NiriHost = {
    connectUnixSocket(path, { framing, onMessage, onClose }) {
      expect({ path, framing }).toEqual({ path: "/mock/niri.sock", framing: "line" });
      const connection = {
        frames: [] as unknown[],
        closed: false,
        emit: (value: unknown) => onMessage(JSON.stringify(value)),
        disconnect: onClose,
      };
      connections.push(connection);
      return {
        send(line) {
          const value: unknown = JSON.parse(line);
          connection.frames.push(value);
          if (typeof value === "string") {
            if (short && ["Version", "KeyboardLayouts", "OverviewState"].includes(value)) return;
            if (value === "Outputs") connection.emit({ Ok: { Outputs: liveOutputs } });
            else if (value === "OverviewState")
              connection.emit({ Ok: { OverviewState: { is_open: overviewAtHandshake } } });
            else if (value === "EventStream" && !delayEventStream) beginStreaming(connection);
            else if (boot.has(value)) connection.emit({ Ok: boot.get(value) });
          } else if (dropRequests) connection.disconnect();
          else if (typeof value === "object" && value && "Output" in value)
            connection.emit(outputReply);
          else connection.emit(oneShotReply);
        },
        close() {
          connection.closed = true;
        },
      };
    },
  };
  return {
    host,
    connections,
    failRequest(message: string) {
      oneShotReply = { Err: message };
    },
    acknowledgeRequest(value: unknown) {
      oneShotReply = { Ok: value };
    },
    settleStream() {
      beginStreaming(connections.at(-1)!);
    },
    dropOneShotRequests(drop: boolean) {
      dropRequests = drop;
    },
    setOutputPresent(present: boolean) {
      liveOutputs = present ? outputs : {};
    },
    setOutputReply(status: "Applied" | "OutputWasMissing") {
      outputReply = { Ok: { OutputConfigChanged: status } };
    },
    setOverview(open: boolean, atHandshake = open) {
      overviewOpen = open;
      overviewAtHandshake = atHandshake;
    },
  };
}

function node(
  name: string,
  value?: string | number,
  children: KdlNodeAst[] | null = null,
): KdlNodeAst {
  return {
    name,
    children,
    ty: null,
    source_path: "config.kdl",
    entries:
      value === undefined
        ? []
        : [
            {
              name: null,
              ty: null,
              value: typeof value === "number" ? { kind: "number", raw: String(value) } : value,
            },
          ],
  };
}

function mount(
  options: {
    config?: Partial<NiriConfig>;
    unsupported?: boolean;
    short?: boolean;
    nodes?: KdlNodeAst[];
    documents?: KdlReadData["documents"];
    wired?: boolean;
    rejectBlur?: boolean;
    rejectPatch?: boolean;
    overviewOpen?: boolean;
    delayConfigStatus?: boolean;
    delayEventStream?: boolean;
    delayPowerRegistration?: Deferred.Deferred<void>;
  } = {},
) {
  return Effect.gen(function* () {
    const socket = compositor(options.short, options.delayConfigStatus, options.delayEventStream);
    if (options.overviewOpen) socket.setOverview(true);
    const states: NiriSnapshot[] = [];
    const commits: { fragment: string; content: string | null }[] = [];
    const pending = new Map<string, (typeof commits)[number]>();
    const rollbacks: string[] = [];
    const patches: Readonly<Record<string, unknown>>[] = [];
    const calls: string[] = [];
    let id = 0,
      revision = 1,
      dismissed = 0,
      stageId = 0;
    let nodes = options.nodes ?? [];
    const powerLeases: {
      handler: (
        mode: "on" | "off",
      ) => Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
      released: boolean;
    }[] = [];
    let overview: (() => Effect.Effect<void>) | undefined;
    const fixture = new FixtureTransport((frame) => {
      const params = frame.params as Record<string, unknown>;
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
          calls.push(`subscribe ${String(params.topic)}`);
          return {
            result: {
              daemon_instance_id: "daemon",
              topic_instance_id: topicId(String(params.topic)),
              revision: 1,
              topic: params.topic,
              data: params.topic === "theme" ? theme : {},
            },
          };
        case METHODS.TOPIC_REGISTER:
          states.push(params.initial as NiriSnapshot);
          break;
        case METHODS.TOPIC_PUBLISH:
          states.push(params.data as NiriSnapshot);
          break;
        case METHODS.COMMAND_INVOKE:
          if (params.name === "launcher.register-provider")
            return { result: { data: { provider_id: provider } } };
          break;
      }
      return { result: {} };
    });
    const kdl: PluginKdlClient = {
      read: () =>
        Effect.sync(() => {
          calls.push("read");
          return {
            root: "config.kdl",
            root_path: "/home/user/.config/niri/config.kdl",
            exists: true,
            valid: true,
            error: null,
            revision,
            user_revision: revision,
            documents: options.documents ?? [
              { path: "config.kdl", managed: false, dialect: "v1", nodes },
            ],
            user_nodes: nodes,
            includes: options.wired
              ? [
                  {
                    from: "config.kdl",
                    target: "z-shell.kdl",
                    optional: true,
                    status: "loaded",
                    managed: true,
                  },
                ]
              : [],
          };
        }),
      stage: ({ fragment, content }) =>
        Effect.suspend(() => {
          if (
            options.rejectBlur &&
            fragment === "rules" &&
            (content?.includes("xray false") || content?.includes("background-effect"))
          ) {
            return Effect.fail(
              new BusRpcError({
                code: "invalid_params",
                message: "background-effect unsupported",
                data: { reason: "validation_failed" },
              }),
            );
          }
          const stage_id = String(++stageId);
          pending.set(stage_id, { fragment, content });
          return Effect.succeed({
            stage_id,
            changed: Boolean(
              content || commits.some((item) => item.fragment === fragment && item.content),
            ),
          });
        }),
      commit: ({ stageId }) =>
        Effect.sync(() => {
          const value = pending.get(stageId)!;
          commits.push(value);
          return { commit_id: stageId, fragment: value.fragment, changed: true };
        }),
      rollback: ({ commitId }) =>
        Effect.sync(() => {
          rollbacks.push(commitId);
          return { fragment: pending.get(commitId)!.fragment, restored: "previous" as const };
        }),
    };
    const client = yield* Effect.promise(() => ZShellClient.connect(fixture, "niri-test"));
    const transportLayer = layerFromNiriHost(
      options.unsupported ? undefined : "/mock/niri.sock",
      socket.host,
    );
    const plugin = createNiriPlugin(transportLayer);
    const pluginScope = Scope.makeUnsafe("sequential");
    yield* Scope.provide(
      plugin.setup(
        createPluginContext(
          plugin.manifest.id,
          client,
          plugin.manifest.defaults,
          {
            enable_theme: false,
            enable_rules: false,
            enable_motion_sync: false,
            ...options.config,
          },
          undefined,
          {
            kdl,
            patchPluginSettings: (patch) =>
              Effect.sync(() => {
                patches.push(patch);
                return !options.rejectPatch;
              }),
            dismissShellOverlay: () =>
              Effect.sync(() => {
                dismissed++;
              }),
            registerOverviewHandler<E, R>(handler: () => Effect.Effect<void, E, R>) {
              return Effect.context<R>().pipe(
                Effect.flatMap((services) =>
                  Effect.acquireRelease(
                    Effect.sync(() => {
                      overview = () =>
                        Effect.provideContext(handler(), services).pipe(Effect.ignore);
                    }),
                    () =>
                      Effect.sync(() => {
                        overview = undefined;
                      }),
                  ),
                ),
                Effect.asVoid,
              );
            },
            registerDisplayPowerProvider<E, R>(
              handler: (mode: "on" | "off") => Effect.Effect<void, E, R>,
            ) {
              return Effect.gen(function* () {
                const services = yield* Effect.context<R>();
                const lease = {
                  handler: (mode: "on" | "off") =>
                    Effect.provideContext(handler(mode), services).pipe(
                      Effect.match({
                        onSuccess: () => ({ ok: true as const }),
                        onFailure: (error) => ({ ok: false as const, error: errorText(error) }),
                      }),
                    ),
                  released: false,
                };
                powerLeases.push(lease);
                if (options.delayPowerRegistration) {
                  yield* Deferred.await(options.delayPowerRegistration);
                }
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    lease.released = true;
                  }),
                );
              });
            },
          },
        ),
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
    yield* settle;
    function topicId(name: string): number {
      return ["theme", "settings", "wayland.outputs", "kdl.niri.changed"].indexOf(name) + 1;
    }
    function publish(topic: string, data: unknown) {
      fixture.emitTopicUpdate({
        daemon_instance_id: "daemon",
        topic_instance_id: topicId(topic),
        topic,
        revision: ++revision,
        source_baseline: false,
        data,
      });
    }
    return {
      ...socket,
      calls,
      commits,
      rollbacks,
      patches,
      fixture,
      powerLeases,
      get snapshot() {
        return states.at(-1)!;
      },
      get dismissed() {
        return dismissed;
      },
      get overviewRegistered() {
        return overview !== undefined;
      },
      overview: () => Effect.suspend(() => overview?.() ?? Effect.void),
      publish,
      command: (name: string, payload?: unknown) =>
        Effect.gen(function* () {
          const call_id = ++id;
          fixture.emitCommandDispatch({ name: prefix + name, call_id, args: [], payload });
          yield* settle;
          return fixture.sentFrames.find(
            (f) =>
              f.method === METHODS.COMMAND_REPLY &&
              (f.params as { call_id: number }).call_id === call_id,
          )?.params;
        }),
      launcher: (kind: "query" | "activate", input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const request_id = ++id;
          fixture.emitRaw({
            jsonrpc: "2.0",
            method: `launcher.provider-${kind}`,
            params: { provider_id: provider, request_id, query_id: 1, ...input },
          });
          yield* settle;
          return fixture.sentFrames
            .map((f) => f.params as { name?: string; payload?: { request_id: number } })
            .find(
              (p) => p?.name === "launcher.provider-reply" && p.payload?.request_id === request_id,
            )?.payload;
        }),
      advance: (ms: number) => TestClock.adjust(Duration.millis(ms)).pipe(Effect.andThen(settle)),
      editUser(next: KdlNodeAst[]) {
        nodes = next;
        publish("kdl.niri.changed", { revision: revision + 1, valid: true });
      },
      stop,
    };
  });
}

test("unsupported Niri settles without opening a socket, retrying or writing KDL", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ unsupported: true, config: { enable_theme: true } });
        expect(app.snapshot).toMatchObject({ capability: "unsupported", resetting: false });
        expect(app.overviewRegistered).toBe(false);
        expect(app.powerLeases).toEqual([]);
        expect(app.connections).toEqual([]);
        expect(app.commits).toEqual([]);
        expect(app.calls).not.toContain("read");
        yield* app.advance(5_000);
        expect(app.connections).toEqual([]);
      }),
    ),
  ));

test("display power leases follow a settled Niri stream and require acknowledged actions", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ delayEventStream: true, config: { max_queue_depth: 8 } });
        expect(app.powerLeases).toEqual([]);
        app.settleStream();
        yield* settle;
        const first = app.powerLeases[0]!;
        expect(first).toBeDefined();
        expect(yield* first.handler("off")).toEqual({ ok: true });
        expect(yield* first.handler("on")).toEqual({ ok: true });
        expect(app.connections.slice(1).map(({ frames }) => frames)).toEqual([
          [{ Action: { PowerOffMonitors: {} } }],
          [{ Action: { PowerOnMonitors: {} } }],
        ]);
        app.failRequest("Niri rejected power off");
        expect(yield* first.handler("off")).toEqual({
          ok: false,
          error: expect.stringContaining("Niri rejected power off"),
        });
        app.acknowledgeRequest({ Unexpected: true });
        expect(yield* first.handler("on")).toEqual({
          ok: false,
          error: expect.stringContaining("Handled"),
        });

        app.connections[0]!.disconnect();
        expect(first.released).toBe(true);
        expect(yield* first.handler("off")).toEqual({
          ok: false,
          error: expect.stringContaining("stream is not active"),
        });
        yield* app.advance(1000);
        expect(app.powerLeases).toHaveLength(1);
        app.settleStream();
        yield* settle;
        const second = app.powerLeases[1]!;
        expect(second).toBeDefined();
        for (let i = 0; i < 9; i++)
          app.connections.at(-1)!.emit({ WindowFocusChanged: { id: null } });
        expect(second.released).toBe(true);
        yield* app.advance(1000);
        app.settleStream();
        yield* settle;
        const third = app.powerLeases[2]!;
        expect(third).toBeDefined();
        yield* app.stop;
        expect(third.released).toBe(true);
      }),
    ),
  ));

test("a display power registration that resolves after disconnect is released before replacement", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const gate = Deferred.makeUnsafe<void>();
        const app = yield* mount({ delayPowerRegistration: gate });
        const first = app.powerLeases[0]!;
        expect(first).toBeDefined();
        app.connections[0]!.disconnect();
        expect(yield* first.handler("off")).toEqual({
          ok: false,
          error: expect.stringContaining("stream is not active"),
        });
        yield* app.advance(1000);
        expect(app.snapshot.capability).toBe("available");
        expect(app.powerLeases).toHaveLength(1);
        Deferred.doneUnsafe(gate, Effect.void);
        yield* settle;
        expect(first.released).toBe(true);
        expect(app.powerLeases[1]?.released).toBe(false);
        expect(yield* app.powerLeases[1]!.handler("on")).toEqual({ ok: true });
        expect(app.connections.at(-1)?.frames).toEqual([{ Action: { PowerOnMonitors: {} } }]);
      }),
    ),
  ));

test("an open Overview source baseline does not dismiss overlays on connect or reconnect", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ overviewOpen: true });
        expect(app.snapshot.nativeOverviewOpen).toBe(true);
        expect(app.dismissed).toBe(0);
        expect(app.overviewRegistered).toBe(true);
        app.connections[0]!.disconnect();
        expect(app.overviewRegistered).toBe(false);
        // The compositor opened the overview between OverviewState and EventStream.
        app.setOverview(true, false);
        yield* app.advance(1000);
        expect(app.snapshot.nativeOverviewOpen).toBe(true);
        expect(app.dismissed).toBe(0);
        expect(app.overviewRegistered).toBe(true);

        const stream = app.connections.at(-1)!;
        for (const is_open of [true, false, true, true])
          stream.emit({ OverviewOpenedOrClosed: { is_open } });
        yield* settle;
        expect(app.snapshot.nativeOverviewOpen).toBe(true);
        expect(app.dismissed).toBe(1);
      }),
    ),
  ));

test("ordered full and short handshakes converge; actions use a fresh acknowledged socket", () =>
  runWithTestClock(
    Effect.gen(function* () {
      for (const short of [false, true]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* mount({ short });
            expect(app.connections[0]?.frames).toEqual([
              "Version",
              "Outputs",
              "Workspaces",
              "Windows",
              "KeyboardLayouts",
              "OverviewState",
              "EventStream",
            ]);
            expect(app.snapshot).toMatchObject({
              capability: "available",
              configFailed: true,
              focusedColumn: 2,
              outputs: [
                { name: "DP-1", logical: { scale: 1 }, currentMode: 0, vrrSupported: true },
              ],
            });
            if (!short)
              expect(app.snapshot.keyboardLayouts).toEqual({
                names: ["English", "German"],
                currentIndex: 0,
              });
            yield* app.overview();
            yield* app.command("action", { kind: "focus-window", id: 42 });
            yield* app.command("action", { kind: "focus-workspace", id: 10 });
            yield* app.command("action", {
              kind: "move-window-to-workspace",
              windowId: 42,
              workspaceIndex: 2,
            });
            expect(app.connections.slice(1).map((c) => [c.frames, c.closed])).toEqual([
              [[{ Action: { ToggleOverview: {} } }], true],
              [[{ Action: { FocusWindow: { id: 42 } } }], true],
              [[{ Action: { FocusWorkspace: { reference: { Id: 10 } } } }], true],
              [
                [
                  {
                    Action: {
                      MoveWindowToWorkspace: {
                        window_id: 42,
                        reference: { Index: 2 },
                        focus: false,
                      },
                    },
                  },
                ],
                true,
              ],
            ]);
            app.connections[0]!.emit({ OverviewOpenedOrClosed: { is_open: true } });
            app.connections[0]!.emit({ WindowUrgencyChanged: { id: 42, urgent: true } });
            yield* settle;
            expect(app.snapshot).toMatchObject({ nativeOverviewOpen: true, urgent: true });
            expect(app.dismissed).toBe(1);
            app.failRequest("not found");
            expect(yield* app.command("action", { kind: "close-window", id: 42 })).toMatchObject({
              error: expect.stringContaining("not found"),
            });
          }),
        );
      }
    }),
  ));

test("overflow retires the generation and retry ignores frames from the retired connection", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ config: { max_queue_depth: 8 } });
        const retired = app.connections[0]!;
        for (let i = 0; i < 9; i++) retired.emit({ WindowFocusChanged: { id: null } });
        yield* settle;
        expect(retired.closed).toBe(true);
        expect(app.snapshot).toMatchObject({
          capability: "disconnected",
          resetting: true,
          layouts: [],
        });
        yield* app.advance(1000);
        retired.emit({ OverviewOpenedOrClosed: { is_open: true } });
        yield* settle;
        expect(app.snapshot).toMatchObject({
          capability: "available",
          resetting: false,
          nativeOverviewOpen: false,
        });
      }),
    ),
  ));

test("the root layout after an include wins in the expanded user KDL order", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const layout = (gaps: number) => node("layout", undefined, [node("gaps", gaps)]);
        const include = node("include", "cfg/layout.kdl");
        const included = { ...layout(8), source_path: "cfg/layout.kdl" };
        const after = layout(24);
        const app = yield* mount({
          documents: [
            {
              path: "config.kdl",
              managed: false,
              dialect: "v1",
              nodes: [layout(12), include, after],
            },
            { path: "cfg/layout.kdl", managed: false, dialect: "v1", nodes: [included] },
          ],
          nodes: [layout(12), included, after],
        });
        expect(app.snapshot.inputBaseline?.layout_gaps).toBe(24);
        expect(app.commits).toEqual([]);
      }),
    ),
  ));

test("linkage defaults to m3_accent, probes xray-only rules without blur true, and resets sparse overrides", () =>
  runWithTestClock(
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* mount({
            config: {
              enable_theme: true,
              enable_rules: true,
              disable_chrome_xray: true,
              enable_motion_sync: true,
              override_gaps: true,
              layout_gaps: 21,
            },
            rejectBlur: true,
            nodes: [
              node("layout", undefined, [
                node("gaps", 12),
                node("border", undefined, [node("off"), node("width", 0.2)]),
              ]),
            ],
          });
          expect(app.calls.indexOf("subscribe kdl.niri.changed")).toBeLessThan(
            app.calls.indexOf("read"),
          );
          expect(app.snapshot).toMatchObject({
            includeWired: false,
            configRoot: "/home/user/.config/niri/config.kdl",
            includeSnippet: 'include optional=true "z-shell.kdl"',
            inputBaseline: { layout_gaps: 12 },
            chromeXrayRuleSupported: false,
          });
          const themed = app.commits.find((c) => c.fragment === "theme")?.content;
          expect(themed).toContain('active-color "#aaccff"');
          expect(themed).toContain('inactive-color "#41454c"');
          expect(themed).toContain('urgent-color "#ffb4ab"');
          expect(themed).not.toMatch(/\b(?:off|on|width)\b/);
          expect(themed).toContain("recent-windows");
          expect(app.commits.find((c) => c.fragment === "rules")?.content).toContain(
            "^z-shell-wallpaper$",
          );
          expect(app.commits.find((c) => c.fragment === "rules")?.content).not.toContain(
            "background-effect",
          );
          expect(app.commits.find((c) => c.fragment === "entrypoint")?.content).not.toContain(
            "outputs.kdl",
          );
          expect(app.commits.find((c) => c.fragment === "input")?.content).toMatch(/gaps 21/);
          app.publish("settings", { theme: { motion_scheme: "reduced" } });
          yield* settle;
          expect(app.commits.filter((c) => c.fragment === "input").at(-1)?.content).toContain(
            "animations { off; }",
          );
          yield* app.command("reset-override", { field: "gaps" });
          expect(app.patches).toEqual([{ override_gaps: false }]);
          expect(app.commits.filter((c) => c.fragment === "input").at(-1)?.content).not.toContain(
            "gaps",
          );
          app.publish("settings", { theme: { motion_scheme: "standard" } });
          yield* settle;
          expect(app.commits.filter((c) => c.fragment === "input").at(-1)?.content).toBeNull();
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const accepted = yield* mount({
            config: {
              enable_theme: true,
              enable_rules: true,
              disable_chrome_xray: true,
              border_preset: "glass_hairline",
            },
          });
          expect(accepted.snapshot.chromeXrayRuleSupported).toBe(true);
          const rules = accepted.commits.find((c) => c.fragment === "rules")?.content ?? "";
          expect(rules).toContain("^z-shell-(bar|dock|notifications|osd|kimpanel)$");
          expect(rules).toContain("xray false");
          expect(rules).not.toContain("blur true");
          expect(rules).not.toContain("overlay");
          expect(rules).not.toContain("z-shell-backdrop");
          const themed = accepted.commits.find((c) => c.fragment === "theme")?.content;
          expect(themed).toContain('active-color "#ffffff28"');
          accepted.publish("theme", {
            dark: false,
            scheme: { ...theme.roles, primary: "#223355" },
          });
          yield* settle;
          expect(accepted.commits.filter((c) => c.fragment === "theme").at(-1)?.content).toContain(
            'active-color "#00000024"',
          );
        }),
      );
    }),
  ));

test("shadowing diagnostics report outputs before z-shell.kdl and theme/input/rules blocks after it", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const includeManaged = node("include", "z-shell.kdl");
        const docNodes = [
          node("output", "DP-1", [node("scale", 1)]),
          includeManaged,
          node("layout", undefined, [
            node("gaps", 8),
            node("focus-ring", undefined, [node("active-color", "#112233")]),
          ]),
          node("layer-rule", undefined, [
            node("background-effect", undefined, [node("xray", "true")]),
          ]),
        ];
        const app = yield* mount({
          wired: true,
          config: {
            enable_theme: true,
            enable_rules: true,
            enable_input: true,
            enable_outputs: true,
            confirmed_outputs_json: '{"DP-1":{"scale":1.5}}',
          },
          documents: [{ path: "config.kdl", managed: false, dialect: "v1", nodes: docNodes }],
          nodes: docNodes.filter((n) => n !== includeManaged),
        });
        expect(app.snapshot.shadowWarnings.map((warning) => warning.domain)).toEqual([
          "outputs",
          "theme",
          "input",
          "rules",
        ]);
      }),
    ),
  ));

test("minimized windows stay hidden across WindowLayoutsChanged and live ConfigLoaded refreshes outputs", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount();
        const stream = app.connections[0]!;
        stream.emit({
          WindowOpenedOrChanged: {
            window: {
              ...windows[0]!,
              is_minimized: true,
            },
          },
        });
        yield* settle;
        expect(app.snapshot.layouts[0]?.windows[0]?.width).toBe(0);
        stream.emit({
          WindowLayoutsChanged: {
            changes: [
              [
                42,
                {
                  pos_in_scrolling_layout: [1, 1],
                  tile_pos_in_workspace_view: [10, 20],
                  tile_size: [900, 800],
                },
              ],
            ],
          },
        });
        yield* settle;
        expect(app.snapshot.layouts[0]?.windows[0]?.width).toBe(0);

        const beforeRequests = app.connections.length;
        expect(app.snapshot.configStatus).toBe("failed");
        stream.emit({ ConfigLoaded: { failed: false } });
        yield* settle;
        expect(app.snapshot.configStatus).toBe("ok");
        expect(app.connections.length).toBeGreaterThan(beforeRequests);
        expect(app.connections.at(-1)?.frames).toEqual(["Outputs"]);
        stream.disconnect();
        yield* settle;
        expect(app.snapshot.configStatus).toBe("unknown");
      }),
    ),
  ));

test("touchpad and keyboard overrides preserve unrelated input settings and reset to user values", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({
          config: {
            override_touchpad_dwt: true,
            touchpad_dwt: false,
            override_keyboard_numlock: true,
            keyboard_numlock: false,
            override_repeat_delay: true,
            repeat_delay: 100,
            override_repeat_rate: true,
            repeat_rate: 200,
          },
          nodes: [
            node("input", undefined, [
              node("touchpad", undefined, [node("dwt"), node("tap"), node("accel-speed", 0.2)]),
              node("keyboard", undefined, [
                node("numlock"),
                node("repeat-delay", 450),
                node("xkb", undefined, [node("layout", "us")]),
              ]),
            ]),
            node("input", undefined, [node("keyboard", undefined, [node("repeat-rate", 40)])]),
          ],
        });
        expect(app.snapshot.inputBaseline).toMatchObject({
          touchpad_dwt: true,
          keyboard_numlock: true,
          repeat_delay: 450,
          repeat_rate: 40,
        });
        const content = app.commits.find((c) => c.fragment === "input")?.content;
        expect(content).toMatch(/touchpad\s*\{\s*tap\s+accel-speed\s+0\.2\s*\}/);
        expect(content).toMatch(
          /keyboard\s*\{\s*numlock\s+false\s+repeat-delay\s+100\s+repeat-rate\s+200\s*\}/,
        );
        yield* app.command("reset-override", {
          fields: ["touchpad_dwt", "keyboard_numlock", "repeat_delay", "repeat_rate"],
        });
        expect(app.patches).toEqual([
          {
            override_touchpad_dwt: false,
            override_keyboard_numlock: false,
            override_repeat_delay: false,
            override_repeat_rate: false,
          },
        ]);
        expect(app.commits.filter((c) => c.fragment === "input").at(-1)?.content).toBeNull();
        expect(app.snapshot.inputBaseline).toMatchObject({
          touchpad_dwt: true,
          keyboard_numlock: true,
          repeat_delay: 450,
          repeat_rate: 40,
        });
      }),
    ),
  ));

test("output preview reverts at the deadline; confirmation alone writes and preserves user siblings", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({
          nodes: [
            node("output", "acme Display Pro 123", [
              node("focus-at-startup"),
              node("hot-corners", undefined, [node("off")]),
            ]),
            node("output", "DP-1", [node("backdrop-color", "#ffffff")]),
            node("output", "DP-1", [node("background-color", "#000000")]),
          ],
        });
        const stage = () => app.command("stage-output", { output: "DP-1", config: { scale: 1.5 } });
        yield* stage();
        expect(app.snapshot.pendingOutputConfirmation).toMatchObject({
          output: "DP-1",
          config: { scale: 1.5 },
          previous: { scale: 1 },
          expiresAt: 15_000,
        });
        expect(app.commits).toEqual([]);
        yield* app.advance(14_999);
        expect(app.snapshot.pendingOutputConfirmation).not.toBeNull();
        yield* app.advance(1);
        expect(app.snapshot.pendingOutputConfirmation).toBeNull();
        expect(
          app.connections.flatMap((c) => c.frames).filter((f) => typeof f !== "string"),
        ).toEqual([
          { Output: { output: "DP-1", action: { Scale: { scale: { Specific: 1.5 } } } } },
          { Output: { output: "DP-1", action: { Scale: { scale: { Specific: 1 } } } } },
        ]);
        expect(app.commits).toEqual([]);
        yield* stage();
        yield* app.command("confirm-output");
        expect(app.snapshot.pendingOutputConfirmation).toBeNull();
        expect(app.patches).toEqual([{ confirmed_outputs_json: '{"DP-1":{"scale":1.5}}' }]);
        const content = app.commits.find((c) => c.fragment === "outputs")?.content;
        expect(content).toContain("scale 1.5");
        expect(content).toContain("focus-at-startup");
        expect(content).toMatch(/hot-corners\s*\{\s*off/);
        expect(content).not.toMatch(/(?:backdrop|background)-color/);
        expect(app.commits.find((c) => c.fragment === "entrypoint")?.content).toContain(
          '"z-shell/outputs.kdl"',
        );
      }),
    ),
  ));

test("disconnect or failed persistence reverts the tested display without retaining a managed change", () =>
  runWithTestClock(
    Effect.gen(function* () {
      for (const disconnect of [true, false]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* mount({ rejectPatch: true });
            yield* app.command("stage-output", {
              output: "DP-1",
              config: { transform: "90", vrr: true },
            });
            expect(app.snapshot.pendingOutputConfirmation?.previous).toEqual({
              transform: "Normal",
              vrr: false,
              vrrOnDemand: false,
            });
            if (disconnect) {
              app.connections[0]!.disconnect();
              yield* settle;
              expect(app.commits).toEqual([]);
            } else {
              expect(yield* app.command("confirm-output")).toMatchObject({
                error: expect.stringContaining("Could not save"),
              });
              expect(app.rollbacks).toHaveLength(2);
            }
            expect(app.snapshot.pendingOutputConfirmation).toBeNull();
            expect(
              app.connections
                .flatMap((connection) => connection.frames)
                .filter((frame) => typeof frame !== "string")
                .slice(-2),
            ).toEqual([
              { Output: { output: "DP-1", action: { Transform: { transform: "Normal" } } } },
              {
                Output: {
                  output: "DP-1",
                  action: { Vrr: { vrr: { vrr: false, on_demand: false } } },
                },
              },
            ]);
          }),
        );
      }
    }),
  ));

test("a failed output restore stays pending until an acknowledged retry after reconnect", () =>
  runWithTestClock(
    Effect.gen(function* () {
      for (const failure of ["socket", "missing"] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* mount();
            const stage = () =>
              app.command("stage-output", { output: "DP-1", config: { scale: 1.5 } });
            const socket = app.connections[0]!;
            const restore = {
              Output: { output: "DP-1", action: { Scale: { scale: { Specific: 1 } } } },
            };
            yield* stage();
            if (failure === "socket") {
              app.dropOneShotRequests(true);
              socket.disconnect();
            } else {
              app.setOutputReply("OutputWasMissing");
              expect(yield* app.command("cancel-output")).toMatchObject({
                error: expect.stringContaining("DP-1"),
              });
              socket.disconnect();
            }
            yield* settle;
            expect(app.snapshot).toMatchObject({
              pendingOutputConfirmation: null,
              outputRestorePending: "DP-1",
            });
            expect(app.connections.at(-1)?.frames).toEqual([restore]);
            app.dropOneShotRequests(false);
            app.setOutputReply("Applied");
            if (failure === "missing") app.setOutputPresent(false);
            yield* app.advance(1000);
            expect(app.snapshot.capability).toBe("available");
            if (failure === "missing") {
              expect(app.snapshot.outputRestorePending).toBe("DP-1");
              expect(yield* stage()).toMatchObject({
                error: expect.stringContaining("Confirm or revert"),
              });
              app.setOutputPresent(true);
              app.publish("wayland.outputs", { outputs: [{ name: "DP-1" }] });
              yield* settle;
            }
            expect(app.snapshot.outputRestorePending).toBeNull();
            expect(app.connections.at(-2)?.frames).toEqual([restore]);
            expect(app.commits).toEqual([]);
          }),
        );
      }
    }),
  ));

test("unacknowledged one-shot requests close at the five-second deadline", () =>
  runWithTestClock(
    Effect.gen(function* () {
      let closed = false;
      const transportLayer = layerFromNiriHost("/mock/niri.sock", {
        connectUnixSocket() {
          return {
            send() {},
            close() {
              closed = true;
            },
          };
        },
      });
      const outcome = yield* Effect.gen(function* () {
        const transport = yield* NiriTransport;
        const fiber = yield* Effect.forkChild(
          transport.sendRequest({ Action: { ToggleOverview: {} } }),
        );
        yield* Effect.yieldNow;
        expect(closed).toBe(false);
        yield* TestClock.adjust(Duration.millis(5_000));
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(transportLayer));
      expect(Exit.isFailure(outcome)).toBe(true);
      if (Exit.isFailure(outcome)) {
        expect(errorText(Cause.squash(outcome.cause))).toContain("Niri request timed out");
      }
      expect(closed).toBe(true);
    }),
  ));

test("unprefixed launcher queries are empty; hotkey conflicts and safe activations are scoped", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({
          config: { enable_binds: true },
          nodes: [
            node("binds", undefined, [
              node("super+d", undefined, [node("focus-column-left")]),
              node("Super+D", undefined, [node("load-config-file")]),
              node("Super+J", undefined, [
                {
                  ...node("spawn"),
                  entries: ["z-shell-session", "msg", "panel", "clipboard"].map((value) => ({
                    name: null,
                    ty: null,
                    value,
                  })),
                },
              ]),
            ]),
          ],
        });
        expect(app.snapshot.bindConflicts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ chord: "Super+D", reason: "chord" }),
            expect.objectContaining({ reason: "command" }),
          ]),
        );
        expect(app.commits.find((c) => c.fragment === "binds")?.content).not.toContain("Super+D");
        expect(yield* app.launcher("query", { query: "terminal", limit: 10 })).toMatchObject({
          items: [],
        });
        const hotkeyReply = (yield* app.launcher("query", { query: "? super+d", limit: 10 })) as {
          items: { item_id: string; subtitle: string }[];
        };
        expect(hotkeyReply.items).toHaveLength(1);
        expect(hotkeyReply.items[0]?.subtitle).toContain("load-config-file");
        expect(
          yield* app.launcher("activate", {
            item_id: hotkeyReply.items[0]!.item_id,
            action_id: null,
          }),
        ).toMatchObject({ activated: true });
        expect(app.connections.at(-1)?.frames).toEqual([{ Action: { LoadConfigFile: {} } }]);
        expect(yield* app.launcher("query", { query: "> terminal", limit: 10 })).toMatchObject({
          items: [
            expect.objectContaining({
              item_id: "window:42",
              title: "Terminal",
              actions: [{ action_id: "close", title: "Close window" }],
            }),
          ],
        });
        expect(
          yield* app.launcher("activate", { item_id: "window:42", action_id: "close" }),
        ).toMatchObject({ activated: true });
        expect(app.connections.at(-1)?.frames).toEqual([{ Action: { CloseWindow: { id: 42 } } }]);
      }),
    ),
  ));

test("the launcher and overview dispatch executable column and window moves", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount();
        app.connections[0]!.emit({
          WorkspacesChanged: {
            workspaces: [
              ...workspaces,
              { id: 20, idx: 2, output: "DP-1", is_active: false, is_focused: false },
            ],
          },
        });
        yield* settle;
        const moves = [
          ["Move column left", { MoveColumnLeft: {} }],
          ["Move column right", { MoveColumnRight: {} }],
          [
            "Move column to workspace 2",
            { MoveColumnToWorkspace: { reference: { Id: 20 }, focus: false } },
          ],
          [
            "Move window to workspace 2",
            { MoveWindowToWorkspace: { window_id: 42, reference: { Id: 20 }, focus: false } },
          ],
        ] as const;
        for (const [title, action] of moves) {
          const reply = (yield* app.launcher("query", { query: `> ${title}`, limit: 5 })) as {
            items: { title: string; item_id: string }[];
          };
          const { items } = reply;
          expect(items.map((item) => item.title)).toEqual([title]);
          expect(yield* app.launcher("activate", { item_id: items[0]!.item_id })).toMatchObject({
            activated: true,
          });
          expect(app.connections.at(-1)?.frames).toEqual([{ Action: action }]);
        }
        yield* app.command("action", { kind: "move-column-to-workspace", workspaceIndex: 2 });
        expect(app.connections.at(-1)?.frames).toEqual([{ Action: moves[2][1] }]);
      }),
    ),
  ));

test("startup commits wait for the replicated config status and roll back on live rejection", () =>
  runWithTestClock(
    Effect.gen(function* () {
      for (const replicate of [true, false]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* mount({
              wired: true,
              delayConfigStatus: true,
              config: { enable_rules: true },
            });
            const socket = app.connections[0]!;
            expect(app.commits).toEqual([]);
            if (replicate) socket.emit({ ConfigLoaded: { failed: true } });
            else yield* app.advance(3000);
            yield* settle;
            expect(app.commits.map((commit) => commit.fragment)).toEqual(["rules", "entrypoint"]);
            expect(app.rollbacks).toEqual([]);
            socket.emit({ ConfigLoaded: { failed: true } });
            yield* settle;
            expect(app.snapshot.lastRollback).toMatchObject({
              fragment: "entrypoint",
              restored: "previous",
            });
            expect(app.rollbacks).toHaveLength(1);
          }),
        );
      }
    }),
  ));

test("rollback consumes one live same-generation failure but never rolls back a user edit", () =>
  runWithTestClock(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mount({ wired: true, config: { enable_rules: true } });
        expect(app.snapshot.configFailed).toBe(true);
        expect(app.rollbacks).toEqual([]);
        const stream = app.connections[0]!;
        stream.emit({ ConfigLoaded: { failed: true } });
        yield* settle;
        expect(app.rollbacks).toHaveLength(1);
        expect(app.snapshot.lastRollback).toMatchObject({ fragment: "entrypoint" });
        stream.emit({ ConfigLoaded: { failed: true } });
        yield* settle;
        expect(app.rollbacks).toHaveLength(1);
        yield* app.command("reapply");
        app.editUser([node("layout", undefined, [node("gaps", 3)])]);
        stream.emit({ ConfigLoaded: { failed: true } });
        yield* settle;
        expect(app.rollbacks).toHaveLength(1);
      }),
    ),
  ));
