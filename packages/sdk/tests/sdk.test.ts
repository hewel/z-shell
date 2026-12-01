import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BusRpcError,
  FixtureTransport,
  METHODS,
  PROTOCOL_VERSION,
  ZShellClient,
  parseServerFrame,
  type TopicRemovedNotification,
  type TopicResetNotification,
  type TopicUpdate,
} from "../src/index.ts";
import { connectUnixSocket } from "../src/bun-transport.ts";

describe("@z-shell/sdk (protocol vectors & FixtureTransport)", () => {
  test("validates shared cross-language server frame vectors identically to Rust", () => {
    const vectorPath = resolve(import.meta.dir, "../../../schemas/protocol-vectors.json");
    const vectors = JSON.parse(readFileSync(vectorPath, "utf8")) as {
      valid_server_frames: string[];
      invalid_server_frames: string[];
    };

    for (const line of vectors.valid_server_frames) {
      expect(parseServerFrame(line)).not.toBeNull();
    }
    for (const line of vectors.invalid_server_frames) {
      expect(parseServerFrame(line)).toBeNull();
    }
  });

  test("isolates listener errors, guards monotonic revisions, prevents duplicate command clobber, and handles reset/removed", async () => {
    const reportedErrors: unknown[] = [];
    const fixture = new FixtureTransport(
      (req) => {
        switch (req.method) {
          case METHODS.BUS_HELLO:
            return {
              result: {
                protocol_version: PROTOCOL_VERSION,
                daemon_version: "0.1.0-fixture",
                daemon_instance_id: "d-fixture-1",
                client_id: 42,
                role: "public",
                media_dir: "/tmp/z-shell-media",
              },
            };
          case METHODS.TOPIC_SUBSCRIBE:
            return {
              result: {
                daemon_instance_id: "d-fixture-1",
                topic_instance_id: 10,
                topic: "settings",
                revision: 2,
                data: { general: { offline_mode: false } },
              },
            };
          case METHODS.TOPIC_UNSUBSCRIBE:
            return { result: { unsubscribed: "settings" } };
          case METHODS.COMMAND_REGISTER:
            return { result: { registered: true } };
          case METHODS.COMMAND_REPLY:
            return { result: { accepted: true } };
          case METHODS.COMMAND_UNREGISTER:
            return { result: { unregistered: "plugin.demo.ping" } };
          default:
            return { error: { code: "method_not_found", message: `unknown ${req.method}` } };
        }
      },
      { asyncDispatch: true },
    );

    const client = await ZShellClient.connect(fixture, "fixture-test", {
      onError: (err) => reportedErrors.push(err),
    });
    expect(client.helloInfo?.daemon_instance_id).toBe("d-fixture-1");
    expect(client.helloInfo?.role).toBe("public");

    const received: TopicUpdate[] = [];
    const resets: TopicResetNotification[] = [];
    const removed: TopicRemovedNotification[] = [];

    // First listener throws; sibling listener must still receive every valid monotonic update.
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

    // Stale revision <= 2 must be ignored defensively.
    fixture.emitTopicUpdate({
      daemon_instance_id: "d-fixture-1",
      topic_instance_id: 10,
      topic: "settings",
      revision: 2,
      source_baseline: false,
      data: { stale: true },
    });
    expect(received).toHaveLength(0);

    // Valid revision 3 delivers to sibling listener even though listener 1 threw.
    fixture.emitTopicUpdate({
      daemon_instance_id: "d-fixture-1",
      topic_instance_id: 10,
      topic: "settings",
      revision: 3,
      source_baseline: false,
      data: { general: { offline_mode: true } },
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.revision).toBe(3);
    expect(reportedErrors).toHaveLength(1);

    // Duplicate local command registration rejects locally without overwriting active handler.
    const unregister = await client.registerCommand(
      "plugin.demo.ping",
      "Ping test",
      ({ args }) => ({ message: `pong:${args.join(",")}` }),
    );
    await expect(
      client.registerCommand("plugin.demo.ping", "Duplicate", () => ({ message: "clobbered" })),
    ).rejects.toThrow(/already registered/);

    fixture.emitCommandDispatch({
      call_id: 99,
      name: "plugin.demo.ping",
      args: ["a", "b"],
    });
    await Bun.sleep(10);

    const replyFrame = fixture.sentFrames.find((f) => f.method === METHODS.COMMAND_REPLY);
    expect(replyFrame?.params).toEqual({
      call_id: 99,
      result: { message: "pong:a,b" },
    });

    // Topic reset notifies subscriber cleanly.
    fixture.emitTopicReset({
      daemon_instance_id: "d-fixture-1",
      reason: "slow consumer",
      topics: ["settings"],
    });
    expect(resets).toHaveLength(1);
    expect(removed).toHaveLength(0);

    await unregister();
    await expect(client.request("nonexistent.method")).rejects.toBeInstanceOf(BusRpcError);

    // Abrupt disconnect rejects pending requests cleanly.
    const pendingBeforeDrop = client.request("slow.call");
    fixture.simulateDisconnect();
    await expect(pendingBeforeDrop).rejects.toThrow(/closed/);
  });

  test("routes launcher provider notifications, bounds query replies, and retires the lease", async () => {
    const errors: unknown[] = [];
    const transport = new FixtureTransport(({ params }) => {
      const { name, payload } = params as { name: string; payload: { request_id?: number } };
      if (name === "launcher.register-provider")
        return { result: { data: { provider_id: "provider-7" } } };
      if (name === "launcher.provider-reply" && payload.request_id === 8) {
        return { error: { code: "not_found", message: "launcher request is no longer pending" } };
      }
      return { result: {} };
    });
    const client = new ZShellClient(transport, { onError: (error) => errors.push(error) });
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
      transport.emitRaw({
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
    expect(transport.sentFrames.map((frame) => frame.params)).toEqual([
      {
        name: "launcher.register-provider",
        args: [],
        payload: { entry: "test/plugin:search", prefix: "?" },
      },
      { name: "launcher.provider-reply", args: [], payload: { request_id: 10, activated: false } },
      {
        name: "launcher.provider-reply",
        args: [],
        payload: { request_id: 8, items: items.slice(0, 48) },
      },
      { name: "launcher.provider-reply", args: [], payload: { request_id: 9, activated: true } },
      { name: "launcher.unregister-provider", args: [], payload: { provider_id: "provider-7" } },
    ]);
    expect(errors).toEqual([]);
    client.close();
  });

  test("keeps a rejected display power unregister retryable without dispatching to the retiring provider", async () => {
    let activeLease = 0;
    let nextLease = 1;
    let unregisterCalls = 0;
    const replies: unknown[] = [];
    const handled: string[] = [];
    const transport = new FixtureTransport(({ params }) => {
      const { name, payload } = params as { name: string; payload: unknown };
      if (name === "host.display-power.register") {
        if (activeLease) return { error: { code: "already_exists", message: "lease held" } };
        activeLease = nextLease++;
        return { result: { data: { lease_id: activeLease } } };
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
    });
    const client = new ZShellClient(transport);
    const emit = (lease_id: number) =>
      transport.emitRaw({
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

describe("@z-shell/sdk (Live z-shelld dual-socket UDS + z-shell CLI)", () => {
  test("interoperates end-to-end with Rust z-shelld public/host sockets and hardened z-shell CLI", async () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const tempDir = mkdtempSync(join(tmpdir(), "z-shell-e2e-"));
    const publicSocket = join(tempDir, "runtime", "bus.sock");
    const hostSocket = join(tempDir, "runtime", "host.sock");

    const build = Bun.spawnSync(["cargo", "build", "--bins"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);

    const meta = Bun.spawnSync(["cargo", "metadata", "--format-version", "1", "--no-deps"], {
      cwd: repoRoot,
      stdout: "pipe",
    });
    const targetDir = (JSON.parse(meta.stdout.toString()) as { target_directory: string })
      .target_directory;
    const daemonBin = join(targetDir, "debug", "z-shelld");
    const cliBin = join(targetDir, "debug", "z-shell");

    // Verify CLI parses usage errors BEFORE connecting (exit code 2 even with non-existent socket).
    const badUsage = Bun.spawn([cliBin, "--socket", "/nonexistent.sock", "msg"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await badUsage.exited).toBe(2);

    const daemon = Bun.spawn(
      [
        daemonBin,
        "--config-dir",
        join(tempDir, "config"),
        "--state-dir",
        join(tempDir, "state"),
        "--runtime-dir",
        join(tempDir, "runtime"),
        "--socket",
        publicSocket,
        "--host-socket",
        hostSocket,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );

    try {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if ((await Bun.file(publicSocket).exists()) && (await Bun.file(hostSocket).exists())) break;
        await Bun.sleep(20);
      }

      const publicTransport = await connectUnixSocket(publicSocket);
      const publicClient = await ZShellClient.connect(publicTransport, "ts-e2e-public");
      expect(publicClient.helloInfo?.role).toBe("public");

      // Register plugin command under `plugin.*` namespace and invoke via Rust `z-shell msg`.
      await publicClient.registerCommand(
        "plugin.ts-smoke.echo",
        "Echo args from TS SDK",
        ({ args }) => ({
          message: `ts-echo:${args.join(" ")}`,
          data: { count: args.length },
        }),
        "z-shell/ts-smoke",
      );

      const cli = Bun.spawn(
        [
          cliBin,
          "--socket",
          publicSocket,
          "msg",
          "plugin.ts-smoke.echo",
          "--",
          "hello",
          "--wayland",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await cli.exited).toBe(0);
      expect((await new Response(cli.stdout).text()).trim()).toBe("ts-echo:hello --wayland");

      // Public client cannot call `quit` (permission_denied).
      await expect(publicClient.invokeCommand("quit")).rejects.toMatchObject({
        code: "permission_denied",
      });

      // Privileged host channel CAN shut down cleanly via CLI --socket <hostSocket>.
      const quitCli = Bun.spawn([cliBin, "--socket", hostSocket, "msg", "quit"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await quitCli.exited).toBe(0);
      expect((await new Response(quitCli.stdout).text()).trim()).toBe("shutting down");

      publicClient.close();
      expect(await daemon.exited).toBe(0);
    } finally {
      daemon.kill();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000); // Includes graceful teardown of live desktop integrations after the quit reply.
});
