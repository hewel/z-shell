import { afterEach, describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createEffect, createSignal, flush, renderShell } from "@hewel/zgui";
import type { HostServiceError, UnixSocketOptions } from "@hewel/zgui-services";
import type { createRoot as SolidCreateRoot } from "solid-js";
import {
  METHODS,
  type FixtureOptions,
  type FixtureResponder,
  type MediaRef,
  type TopicRemovedNotification,
  type TopicResetNotification,
  type TopicUpdate,
} from "../src/index.ts";
import {
  ShellLayerSurface,
  createFrameScheduler,
  createM3Spring,
  createPresence,
  createZguiSocketTransport,
  encodeFileUrlPath,
  getMountedShellLayerNamespaces,
  useBackgroundBlurMode,
  useDaemonMedia,
  useTopic,
  type BackgroundBlurMode,
  type ShellLayerNamespace,
} from "@z-shell/sdk/zgui";
import { createMockBusFixture } from "./mock-bus.ts";

const solidPath = import.meta.resolve("solid-js", import.meta.resolve("@hewel/zgui"));
if (/\/dist\/server(?:\.[^/]+)?\.js$/.test(solidPath)) {
  // Bun's default Solid build is for SSR and skips effect callbacks. Use the same
  // condition as zgui's native bundler, in isolation from the rest of the suite.
  test("zgui bridge under the reactive Solid build", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(`zgui tests exited ${exit}\n${stdout}${stderr}`);
  });
} else {
  // A static import from this workspace would load a second Solid instance.
  const { createRoot }: { createRoot: typeof SolidCreateRoot } = await import(solidPath);
  const roots = new Set<() => void>();
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

  function setGlobal(key: string, value: unknown): void {
    if (!savedGlobals.has(key))
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) Reflect.deleteProperty(globalThis, key);
    else Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  function trackRoot<T>(state: T, dispose: () => void) {
    const stop = () => {
      if (roots.delete(stop)) dispose();
    };
    roots.add(stop);
    return { state, dispose: stop };
  }

  const mount = <T>(setup: () => T) => createRoot((dispose) => trackRoot(setup(), dispose));
  function mountShell<T>(setup: () => T) {
    let state!: T;
    const dispose = renderShell(() => {
      state = setup();
      return null;
    });
    return trackRoot(state, dispose);
  }

  afterEach(() => {
    for (const stop of roots) stop();
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    savedGlobals.clear();
  });

  const settle = async () => {
    await setImmediate();
    flush();
  };

  test("ShellLayerSurface tracks mounted namespaces across mount, updates, and disposal", () => {
    let nextId = 1;
    setGlobal("__zguiShell", { openLayer: () => nextId++, updateLayer() {}, closeLayer() {} });
    const [name, setName] = createSignal("wallpaper");
    const [output, setOutput] = createSignal<string>();
    const [namespace, setNamespace] = createSignal<ShellLayerNamespace>("z-shell-wallpaper");
    const layer = mount(() =>
      ShellLayerSurface({
        get name() {
          return name();
        },
        get output() {
          return output();
        },
        get namespace() {
          return namespace();
        },
      }),
    );
    flush();
    expect(getMountedShellLayerNamespaces()).toEqual([
      { name: "wallpaper", output: null, namespace: "z-shell-wallpaper" },
    ]);
    flush(() => {
      setName("dock");
      setOutput("DP-2");
      setNamespace("z-shell-dock");
    });
    expect(getMountedShellLayerNamespaces()).toEqual([
      { name: "dock", output: "DP-2", namespace: "z-shell-dock" },
    ]);
    layer.dispose();
    expect(getMountedShellLayerNamespaces()).toEqual([]);
  });

  test("useBackgroundBlurMode subscribes to modern modes, falls back to legacy boolean hosts, and defaults to none", () => {
    const makeChannel = <T>(initial: T) => {
      let current = initial;
      const listeners = new Set<(v: T) => void>();
      let unsubs = 0;
      return {
        get: () => current,
        subscribe: (fn: (v: T) => void) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
            unsubs++;
          };
        },
        emit: (next: T) => {
          current = next;
          for (const fn of listeners) fn(next);
        },
        get unsubs() {
          return unsubs;
        },
      };
    };

    const modeCh = makeChannel<BackgroundBlurMode>("none");
    setGlobal("__zguiShell", {
      getBackgroundBlurMode: modeCh.get,
      subscribeBackgroundBlurMode: modeCh.subscribe,
    });
    const observed: BackgroundBlurMode[] = [];
    const modern = mountShell(() => {
      const mode = useBackgroundBlurMode();
      createEffect(mode, (v) => void observed.push(v));
      return mode;
    });
    flush();
    for (const next of ["region", "shape", "none"] as const) modeCh.emit(next);
    expect(observed).toEqual(["none", "region", "shape", "none"]);
    modern.dispose();
    expect(modeCh.unsubs).toBe(1);
    modeCh.emit("shape");
    expect(observed).toEqual(["none", "region", "shape", "none"]);

    const legacyCh = makeChannel(true);
    setGlobal("__zguiShell", {
      getBackgroundBlurSupported: legacyCh.get,
      subscribeBackgroundBlurSupported: legacyCh.subscribe,
    });
    const legacy = mountShell(() => useBackgroundBlurMode());
    flush();
    expect(legacy.state()).toBe("unknown");
    legacyCh.emit(false);
    expect(legacy.state()).toBe("none");
    legacy.dispose();
    expect(legacyCh.unsubs).toBe(1);

    setGlobal("__zguiShell", undefined);
    const missing = mount(() => useBackgroundBlurMode());
    flush();
    expect(missing.state()).toBe("none");
    missing.dispose();
  });

  async function connectFixture(respond: FixtureResponder, options?: FixtureOptions) {
    const bus = createMockBusFixture({
      ...options,
      hello: { daemon_instance_id: "daemon-a", role: "privileged_host" },
      onRequest: (request) => (request.method === METHODS.BUS_HELLO ? undefined : respond(request)),
    });
    return { fixture: bus.transport, client: await bus.connect() };
  }

  function mockSocket() {
    const sent: string[] = [];
    const connections: { path: string; options: UnixSocketOptions }[] = [];
    let closeCalls = 0;
    setGlobal("__zguiServices", {
      connectUnixSocket(path: string, options: UnixSocketOptions) {
        connections.push({ path, options });
        return {
          send: (line: string) => void sent.push(line),
          close() {
            closeCalls++;
            options.onClose?.(null);
          },
        };
      },
    });
    return {
      connections,
      sent,
      get closeCalls() {
        return closeCalls;
      },
    };
  }

  describe("createZguiSocketTransport", () => {
    test("uses host line framing, strips one line ending, and unsubscribes line listeners", () => {
      const socket = mockSocket();
      const bus = createZguiSocketTransport("/tmp/bus.sock");
      const conn = socket.connections[0];
      expect([conn?.path, conn?.options.framing]).toEqual(["/tmp/bus.sock", "line"]);
      bus.sendLine('{"a":1}');
      bus.sendLine('{"b":2}\n');
      bus.sendLine('{"c":3}\r\n');
      for (const bad of ["a\nb", "a\rb", "a\r", "a\n\n", "a\r\r\n"]) {
        expect(() => bus.sendLine(bad)).toThrow(/single line/);
      }
      expect(socket.sent).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);

      const received: string[] = [];
      const off = bus.onLine((line) => received.push(line));
      conn?.options.onMessage('{"reply":1}');
      off();
      conn?.options.onMessage('{"reply":2}');
      expect(received).toEqual(['{"reply":1}']);
      bus.close();
    });

    test("isolates peer-close observers, retires transport, and closes socket once across close and disposal", () => {
      const peerSocket = mockSocket();
      const order: unknown[] = [];
      const peerBus = createZguiSocketTransport("/tmp/bus.sock", {
        onError(error) {
          order.push(error);
          throw new Error("observer failure");
        },
      });
      peerBus.onLine((line) => order.push(line));
      peerBus.onClose(() => {
        throw new Error("close observer failure");
      });
      peerBus.onClose(() => order.push("closed"));
      peerBus.onClose(() => order.push("unsubscribed"))();
      const error: HostServiceError = Object.assign(new Error("peer failed"), { code: "E_SOCKET" });
      const host = peerSocket.connections[0]?.options;
      host?.onClose?.(error);
      host?.onClose?.(error);
      host?.onMessage("late");
      expect(order).toEqual([error, "closed"]);
      expect(() => peerBus.sendLine("late")).toThrow(/closed/);
      peerBus.close();
      expect(peerSocket.closeCalls).toBe(0);

      const ownedSocket = mockSocket();
      const { state: ownedBus, dispose } = mount(() => createZguiSocketTransport("/tmp/bus.sock"));
      const events: string[] = [];
      ownedBus.onClose(() => events.push("closed"));
      ownedBus.onLine((line) => events.push(line));
      ownedBus.close();
      ownedBus.close();
      dispose();
      ownedSocket.connections[0]?.options.onMessage("late");
      expect([ownedSocket.closeCalls, events]).toEqual([1, []]);
      expect(() => ownedBus.sendLine("late")).toThrow(/closed/);
    });
  });

  test("file URLs escape reserved bytes, controls, and Unicode without changing separators", () => {
    expect(encodeFileUrlPath("/tmp//a b/%2F?#\r\n\x00\x7f/犬.png")).toBe(
      "file:///tmp//a%20b/%252F%3F%23%0D%0A%00%7F/%E7%8A%AC.png",
    );
    expect(encodeFileUrlPath("/")).toBe("file:///");
  });

  const topicIds = { daemon_instance_id: "daemon-a", topic_instance_id: 10, topic: "settings" };
  const snapshot = { ...topicIds, revision: 2, data: "snapshot" };
  const topicResponder: FixtureResponder = ({ method }) => {
    if (method === METHODS.TOPIC_SUBSCRIBE) return { result: snapshot };
    if (method === METHODS.TOPIC_UNSUBSCRIBE) return { result: {} };
    throw new Error(`unexpected method ${method}`);
  };

  describe("useTopic", () => {
    test("handles rejected subscription, snapshot, baseline/live updates, reset, and removal", async () => {
      let current = snapshot;
      const { fixture, client } = await connectFixture((req) => {
        if (
          req.method === METHODS.TOPIC_SUBSCRIBE &&
          (req.params as { topic?: string } | undefined)?.topic === "missing"
        ) {
          return { error: { code: "not_found", message: "unknown topic" } };
        }
        return req.method === METHODS.TOPIC_SUBSCRIBE ? { result: current } : topicResponder(req);
      });
      const live: TopicUpdate<string>[] = [];
      const baseline: TopicUpdate<string>[] = [];
      const resets: TopicResetNotification[] = [];
      const removals: TopicRemovedNotification[] = [];
      const errors: unknown[] = [];
      const [topic, setTopic] = createSignal<string | undefined>(undefined);
      const { state } = mount(() =>
        useTopic(client, topic, {
          initialData: "seed",
          onLiveUpdate: (u) => live.push(u),
          onBaselineUpdate: (u) => baseline.push(u),
          onReset: (e) => resets.push(e),
          onRemoved: (e) => removals.push(e),
          onError: (e) => errors.push(e),
        }),
      );
      flush();
      expect([state.status(), state.data()]).toEqual(["idle", "seed"]);

      flush(() => setTopic("missing"));
      await settle();
      expect([state.status(), errors]).toEqual(["error", [state.error()]]);
      expect(state.error()).toMatchObject({ code: "not_found" });

      flush(() => setTopic("settings"));
      expect(state.status()).toBe("loading");
      await settle();
      expect([
        state.status(),
        state.error(),
        state.data(),
        state.revision(),
        state.sourceBaseline(),
      ]).toEqual(["ready", undefined, "snapshot", 2, false]);

      const base = { ...topicIds, revision: 3, source_baseline: true, data: "baseline" };
      const update = { ...topicIds, revision: 4, source_baseline: false, data: "live" };
      flush(() => fixture.emitTopicUpdate(base));
      expect([state.data(), state.revision(), state.sourceBaseline()]).toEqual([
        "baseline",
        3,
        true,
      ]);
      flush(() => fixture.emitTopicUpdate(update));
      expect([state.data(), state.revision(), state.sourceBaseline()]).toEqual(["live", 4, false]);
      expect([live, baseline]).toEqual([[update], [base]]);

      current = { ...topicIds, revision: 6, data: "resubscribed" };
      const reset = {
        daemon_instance_id: "daemon-a",
        reason: "slow consumer",
        topics: ["settings"],
      };
      flush(() => fixture.emitTopicReset(reset));
      expect(resets).toEqual([reset]);
      await settle();
      expect([state.status(), state.data(), state.revision()]).toEqual([
        "ready",
        "resubscribed",
        6,
      ]);
      const afterReset = { ...update, revision: 7 };
      flush(() => fixture.emitTopicUpdate(afterReset));
      expect(live).toEqual([update, afterReset]);

      flush(() => fixture.emitTopicRemoved(topicIds));
      expect(removals).toEqual([topicIds]);
      expect([state.status(), state.data()]).toEqual(["removed", "seed"]);
    });

    test("retains the snapshot on removal even when the removal arrives as it settles", async () => {
      const { client, fixture } = await connectFixture(topicResponder);
      const { state } = mount(() =>
        useTopic<string>(client, "settings", { resetOnRemoved: false }),
      );
      flush();
      await Promise.resolve();
      fixture.emitTopicRemoved(topicIds);
      await settle();
      expect([state.status(), state.data(), state.revision()]).toEqual(["removed", "snapshot", 2]);
    });

    test("does not overwrite a live update delivered as the snapshot settles", async () => {
      const { client, fixture } = await connectFixture(topicResponder);
      const { state } = mount(() => useTopic<string>(client, "settings"));
      flush();
      await Promise.resolve();
      fixture.emitTopicUpdate({ ...topicIds, revision: 3, source_baseline: false, data: "newer" });
      await settle();
      expect([state.data(), state.revision()]).toEqual(["newer", 3]);
    });

    test("unsubscribes an in-flight subscription on late completion after disposal", async () => {
      const { client, fixture } = await connectFixture(topicResponder, { asyncDispatch: true });
      const updates: TopicUpdate<string>[] = [];
      const { dispose } = mount(() =>
        useTopic(client, "settings", { onLiveUpdate: (u: TopicUpdate<string>) => updates.push(u) }),
      );
      flush();
      dispose();
      await settle();
      expect(fixture.sentFrames.at(-1)).toMatchObject({
        method: METHODS.TOPIC_UNSUBSCRIBE,
        params: { topic: "settings" },
      });
      fixture.emitTopicUpdate({ ...topicIds, revision: 3, source_baseline: false, data: "late" });
      expect(updates).toEqual([]);
    });

    test("retires the pending subscription before a replacement subscribes to the same topic", async () => {
      const { client, fixture } = await connectFixture(topicResponder, { asyncDispatch: true });
      const [topic, setTopic] = createSignal<string | null>("settings");
      const { state } = mount(() => useTopic<string>(client, topic));
      flush();
      flush(() => setTopic(null));
      expect(state.status()).toBe("idle");
      flush(() => setTopic("settings"));
      await settle();
      expect(fixture.sentFrames.slice(1).map(({ method }) => method)).toEqual([
        METHODS.TOPIC_SUBSCRIBE,
        METHODS.TOPIC_UNSUBSCRIBE,
        METHODS.TOPIC_SUBSCRIBE,
      ]);
      expect([state.status(), state.data()]).toEqual(["ready", "snapshot"]);
    });
  });

  const fetchCommand = "notifications.fetch-blob";
  const runtimeFile = {
    kind: "runtime_path",
    path: "/tmp/icon #1.png",
    mime: "image/png",
    revision: 1,
  } as const;
  const blob = { kind: "blob_handle", token: "first", mime: "image/png", byte_len: 3 } as const;

  function mockImages() {
    const registered: Uint8Array[] = [];
    const released: string[] = [];
    setGlobal("__zguiServices", {
      registerImageBytes(bytes: Uint8Array) {
        registered.push(bytes);
        const src = `zgui-blob://${registered.length}`;
        return { src, release: () => void released.push(src) };
      },
    });
    return { registered, released };
  }

  describe("useDaemonMedia", () => {
    test("publishes runtime paths without a host client and refreshes the same path on revision change", () => {
      const [path, setPath] = createSignal<string>(runtimeFile.path);
      const [revision, setRevision] = createSignal(1);
      const observed: (string | undefined)[] = [];
      const { state } = mount(() => {
        const media = useDaemonMedia(
          null,
          () => ({ ...runtimeFile, path: path(), revision: revision() }),
          { fetchCommand },
        );
        createEffect(
          () => ({ src: media.src() }),
          ({ src }) => void observed.push(src),
        );
        return media;
      });
      flush();
      expect([state.src(), state.loading()]).toEqual(["file:///tmp/icon%20%231.png", false]);
      const before = observed.length;
      flush(() => setRevision(2));
      expect(observed.slice(before)).toEqual(["file:///tmp/icon%20%231.png"]);
      flush(() => setPath("/tmp/other.png"));
      expect(state.src()).toBe("file:///tmp/other.png");
    });

    test("fetches blob bytes and releases handles on both swap and disposal", async () => {
      const images = mockImages();
      const { client, fixture } = await connectFixture(() => ({
        result: { data: { bytes: [0, 27, 255] } },
      }));
      const [ref, setRef] = createSignal<MediaRef | null>(blob);
      const { state, dispose } = mount(() => useDaemonMedia(client, ref, { fetchCommand }));
      flush();
      expect(state.loading()).toBe(true);
      await settle();
      expect(fixture.sentFrames.at(-1)).toMatchObject({
        method: METHODS.COMMAND_INVOKE,
        params: { name: fetchCommand, args: [], payload: { token: "first" } },
      });
      expect(images.registered).toEqual([new Uint8Array([0, 27, 255])]);
      expect([state.src(), state.loading(), state.error()]).toEqual([
        "zgui-blob://1",
        false,
        undefined,
      ]);

      flush(() => setRef(runtimeFile));
      expect([images.released, state.src()]).toEqual([
        ["zgui-blob://1"],
        "file:///tmp/icon%20%231.png",
      ]);
      flush(() => setRef(null));
      expect([state.src(), state.loading()]).toEqual([undefined, false]);
      flush(() => setRef({ ...blob, token: "second" }));
      await settle();
      expect(state.src()).toBe("zgui-blob://2");
      dispose();
      expect(images.released).toEqual(["zgui-blob://1", "zgui-blob://2"]);
    });

    test("never registers bytes when a fetch is superseded or disposed mid-fetch", async () => {
      const images = mockImages();
      const { client } = await connectFixture(
        ({ params }) => ({
          result: {
            data: {
              bytes:
                (params as { payload?: { token?: string } }).payload?.token === "first"
                  ? [1, 2, 3]
                  : [4, 5, 6],
            },
          },
        }),
        { asyncDispatch: true },
      );
      const [ref, setRef] = createSignal<MediaRef>(blob);
      const superseded = mount(() => useDaemonMedia(client, ref, { fetchCommand }));
      flush();
      flush(() => setRef({ ...blob, token: "second" }));
      await settle();
      expect(images.registered).toEqual([new Uint8Array([4, 5, 6])]);
      expect(superseded.state.src()).toBe("zgui-blob://1");

      const disposed = mount(() => useDaemonMedia(client, blob, { fetchCommand }));
      flush();
      disposed.dispose();
      await settle();
      expect(images.registered).toEqual([new Uint8Array([4, 5, 6])]);
    });

    test.each([undefined, [], ["2"], [256], [1.5], [-1]].map((bytes) => ({ bytes })))(
      "rejects malformed blob bytes: %j",
      async (data) => {
        const images = mockImages();
        const { client } = await connectFixture(() => ({ result: { data } }));
        const errors: unknown[] = [];
        const { state } = mount(() =>
          useDaemonMedia(client, blob, { fetchCommand, onError: (e) => errors.push(e) }),
        );
        await settle();
        expect([state.src(), state.loading(), errors]).toEqual([undefined, false, [state.error()]]);
        expect(state.error()).toBeInstanceOf(TypeError);
        expect(images.registered).toEqual([]);
      },
    );
  });

  describe("motion runtime (createM3Spring, createPresence & createFrameScheduler)", () => {
    function setupMotionHost() {
      let clock = 0;
      let nextFrameId = 1;
      const frames = new Map<number, (ts: number) => void>();
      setGlobal("performance", { now: () => clock });
      setGlobal("__zgui", {
        getReducedMotion: () => false,
        subscribeReducedMotion: () => () => {},
      });
      setGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      });
      setGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
      return (count: number, dtMs = 16) => {
        for (let i = 0; i < count; i++) {
          clock += dtMs;
          const batch = [...frames.values()];
          frames.clear();
          for (const cb of batch) cb(clock);
          flush();
        }
      };
    }

    test("createM3Spring snaps spatial roles immediately under reduced motion while effects roles still fade", () => {
      const stepFrames = setupMotionHost();
      const [target, setTarget] = createSignal(1);
      const [scheme, setScheme] = createSignal<"standard" | "reduced">("standard");
      const { state } = mount(() => ({
        spatial: createM3Spring(target, "defaultSpatial", { initial: 1, scheme }),
        effects: createM3Spring(target, "fastEffects", { initial: 1, scheme }),
      }));
      flush();
      flush(() => setScheme("reduced"));
      flush(() => setTarget(0));
      expect([state.spatial(), state.spatial.settled()]).toEqual([0, true]);

      stepFrames(1);
      expect(state.effects()).toBeGreaterThan(0);
      expect(state.effects()).toBeLessThan(1);
      stepFrames(25);
      expect([state.effects(), state.effects.settled()]).toEqual([0, true]);
    });

    test("createPresence mounts on show, animates fastEffects exit to unmount, and honors dismissInstant/instantExit", () => {
      const stepFrames = setupMotionHost();
      const [visible, setVisible] = createSignal(false);
      const [instant, setInstant] = createSignal(false);
      const { state } = mount(() =>
        createPresence(visible, {
          scheme: () => "standard",
          enterRole: "defaultSpatial",
          exitRole: "fastEffects",
          instantExit: instant,
        }),
      );
      flush();
      expect(state.mounted()).toBe(false);

      flush(() => setVisible(true));
      expect(state.mounted()).toBe(true);
      stepFrames(40);
      expect(state.opacity()).toBe(1);

      flush(() => setVisible(false));
      expect(state.mounted()).toBe(true);
      stepFrames(2);
      expect(state.opacity()).toBeLessThan(1);
      expect(state.opacity()).toBeGreaterThan(0);
      stepFrames(20);
      expect([state.mounted(), state.opacity()]).toEqual([false, 0]);

      flush(() => setVisible(true));
      stepFrames(5);
      flush(() => setVisible(false));
      state.dismissInstant();
      flush();
      expect(state.mounted()).toBe(false);

      flush(() => setVisible(true));
      stepFrames(5);
      flush(() => {
        setInstant(true);
        setVisible(false);
      });
      expect(state.mounted()).toBe(false);

      // Same-tick dismissInstant + reopen must keep the surface mounted and visible.
      flush(() => {
        setInstant(false);
        setVisible(true);
      });
      stepFrames(10);
      state.dismissInstant();
      setVisible(false);
      setVisible(true);
      flush();
      expect(state.mounted()).toBe(true);
      expect(state.opacity()).toBeGreaterThan(0.5);
    });

    test("createFrameScheduler runs one frame callback for multiple tickers and stops at zero idle CPU", () => {
      let clock = 0,
        nextId = 1,
        requestCalls = 0,
        cancelCalls = 0;
      const pending = new Map<number, (ts: number) => void>();
      const scheduler = createFrameScheduler({
        now: () => clock,
        requestFrame: (cb) => {
          requestCalls++;
          const id = nextId++;
          pending.set(id, cb);
          return id;
        },
        cancelFrame: (id) => {
          cancelCalls++;
          pending.delete(id);
        },
      });
      const tickFrame = (dtMs: number) => {
        clock += dtMs;
        const batch = [...pending.values()];
        pending.clear();
        for (const cb of batch) cb(clock);
      };

      let ticksA = 0,
        ticksB = 0;
      scheduler.register(() => ++ticksA < 2);
      scheduler.register(() => ++ticksB < 3);
      expect([scheduler.activeCount(), requestCalls]).toEqual([2, 1]);
      tickFrame(16);
      expect([scheduler.activeCount(), requestCalls]).toEqual([2, 2]);
      tickFrame(16);
      expect([scheduler.activeCount(), requestCalls]).toEqual([1, 3]);
      tickFrame(16);
      expect([scheduler.activeCount(), pending.size, requestCalls]).toEqual([0, 0, 3]);

      const unsub = scheduler.register(() => true);
      expect(requestCalls).toBe(4);
      unsub();
      expect([cancelCalls, scheduler.activeCount()]).toEqual([1, 0]);
    });
  });
}
