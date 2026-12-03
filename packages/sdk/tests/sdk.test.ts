import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPluginContext } from "@z-shell/plugin-api";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
  THEME_BRIDGES_DEFAULTS,
  createThemeBridgesPlugin,
  makeThemeBridgesHostLayer,
  type ShojiWmThemeRequest,
  type ThemeBridgesStatus,
} from "../../../plugins/theme-bridges/src/service.ts";
import { connectUnixSocket } from "../src/bun-transport.ts";
import {
  BusRpcError,
  ZShellClient,
  parseServerFrame,
  type InhibitorEntry,
  type TopicRemovedNotification,
  type TopicResetNotification,
  type TopicUpdate,
} from "../src/index.ts";
import { createMockBusFixture } from "./mock-bus.ts";

function resolveDebugBinaries(): { readonly daemonBin: string; readonly cliBin: string } {
  const repoRoot = resolve(import.meta.dir, "../../..");
  const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(meta.exitCode, meta.stderr.toString()).toBe(0);
  const { target_directory } = JSON.parse(meta.stdout.toString()) as { target_directory: string };
  const daemonBin = join(target_directory, "debug", "z-shelld");
  const cliBin = join(target_directory, "debug", "z-shell");
  for (const bin of [daemonBin, cliBin]) {
    if (!existsSync(bin)) throw new Error(`Missing ${bin}; run 'cargo build --bins' first`);
  }
  return { daemonBin, cliBin };
}

async function runCli(cliBin: string, args: string[]) {
  const proc = Bun.spawn([cliBin, ...args], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  return { exitCode, stdout: stdout.trim() };
}

describe("@z-shell/sdk (protocol vectors & mock bus)", () => {
  test("validates shared cross-language server frame vectors identically to Rust", () => {
    const vectors = JSON.parse(
      readFileSync(resolve(import.meta.dir, "../../../schemas/protocol-vectors.json"), "utf8"),
    ) as { valid_server_frames: string[]; invalid_server_frames: string[] };
    for (const line of vectors.valid_server_frames) expect(parseServerFrame(line)).not.toBeNull();
    for (const line of vectors.invalid_server_frames) expect(parseServerFrame(line)).toBeNull();
  });

  test("isolates listener errors, guards monotonic revisions, prevents duplicate command clobber, and handles reset/removed", async () => {
    const reportedErrors: unknown[] = [];
    const bus = createMockBusFixture({
      asyncDispatch: true,
      hello: { daemon_instance_id: "d-fixture-1", client_id: 42 },
      initialTopics: { settings: { general: { offline_mode: false } } },
      topicRevisions: { settings: 2 },
      unknownMethodError: true,
    });
    const client = await bus.connect("fixture-test", { onError: (e) => reportedErrors.push(e) });
    expect(client.helloInfo).toMatchObject({ daemon_instance_id: "d-fixture-1", role: "public" });

    const received: TopicUpdate[] = [];
    const resets: TopicResetNotification[] = [];
    const removed: TopicRemovedNotification[] = [];
    await client.subscribe("settings", {
      onUpdate: () => {
        throw new Error("boom in listener 1");
      },
    });
    await client.subscribe("settings", {
      onUpdate: (u) => received.push(u),
      onReset: (r) => resets.push(r),
      onRemoved: (rm) => removed.push(rm),
    });

    bus.emitTopicUpdate("settings", { stale: true }, { revision: 2 });
    expect(received).toHaveLength(0);

    bus.emitTopicUpdate("settings", { general: { offline_mode: true } }, { revision: 3 });
    expect(received).toHaveLength(1);
    expect(received[0]?.revision).toBe(3);
    expect(reportedErrors).toHaveLength(1);

    const unregister = await client.registerCommand(
      "plugin.demo.ping",
      "Ping test",
      ({ args }) => ({
        message: `pong:${args.join(",")}`,
      }),
    );
    await expect(
      client.registerCommand("plugin.demo.ping", "Dup", () => ({ message: "clobbered" })),
    ).rejects.toThrow(/already registered/);

    const reply = await bus.dispatchCommand("plugin.demo.ping", { args: ["a", "b"], callId: 99 });
    expect(reply).toEqual({ call_id: 99, result: { message: "pong:a,b" } });

    bus.transport.emitTopicReset({
      daemon_instance_id: "d-fixture-1",
      reason: "slow consumer",
      topics: ["settings"],
    });
    expect([resets.length, removed.length]).toEqual([1, 0]);

    await unregister();
    await expect(client.request("nonexistent.method")).rejects.toBeInstanceOf(BusRpcError);

    const pendingBeforeDrop = client.request("slow.call");
    bus.transport.simulateDisconnect();
    await expect(pendingBeforeDrop).rejects.toThrow(/closed/);
  });

  test("routes launcher provider notifications, bounds query replies, and retires the lease", async () => {
    const errors: unknown[] = [];
    const bus = createMockBusFixture({
      onRequest: ({ params }) => {
        const { name, payload } = (params ?? {}) as {
          name?: string;
          payload?: { request_id?: number };
        };
        if (name === "launcher.register-provider") {
          return { result: { data: { provider_id: "provider-7" } } };
        }
        if (name === "launcher.provider-reply" && payload?.request_id === 8) {
          return { error: { code: "not_found", message: "launcher request is no longer pending" } };
        }
        return { result: {} };
      },
    });
    const client = new ZShellClient(bus.transport, { onError: (error) => errors.push(error) });
    const items = Array.from({ length: 50 }, (_, i) => ({ item_id: `${i}`, title: `Item ${i}` }));
    const unregister = await client.registerLauncherProvider("test/plugin:search", "?", {
      onQuery(input) {
        expect(input).toEqual({
          requestId: 8,
          queryId: 11,
          providerId: "provider-7",
          query: "stop",
          limit: 100,
        });
        return items;
      },
      onActivate(input) {
        if (input.requestId === 10) throw new Error("activation failed");
        expect(input).toEqual({
          requestId: 9,
          queryId: 11,
          providerId: "provider-7",
          itemId: "0",
          actionId: null,
          activationToken: "gesture",
        });
        return true;
      },
    });
    const emit = (method: string, params: Record<string, unknown>) =>
      bus.transport.emitRaw({
        jsonrpc: "2.0",
        method,
        params: { provider_id: "provider-7", query_id: 11, ...params },
      });
    emit("launcher.provider-query", { request_id: 1, provider_id: "foreign", query: "", limit: 1 });
    emit("launcher.provider-query", { request_id: 8, query: "stop", limit: 100 });
    emit("launcher.provider-activate", {
      request_id: 9,
      item_id: "0",
      action_id: null,
      activation_token: "gesture",
    });
    emit("launcher.provider-activate", { request_id: 10, item_id: "0", action_id: "run" });
    await Promise.resolve();
    await unregister();
    await unregister();
    emit("launcher.provider-query", { request_id: 12, query: "", limit: 1 });

    const calls = bus.transport.sentFrames.map(
      (f) => f.params as { name: string; payload: Record<string, unknown> },
    );
    expect(calls.filter((c) => c.name === "launcher.register-provider")).toEqual([
      {
        name: "launcher.register-provider",
        args: [],
        payload: { entry: "test/plugin:search", prefix: "?" },
      },
    ]);
    expect(calls.filter((c) => c.name === "launcher.unregister-provider")).toEqual([
      { name: "launcher.unregister-provider", args: [], payload: { provider_id: "provider-7" } },
    ]);
    const repliesById = new Map(
      calls
        .filter((c) => c.name === "launcher.provider-reply")
        .map((c) => [c.payload.request_id, c.payload]),
    );
    expect(repliesById.size).toBe(3);
    expect(repliesById.get(8)).toEqual({ request_id: 8, items: items.slice(0, 48) });
    expect(repliesById.get(9)).toEqual({ request_id: 9, activated: true });
    expect(repliesById.get(10)).toEqual({ request_id: 10, activated: false });
    expect(errors).toEqual([]);
    client.close();
  });

  test("keeps a rejected display power unregister retryable without dispatching to the retiring provider", async () => {
    let activeLease = 0,
      nextLease = 1,
      unregisterCalls = 0;
    const replies: unknown[] = [];
    const handled: string[] = [];
    const bus = createMockBusFixture({
      onRequest: ({ params }) => {
        const { name, payload } = (params ?? {}) as { name?: string; payload?: unknown };
        if (name === "host.display-power.register") {
          if (activeLease) return { error: { code: "already_exists", message: "lease held" } };
          return { result: { data: { lease_id: (activeLease = nextLease++) } } };
        }
        if (name === "host.display-power.unregister") {
          if (++unregisterCalls === 1) {
            return { error: { code: "resource_exhausted", message: "try again" } };
          }
          activeLease = 0;
        } else if (name === "host.display-power.reply") {
          replies.push(payload);
        }
        return { result: {} };
      },
    });
    const client = new ZShellClient(bus.transport);
    const emit = (lease_id: number) =>
      bus.transport.emitRaw({
        jsonrpc: "2.0",
        method: "host.display-power.dispatch",
        params: { request_id: lease_id, lease_id, mode: "on" },
      });
    try {
      const release = await client.registerDisplayPowerProvider("test/power", "digest", (mode) => {
        handled.push(mode);
      });
      const first = release();
      expect(release()).toBe(first);
      await expect(first).rejects.toMatchObject({ code: "resource_exhausted" });
      emit(1);
      expect(replies).toEqual([
        { request_id: 1, lease_id: 1, ok: false, error: "display power provider is retiring" },
      ]);
      expect(handled).toEqual([]);

      await release();
      await release();
      expect(unregisterCalls).toBe(2);
      await client.registerDisplayPowerProvider("test/power", "digest", (mode) => {
        handled.push(mode);
      });
      emit(2);
      await Promise.resolve();
      expect(handled).toEqual(["on"]);
      expect(replies.at(-1)).toEqual({ request_id: 2, lease_id: 2, ok: true });
    } finally {
      client.close();
    }
  });
});

describe("@z-shell/sdk (Live z-shelld dual-socket UDS + CLI + plugins)", () => {
  test("interoperates end-to-end with Rust z-shelld dual sockets, CLI, abrupt plugin disconnect, and theme-bridges", async () => {
    const { daemonBin, cliBin } = resolveDebugBinaries();
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-e2e-"));
    const runtimeDir = join(tempDir, "runtime");
    const publicSocket = join(runtimeDir, "bus.sock");
    const hostSocket = join(runtimeDir, "host.sock");

    // CLI parses usage errors BEFORE connecting (exit code 2 even with non-existent socket).
    expect((await runCli(cliBin, ["--socket", "/nonexistent.sock", "msg"])).exitCode).toBe(2);

    const daemon = Bun.spawn(
      [
        daemonBin,
        "--config-dir",
        join(tempDir, "config"),
        "--state-dir",
        join(tempDir, "state"),
        "--runtime-dir",
        runtimeDir,
        "--socket",
        publicSocket,
        "--host-socket",
        hostSocket,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    const clients: ZShellClient[] = [];
    let pluginTransport: Awaited<ReturnType<typeof connectUnixSocket>> | undefined;

    try {
      const deadline = Date.now() + 5000;
      while ((!existsSync(publicSocket) || !existsSync(hostSocket)) && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      expect(existsSync(publicSocket) && existsSync(hostSocket)).toBe(true);

      const connect = async (sock: string, name: string) => {
        const c = await ZShellClient.connect(await connectUnixSocket(sock), name);
        clients.push(c);
        return c;
      };
      const publicClient = await connect(publicSocket, "ts-e2e-public");
      expect(publicClient.helloInfo?.role).toBe("public");

      // Register plugin command under `plugin.*` and invoke via Rust `z-shell msg`; block public `quit`.
      await publicClient.registerCommand(
        "plugin.ts-smoke.echo",
        "Echo args",
        ({ args }) => ({ message: `ts-echo:${args.join(" ")}`, data: { count: args.length } }),
        "z-shell/ts-smoke",
      );
      expect(
        await runCli(cliBin, [
          "--socket",
          publicSocket,
          "msg",
          "plugin.ts-smoke.echo",
          "--",
          "hello",
          "--wayland",
        ]),
      ).toEqual({ exitCode: 0, stdout: "ts-echo:hello --wayland" });
      await expect(publicClient.invokeCommand("quit")).rejects.toMatchObject({
        code: "permission_denied",
      });

      // Abrupt plugin disconnect revokes inhibitor leases and removes plugin topics/commands.
      pluginTransport = await connectUnixSocket(publicSocket);
      const pluginClient = await ZShellClient.connect(pluginTransport, "inhibitor-stub");
      const observerClient = await connect(publicSocket, "observer");
      const hostClient = await connect(hostSocket, "host");

      const stubCtx = createPluginContext("acme/sleep-stub", pluginClient, {});
      let heldCookie: number | null = null;
      await Effect.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            yield* stubCtx.registerTopic("state", { active: false });
            yield* stubCtx.registerCommand("toggle", "Toggle stub inhibitor", ({ args }) =>
              Effect.gen(function* () {
                const wantOn = args[0] !== "off";
                if (wantOn && heldCookie === null) {
                  heldCookie = (yield* stubCtx.acquireInhibitor("sleep", "Stub inhibit")).cookie;
                } else if (!wantOn && heldCookie !== null) {
                  yield* stubCtx.releaseInhibitor(heldCookie);
                  heldCookie = null;
                }
                yield* stubCtx.publishTopic("state", { active: heldCookie !== null });
                return { data: { cookieHeld: heldCookie !== null } };
              }),
            );
          }),
          Scope.makeUnsafe("sequential"),
        ),
      );

      let latestInhibitors: InhibitorEntry[] = [];
      let waiter: { count: number; resolve: (list: InhibitorEntry[]) => void } | undefined;
      const waitInhibitors = (count: number) =>
        latestInhibitors.length === count
          ? Promise.resolve(latestInhibitors)
          : new Promise<InhibitorEntry[]>((resolve) => {
              waiter = { count, resolve };
            });

      const sub = await observerClient.subscribe<InhibitorEntry[]>("inhibitors", (update) => {
        latestInhibitors = update.data;
        if (waiter && update.data.length === waiter.count) {
          waiter.resolve(update.data);
          waiter = undefined;
        }
      });
      expect(sub.snapshot.data).toEqual([]);

      const activePromise = waitInhibitors(1);
      const toggle = await observerClient.invokeCommand("plugin.acme.sleep-stub.toggle", ["on"]);
      expect(toggle.data).toEqual({ cookieHeld: true });
      expect(await activePromise).toEqual([
        expect.objectContaining({
          scope: "sleep",
          owner: expect.objectContaining({ kind: "plugin", plugin_id: "acme/sleep-stub" }),
        }),
      ]);

      const clearedPromise = waitInhibitors(0);
      pluginTransport.close();
      expect(await clearedPromise).toEqual([]);
      expect(
        (await observerClient.listTopics()).some((e) => e.topic === "plugin.acme.sleep-stub.state"),
      ).toBe(false);

      // Live z-shelld `theme` schema ({ scheme, dark }) drives z-shell/theme-bridges + reapply.
      const shojiSent: ShojiWmThemeRequest[] = [];
      const zenFiles = new Map<string, string>();
      const themeBridges = createThemeBridgesPlugin(
        makeThemeBridgesHostLayer({
          sendShojiWmTheme: (_sock, payload) => Effect.sync(() => void shojiSent.push(payload)),
          readFile: (path) => Effect.sync(() => zenFiles.get(path) ?? null),
          writeFileAtomic: (path, content) => Effect.sync(() => void zenFiles.set(path, content)),
          removeFile: (path) => Effect.sync(() => void zenFiles.delete(path)),
        }),
      );
      const themeScope = Scope.makeUnsafe("sequential");
      await Effect.runPromise(
        Scope.provide(
          themeBridges.setup(
            createPluginContext("z-shell/theme-bridges", observerClient, THEME_BRIDGES_DEFAULTS, {
              enable_shojiwm: true,
              shojiwm_socket: "/run/user/1000/shojiwm.sock",
              enable_zen_browser: true,
              zen_chrome_dir: "/tmp/zen-live/chrome",
            }),
          ),
          themeScope,
        ),
      );
      expect(shojiSent[0]?.method).toBe("theme.set");
      expect(Object.keys(shojiSent[0]?.params.roles ?? {}).length).toBeGreaterThan(10);
      expect(zenFiles.get("/tmp/zen-live/chrome/userChrome.css")).toContain("--zen-primary-color:");

      const reapply = await hostClient.invokeCommand("plugin.z-shell.theme-bridges.reapply");
      expect(reapply.data as ThemeBridgesStatus).toMatchObject({
        shojiwm: { state: "applied" },
        zenBrowser: { state: "applied" },
      });
      await Effect.runPromise(Scope.close(themeScope, Exit.void));
      await sub.unsubscribe();

      // Privileged host channel shuts down cleanly via CLI --socket <hostSocket>.
      expect(await runCli(cliBin, ["--socket", hostSocket, "msg", "quit"])).toEqual({
        exitCode: 0,
        stdout: "shutting down",
      });
      for (const c of clients) c.close();
      expect(await daemon.exited).toBe(0);
    } finally {
      pluginTransport?.close();
      for (const c of clients) c.close();
      daemon.kill();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);
});
