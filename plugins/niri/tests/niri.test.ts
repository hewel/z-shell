import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
  createPluginContext,
  type KdlNodeAst,
  type KdlReadData,
  type PluginKdlClient,
} from "@z-shell/plugin-api";
import { BusRpcError, METHODS } from "@z-shell/sdk";
import { errorText, syncScheduler } from "@z-shell/sdk/effect";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { createMockBusFixture } from "../../../packages/sdk/tests/mock-bus.ts";
import {
  NIRI_DEFAULTS,
  detectShadowWarnings,
  inputFragment,
  readInput,
  type NiriConfig,
} from "../src/config.ts";
import { readBindings } from "../src/launcher.ts";
import { createNiriPlugin, stateTopic, type NiriSnapshot } from "../src/service.ts";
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

const node = (
  name: string,
  value?: string | number,
  children: KdlNodeAst[] | null = null,
): KdlNodeAst => ({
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
});

describe("Niri pure KDL config & bindings", () => {
  test("resolves expanded include precedence, shadowing diagnostics, input-override preservation, and bind conflicts", () => {
    // 1. Expanded include order: root layout after an included file wins.
    const layout = (gaps: number) => node("layout", undefined, [node("gaps", gaps)]);
    expect(
      readInput([layout(12), { ...layout(8), source_path: "cfg/layout.kdl" }, layout(24)]).baseline
        .layout_gaps,
    ).toBe(24);

    // 2. Shadowing diagnostics: outputs before z-shell.kdl, theme/input/rules after it.
    const includeManaged = node("include", "z-shell.kdl");
    const docNodes = [
      node("output", "DP-1", [node("scale", 1)]),
      includeManaged,
      node("layout", undefined, [
        node("gaps", 8),
        node("focus-ring", undefined, [node("active-color", "#112233")]),
      ]),
      node("layer-rule", undefined, [node("background-effect", undefined, [node("xray", "true")])]),
    ];
    const readData: KdlReadData = {
      root: "config.kdl",
      root_path: "/home/user/.config/niri/config.kdl",
      exists: true,
      valid: true,
      error: null,
      revision: 1,
      user_revision: 1,
      documents: [{ path: "config.kdl", managed: false, dialect: "v1", nodes: docNodes }],
      user_nodes: docNodes.filter((n) => n !== includeManaged),
      includes: [
        {
          from: "config.kdl",
          target: "z-shell.kdl",
          optional: true,
          status: "loaded",
          managed: true,
        },
      ],
    };
    expect(
      detectShadowWarnings(readData, {
        ...NIRI_DEFAULTS,
        enable_theme: true,
        enable_rules: true,
        enable_input: true,
        enable_outputs: true,
      }).map((w) => w.domain),
    ).toEqual(["outputs", "theme", "input", "rules"]);

    // 3. Touchpad/keyboard overrides preserve unrelated user input settings and clear when reset.
    const userInput = readInput([
      node("input", undefined, [
        node("touchpad", undefined, [node("dwt"), node("tap"), node("accel-speed", 0.2)]),
        node("keyboard", undefined, [
          node("numlock"),
          node("repeat-delay", 450),
          node("xkb", undefined, [node("layout", "us")]),
        ]),
      ]),
      node("input", undefined, [node("keyboard", undefined, [node("repeat-rate", 40)])]),
    ]);
    expect(userInput.baseline).toMatchObject({
      touchpad_dwt: true,
      keyboard_numlock: true,
      repeat_delay: 450,
      repeat_rate: 40,
    });
    const rendered = inputFragment(
      {
        ...NIRI_DEFAULTS,
        override_touchpad_dwt: true,
        touchpad_dwt: false,
        override_keyboard_numlock: true,
        keyboard_numlock: false,
        override_repeat_delay: true,
        repeat_delay: 100,
        override_repeat_rate: true,
        repeat_rate: 200,
      },
      false,
      userInput,
    );
    for (const token of [
      "tap",
      "accel-speed 0.2",
      "numlock false",
      "repeat-delay 100",
      "repeat-rate 200",
    ]) {
      expect(rendered).toContain(token);
    }
    expect(rendered).not.toContain("dwt");
    expect(inputFragment(NIRI_DEFAULTS, false, userInput)).toBeNull();

    // 4. Bind conflict detection catches both chord collisions and z-shell command duplicates.
    const bindings = readBindings(
      [
        node("binds", undefined, [
          node("super+d", undefined, [node("focus-column-left")]),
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
      true,
    );
    expect(bindings.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chord: "Super+D", reason: "chord" }),
        expect.objectContaining({ reason: "command" }),
      ]),
    );
    expect(bindings.content).not.toContain("Super+D");
    expect(bindings.content).not.toContain("Super+V");
    expect(bindings.content).toContain("Super+W");
  });
});

const settle = Effect.promise(() => setImmediate()).pipe(Effect.andThen(Effect.yieldNow));
const runTest = <A, E>(effect: Effect.Effect<A, E, TestClock.TestClock>) =>
  Effect.runPromise(Effect.provide(effect, TestClock.layer()), { scheduler: syncScheduler });
const runScoped = <A, E>(effect: Effect.Effect<A, E, TestClock.TestClock | Scope.Scope>) =>
  runTest(Effect.scoped(effect));

function compositor(short = false, delayConfigStatus = false, delayEventStream = false) {
  let liveOutputs: Readonly<Record<string, unknown>> = outputs;
  let overviewOpen = false,
    overviewAtHandshake = false,
    dropRequests = false;
  let oneShotReply: { Ok?: unknown; Err?: string } = { Ok: "Handled" };
  let outputReply = { Ok: { OutputConfigChanged: "Applied" } };
  const boot = new Map<string, unknown>([
    ["Version", { Version: "26.04" }],
    ["Workspaces", { Workspaces: workspaces }],
    ["Windows", { Windows: windows }],
    ["KeyboardLayouts", { KeyboardLayouts: { names: ["English", "German"], current_idx: 0 } }],
  ]);
  const connections: {
    frames: unknown[];
    closed: boolean;
    emit(v: unknown): void;
    disconnect(): void;
  }[] = [];
  const beginStreaming = (c: (typeof connections)[number]) => {
    c.emit({ Ok: "Handled" });
    c.emit({ OverviewOpenedOrClosed: { is_open: overviewOpen } });
    if (!delayConfigStatus) c.emit({ ConfigLoaded: { failed: true } });
  };
  const host: NiriHost = {
    connectUnixSocket(path, { framing, onMessage, onClose }) {
      expect({ path, framing }).toEqual({ path: "/mock/niri.sock", framing: "line" });
      const conn = {
        frames: [] as unknown[],
        closed: false,
        emit: (v: unknown) => onMessage(JSON.stringify(v)),
        disconnect: onClose,
      };
      connections.push(conn);
      return {
        send(line) {
          const value: unknown = JSON.parse(line);
          conn.frames.push(value);
          if (typeof value === "string") {
            if (short && ["Version", "KeyboardLayouts", "OverviewState"].includes(value)) return;
            if (value === "Outputs") conn.emit({ Ok: { Outputs: liveOutputs } });
            else if (value === "OverviewState")
              conn.emit({ Ok: { OverviewState: { is_open: overviewAtHandshake } } });
            else if (value === "EventStream" && !delayEventStream) beginStreaming(conn);
            else if (boot.has(value)) conn.emit({ Ok: boot.get(value) });
          } else if (dropRequests) conn.disconnect();
          else if (typeof value === "object" && value && "Output" in value) conn.emit(outputReply);
          else conn.emit(oneShotReply);
        },
        close: () => void (conn.closed = true),
      };
    },
  };
  return {
    host,
    connections,
    failRequest: (message: string) => void (oneShotReply = { Err: message }),
    acknowledgeRequest: (value: unknown) => void (oneShotReply = { Ok: value }),
    settleStream: () => beginStreaming(connections.at(-1)!),
    dropOneShotRequests: (drop: boolean) => void (dropRequests = drop),
    setOutputPresent: (present: boolean) => void (liveOutputs = present ? outputs : {}),
    setOutputReply: (status: "Applied" | "OutputWasMissing") =>
      void (outputReply = { Ok: { OutputConfigChanged: status } }),
    setOverview: (open: boolean, atHandshake = open) => {
      overviewOpen = open;
      overviewAtHandshake = atHandshake;
    },
  };
}

function mount(
  options: {
    config?: Partial<NiriConfig>;
    unsupported?: boolean;
    short?: boolean;
    nodes?: KdlNodeAst[];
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
    const commits: { fragment: string; content: string | null }[] = [];
    const pending = new Map<string, (typeof commits)[number]>();
    const rollbacks: string[] = [];
    const patches: Readonly<Record<string, unknown>>[] = [];
    let kdlReadCount = 0,
      id = 0,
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

    const bus = createMockBusFixture({
      initialTopics: { theme, settings: {}, "wayland.outputs": {}, "kdl.niri.changed": {} },
      onRequest: ({ method, params }) =>
        method === METHODS.COMMAND_INVOKE &&
        (params as { name?: string }).name === "launcher.register-provider"
          ? { result: { data: { provider_id: provider } } }
          : undefined,
    });
    const kdl: PluginKdlClient = {
      read: () =>
        Effect.sync(() => {
          kdlReadCount++;
          return {
            root: "config.kdl",
            root_path: "/home/user/.config/niri/config.kdl",
            exists: true,
            valid: true,
            error: null,
            revision,
            user_revision: revision,
            documents: [{ path: "config.kdl", managed: false, dialect: "v1", nodes }],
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
      commit: ({ stageId: sid }) =>
        Effect.sync(() => {
          const value = pending.get(sid)!;
          commits.push(value);
          return { commit_id: sid, fragment: value.fragment, changed: true };
        }),
      rollback: ({ commitId }) =>
        Effect.sync(() => {
          rollbacks.push(commitId);
          return { fragment: pending.get(commitId)!.fragment, restored: "previous" as const };
        }),
    };

    const client = yield* Effect.promise(() => bus.connect("niri-test"));
    const plugin = createNiriPlugin(
      layerFromNiriHost(options.unsupported ? undefined : "/mock/niri.sock", socket.host),
    );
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
                    () => Effect.sync(() => void (overview = undefined)),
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
                if (options.delayPowerRegistration)
                  yield* Deferred.await(options.delayPowerRegistration);
                yield* Effect.addFinalizer(() => Effect.sync(() => void (lease.released = true)));
              });
            },
          },
        ),
      ),
      pluginScope,
    );
    const stop = Scope.close(pluginScope, Exit.void);
    yield* Effect.addFinalizer(() => stop.pipe(Effect.andThen(Effect.sync(() => client.close()))));
    yield* settle;

    return {
      ...socket,
      commits,
      rollbacks,
      patches,
      powerLeases,
      get kdlReadCount() {
        return kdlReadCount;
      },
      get snapshot() {
        return bus.topics.get(stateTopic)?.data as NiriSnapshot;
      },
      get dismissed() {
        return dismissed;
      },
      get overviewRegistered() {
        return overview !== undefined;
      },
      overview: () => Effect.suspend(() => overview?.() ?? Effect.void),
      publish: (topic: string, data: unknown) => void bus.emitTopicUpdate(topic, data),
      command: (name: string, payload?: unknown) =>
        Effect.gen(function* () {
          const callId = ++id;
          void bus.dispatchCommand(prefix + name, { callId, payload });
          yield* settle;
          return bus.replies.get(callId);
        }),
      launcher: (kind: "query" | "activate", input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const request_id = ++id;
          bus.transport.emitRaw({
            jsonrpc: "2.0",
            method: `launcher.provider-${kind}`,
            params: { provider_id: provider, request_id, query_id: 1, ...input },
          });
          yield* settle;
          return bus.transport.sentFrames
            .map((f) => f.params as { name?: string; payload?: { request_id: number } })
            .find(
              (p) => p?.name === "launcher.provider-reply" && p.payload?.request_id === request_id,
            )?.payload;
        }),
      advance: (ms: number) => TestClock.adjust(Duration.millis(ms)).pipe(Effect.andThen(settle)),
      editUser(next: KdlNodeAst[]) {
        nodes = next;
        revision++;
        bus.emitTopicUpdate("kdl.niri.changed", { revision, valid: true });
      },
      stop,
    };
  });
}

test("unsupported Niri settles without opening a socket, retrying, or reading KDL", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({ unsupported: true, config: { enable_theme: true } });
      expect(app.snapshot).toMatchObject({ capability: "unsupported", resetting: false });
      expect([
        app.overviewRegistered,
        app.powerLeases,
        app.connections,
        app.commits,
        app.kdlReadCount,
      ]).toEqual([false, [], [], [], 0]);
      yield* app.advance(5_000);
      expect(app.connections).toEqual([]);
    }),
  ));

test("display power leases follow settled streams, require acknowledged actions, and retire cleanly on overflow", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({ delayEventStream: true, config: { max_queue_depth: 8 } });
      expect(app.powerLeases).toEqual([]);
      app.settleStream();
      yield* settle;
      const first = app.powerLeases[0]!;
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

      // Queue overflow retires the generation, releases its lease, and ignores late frames on the retired socket.
      const second = app.powerLeases[1]!;
      const retired = app.connections.at(-1)!;
      for (let i = 0; i < 9; i++) retired.emit({ WindowFocusChanged: { id: null } });
      yield* settle;
      expect([retired.closed, second.released]).toEqual([true, true]);
      expect(app.snapshot).toMatchObject({
        capability: "disconnected",
        resetting: true,
        layouts: [],
      });

      yield* app.advance(1000);
      app.settleStream();
      retired.emit({ OverviewOpenedOrClosed: { is_open: true } });
      yield* settle;
      expect(app.snapshot).toMatchObject({
        capability: "available",
        resetting: false,
        nativeOverviewOpen: false,
      });
      const third = app.powerLeases[2]!;
      yield* app.stop;
      expect(third.released).toBe(true);
    }),
  ));

test("a display power registration that resolves after disconnect is released before replacement", () =>
  runScoped(
    Effect.gen(function* () {
      const gate = Deferred.makeUnsafe<void>();
      const app = yield* mount({ delayPowerRegistration: gate });
      const first = app.powerLeases[0]!;
      app.connections[0]!.disconnect();
      expect(yield* first.handler("off")).toEqual({
        ok: false,
        error: expect.stringContaining("stream is not active"),
      });
      yield* app.advance(1000);
      expect([app.snapshot.capability, app.powerLeases.length]).toEqual(["available", 1]);
      Deferred.doneUnsafe(gate, Effect.void);
      yield* settle;
      expect([first.released, app.powerLeases[1]?.released]).toEqual([true, false]);
      expect(yield* app.powerLeases[1]!.handler("on")).toEqual({ ok: true });
      expect(app.connections.at(-1)?.frames).toEqual([{ Action: { PowerOnMonitors: {} } }]);
    }),
  ));

test("an open Overview source baseline does not dismiss overlays on connect or reconnect", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({ overviewOpen: true });
      expect([app.snapshot.nativeOverviewOpen, app.dismissed, app.overviewRegistered]).toEqual([
        true,
        0,
        true,
      ]);
      app.connections[0]!.disconnect();
      expect(app.overviewRegistered).toBe(false);
      app.setOverview(true, false);
      yield* app.advance(1000);
      expect([app.snapshot.nativeOverviewOpen, app.dismissed, app.overviewRegistered]).toEqual([
        true,
        0,
        true,
      ]);

      const stream = app.connections.at(-1)!;
      for (const is_open of [true, false, true, true])
        stream.emit({ OverviewOpenedOrClosed: { is_open } });
      yield* settle;
      expect([app.snapshot.nativeOverviewOpen, app.dismissed]).toEqual([true, 1]);
    }),
  ));

test("short handshake converges without optional replies and propagates one-shot action errors", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({ short: true });
      expect(app.snapshot).toMatchObject({
        capability: "available",
        configFailed: true,
        focusedColumn: 2,
        keyboardLayouts: null,
        outputs: [{ name: "DP-1", logical: { scale: 1 }, currentMode: 0, vrrSupported: true }],
      });
      yield* app.overview();
      expect(app.connections.at(-1)).toMatchObject({
        frames: [{ Action: { ToggleOverview: {} } }],
        closed: true,
      });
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
  ));

test("probes xray fallback rules, syncs reduced motion, and resets sparse overrides", () =>
  runTest(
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
            nodes: [node("layout", undefined, [node("gaps", 12)])],
          });
          expect(app.snapshot).toMatchObject({
            includeWired: false,
            inputBaseline: { layout_gaps: 12 },
            chromeXrayRuleSupported: false,
          });
          const rules = app.commits.find((c) => c.fragment === "rules")?.content;
          expect(rules).toContain("z-shell-wallpaper");
          expect(rules).not.toContain("background-effect");
          expect(app.commits.find((c) => c.fragment === "entrypoint")?.content).not.toContain(
            "outputs.kdl",
          );
          expect(app.commits.find((c) => c.fragment === "input")?.content).toContain("gaps 21");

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
          expect(rules).toContain("xray false");
          expect(rules).not.toContain("blur true");
          expect(rules).toContain("^z-shell-(bar|dock|notifications|osd|kimpanel|overlay)$");
          expect(rules).not.toContain("z-shell-backdrop");

          const darkTheme = accepted.commits.find((c) => c.fragment === "theme")?.content;
          accepted.publish("theme", {
            dark: false,
            scheme: { ...theme.roles, primary: "#223355" },
          });
          yield* settle;
          const lightTheme = accepted.commits.filter((c) => c.fragment === "theme").at(-1)?.content;
          expect(lightTheme).toBeTruthy();
          expect(lightTheme).not.toBe(darkTheme);
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const overlayOnly = yield* mount({
            config: { enable_rules: true, disable_chrome_xray: false },
          });
          const rules = overlayOnly.commits.find((c) => c.fragment === "rules")?.content ?? "";
          expect(rules).toContain("^z-shell-overlay$");
          expect(rules).toContain("xray false");
          expect(rules).not.toContain("z-shell-(bar|");
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const overlayFallback = yield* mount({
            config: { enable_rules: true, disable_chrome_xray: false },
            rejectBlur: true,
          });
          const rules = overlayFallback.commits.find((c) => c.fragment === "rules")?.content ?? "";
          expect(rules).toContain("z-shell-wallpaper");
          expect(rules).not.toContain("background-effect");
        }),
      );
    }),
  ));

test("minimized windows stay hidden across WindowLayoutsChanged and live ConfigLoaded refreshes outputs", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount();
      const stream = app.connections[0]!;
      stream.emit({ WindowOpenedOrChanged: { window: { ...windows[0]!, is_minimized: true } } });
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
  ));

test("output preview reverts at the deadline; confirmation alone writes and preserves user siblings", () =>
  runScoped(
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
      expect(app.connections.flatMap((c) => c.frames).filter((f) => typeof f !== "string")).toEqual(
        [
          { Output: { output: "DP-1", action: { Scale: { scale: { Specific: 1.5 } } } } },
          { Output: { output: "DP-1", action: { Scale: { scale: { Specific: 1 } } } } },
        ],
      );
      expect(app.commits).toEqual([]);

      yield* stage();
      yield* app.command("confirm-output");
      expect(app.snapshot.pendingOutputConfirmation).toBeNull();
      expect(app.patches).toEqual([{ confirmed_outputs_json: '{"DP-1":{"scale":1.5}}' }]);
      const content = app.commits.find((c) => c.fragment === "outputs")?.content;
      expect(content).toContain("scale 1.5");
      expect(content).toContain("focus-at-startup");
      expect(content).toContain("hot-corners");
      expect(content).not.toContain("backdrop-color");
      expect(content).not.toContain("background-color");
      expect(app.commits.find((c) => c.fragment === "entrypoint")?.content).toContain(
        "outputs.kdl",
      );
    }),
  ));

test("disconnect or failed persistence reverts the tested display without retaining a managed change", () =>
  runTest(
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
                .flatMap((c) => c.frames)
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
  runTest(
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
            expect([app.snapshot.outputRestorePending, app.commits]).toEqual([null, []]);
            expect(app.connections.at(-2)?.frames).toEqual([restore]);
          }),
        );
      }
    }),
  ));

test("unacknowledged one-shot requests close at the five-second deadline", () =>
  runTest(
    Effect.gen(function* () {
      let closed = false;
      const transportLayer = layerFromNiriHost("/mock/niri.sock", {
        connectUnixSocket: () => ({ send() {}, close: () => void (closed = true) }),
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

test("unprefixed launcher queries are empty; ? and > queries scope results and activate safely", () =>
  runScoped(
    Effect.gen(function* () {
      const app = yield* mount({
        nodes: [
          node("binds", undefined, [
            node("super+d", undefined, [node("focus-column-left")]),
            node("Super+D", undefined, [node("load-config-file")]),
          ]),
        ],
      });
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
      ).toMatchObject({
        activated: true,
      });
      expect(app.connections.at(-1)?.frames).toEqual([{ Action: { CloseWindow: { id: 42 } } }]);
    }),
  ));

test("startup commits wait for config status, roll back once on live failure, and never roll back user edits", () =>
  runTest(
    Effect.gen(function* () {
      for (const replicate of [true, false]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* mount({
              wired: true,
              delayConfigStatus: true,
              config: { enable_rules: true },
            });
            const stream = app.connections[0]!;
            expect(app.commits).toEqual([]);
            if (replicate) stream.emit({ ConfigLoaded: { failed: true } });
            else yield* app.advance(3000);
            yield* settle;
            expect(app.commits.map((c) => c.fragment)).toEqual(["rules", "entrypoint"]);
            expect(app.rollbacks).toEqual([]);

            // First live failure rolls back entrypoint once; duplicate failure is ignored.
            stream.emit({ ConfigLoaded: { failed: true } });
            yield* settle;
            expect(app.rollbacks).toHaveLength(1);
            expect(app.snapshot.lastRollback).toMatchObject({
              fragment: "entrypoint",
              restored: "previous",
            });
            stream.emit({ ConfigLoaded: { failed: true } });
            yield* settle;
            expect(app.rollbacks).toHaveLength(1);

            // User edit after reapply must never trigger a rollback.
            yield* app.command("reapply");
            app.editUser([node("layout", undefined, [node("gaps", 3)])]);
            stream.emit({ ConfigLoaded: { failed: true } });
            yield* settle;
            expect(app.rollbacks).toHaveLength(1);
          }),
        );
      }
    }),
  ));
