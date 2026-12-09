import { expect, test } from "bun:test";
import { createEffect, flush } from "@hewel/zgui";
import { mountOwned } from "@hewel/zgui/renderer";
import type { UnixSocketOptions } from "@hewel/zgui-services";
import { isDaemonMediaClient } from "@z-shell/sdk/zgui";
import { createShellStore, type ShellStore } from "../src/store.ts";

const solid = import.meta.resolve("solid-js", import.meta.resolve("@hewel/zgui"));
if (/\/dist\/server(?:\.[^/]+)?\.js$/.test(solid)) {
  // Match the native bundle's reactive build without changing conditions for other tests.
  test("shell store connection under the reactive Solid build", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, stdout + stderr).toBe(0);
  });
} else {
  test("host socket retries its first failure and is ready only after registration", async () => {
    const shell = Object.getOwnPropertyDescriptor(globalThis, "__zguiShell");
    const services = Object.getOwnPropertyDescriptor(globalThis, "__zguiServices");
    const registration = Promise.withResolvers<() => void>();
    const ready = Promise.withResolvers<void>();
    const commands: unknown[] = [];
    let attempts = 0;
    Object.defineProperty(globalThis, "__zguiShell", {
      configurable: true,
      value: {
        subscribeMonitors: () => () => {},
        getSessionGeneration: () => 3,
      },
    });
    Object.defineProperty(globalThis, "__zguiServices", {
      configurable: true,
      value: {
        getResolvedCapabilities: () => ({ unixSockets: ["/z-shell-test/host-wayland-1.sock"] }),
        onControlMessage: () => () => {},
        connectUnixSocket(_path: string, options: UnixSocketOptions) {
          if (++attempts === 1) throw new Error("socket not ready");
          return {
            send(line: string) {
              const request = JSON.parse(line);
              const reply = (result: unknown) =>
                options.onMessage(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
              if (request.method === "bus.hello") {
                queueMicrotask(() =>
                  reply({
                    protocol_version: 1,
                    daemon_version: "test",
                    daemon_instance_id: "daemon-recovered",
                    client_id: 2,
                    role: "privileged_host",
                    media_dir: "/z-shell-test/media",
                  }),
                );
              } else {
                commands.push(request.params);
                registration.resolve(() => reply({}));
              }
            },
            close() {
              options.onClose?.(null);
            },
          };
        },
      },
    });
    let dispose: (() => void) | undefined;
    try {
      let store!: ShellStore;
      dispose = mountOwned(() => {
        store = createShellStore();
        createEffect(store.hostStatus, (status) => {
          if (status === "ready") ready.resolve();
        });
      });
      const reply = await registration.promise;
      expect(store.hostClient()).toBeUndefined();
      expect(attempts).toBe(2);
      expect(commands).toEqual([
        { name: "host.session-register", args: [], payload: { ui_session_generation: 3 } },
      ]);
      reply();
      await ready.promise;
      expect(store.hostHello()?.daemon_instance_id).toBe("daemon-recovered");
    } finally {
      dispose?.();
      if (shell) Object.defineProperty(globalThis, "__zguiShell", shell);
      else Reflect.deleteProperty(globalThis, "__zguiShell");
      if (services) Object.defineProperty(globalThis, "__zguiServices", services);
      else Reflect.deleteProperty(globalThis, "__zguiServices");
    }
  });

  test("non-disconnect host frame errors report lastError without dropping hostStatus from ready", async () => {
    const shell = Object.getOwnPropertyDescriptor(globalThis, "__zguiShell");
    const services = Object.getOwnPropertyDescriptor(globalThis, "__zguiServices");
    const ready = Promise.withResolvers<void>();
    let emitLine: ((line: string) => void) | undefined;
    Object.defineProperty(globalThis, "__zguiShell", {
      configurable: true,
      value: {
        subscribeMonitors: () => () => {},
        getSessionGeneration: () => 4,
      },
    });
    Object.defineProperty(globalThis, "__zguiServices", {
      configurable: true,
      value: {
        getResolvedCapabilities: () => ({ unixSockets: ["/z-shell-test/host-wayland-1.sock"] }),
        onControlMessage: () => () => {},
        connectUnixSocket(_path: string, options: UnixSocketOptions) {
          emitLine = options.onMessage;
          return {
            send(line: string) {
              const request = JSON.parse(line);
              const reply = (result: unknown) =>
                options.onMessage(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
              queueMicrotask(() => {
                if (request.method === "bus.hello") {
                  reply({
                    protocol_version: 1,
                    daemon_version: "test",
                    daemon_instance_id: "daemon-1",
                    client_id: 2,
                    role: "privileged_host",
                    media_dir: "/z-shell-test/media",
                  });
                } else {
                  reply({});
                }
              });
            },
            close() {
              options.onClose?.(null);
            },
          };
        },
      },
    });
    let dispose: (() => void) | undefined;
    try {
      let store!: ShellStore;
      dispose = mountOwned(() => {
        store = createShellStore();
        createEffect(store.hostStatus, (status) => {
          if (status === "ready") ready.resolve();
        });
      });
      await ready.promise;
      expect(store.hostStatus()).toBe("ready");

      flush(() => emitLine?.("not-valid-json"));
      expect(store.lastError()).toBe("received malformed bus frame");
      expect(store.hostStatus()).toBe("ready");
      expect(store.hostClient()).toBeDefined();
    } finally {
      dispose?.();
      if (shell) Object.defineProperty(globalThis, "__zguiShell", shell);
      else Reflect.deleteProperty(globalThis, "__zguiShell");
      if (services) Object.defineProperty(globalThis, "__zguiServices", services);
      else Reflect.deleteProperty(globalThis, "__zguiServices");
    }
  });

  test("rapid post-registration disconnects back off instead of looping at 100ms", async () => {
    const shell = Object.getOwnPropertyDescriptor(globalThis, "__zguiShell");
    const services = Object.getOwnPropertyDescriptor(globalThis, "__zguiServices");
    const thirdAttempt = Promise.withResolvers<void>();
    const connectTimes: number[] = [];
    Object.defineProperty(globalThis, "__zguiShell", {
      configurable: true,
      value: {
        subscribeMonitors: () => () => {},
        getSessionGeneration: () => 5,
      },
    });
    Object.defineProperty(globalThis, "__zguiServices", {
      configurable: true,
      value: {
        getResolvedCapabilities: () => ({ unixSockets: ["/z-shell-test/host-wayland-1.sock"] }),
        onControlMessage: () => () => {},
        connectUnixSocket(_path: string, options: UnixSocketOptions) {
          connectTimes.push(Date.now());
          const attempt = connectTimes.length;
          if (attempt === 3) thirdAttempt.resolve();
          return {
            send(line: string) {
              const request = JSON.parse(line);
              const reply = (result: unknown) =>
                options.onMessage(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
              queueMicrotask(() => {
                if (request.method === "bus.hello") {
                  reply({
                    protocol_version: 1,
                    daemon_version: "test",
                    daemon_instance_id: "daemon-1",
                    client_id: attempt,
                    role: "privileged_host",
                    media_dir: "/z-shell-test/media",
                  });
                } else {
                  reply({});
                  // Immediately drop the host socket right after registration succeeds.
                  if (attempt < 3) {
                    queueMicrotask(() => options.onClose?.(null));
                  }
                }
              });
            },
            close() {
              options.onClose?.(null);
            },
          };
        },
      },
    });
    let dispose: (() => void) | undefined;
    try {
      dispose = mountOwned(() => {
        createShellStore();
      });
      await thirdAttempt.promise;
      expect(connectTimes.length).toBeGreaterThanOrEqual(3);
      const firstGap = connectTimes[1]! - connectTimes[0]!;
      const secondGap = connectTimes[2]! - connectTimes[1]!;
      expect(firstGap).toBeGreaterThanOrEqual(80);
      expect(secondGap).toBeGreaterThanOrEqual(160);
    } finally {
      dispose?.();
      if (shell) Object.defineProperty(globalThis, "__zguiShell", shell);
      else Reflect.deleteProperty(globalThis, "__zguiShell");
      if (services) Object.defineProperty(globalThis, "__zguiServices", services);
      else Reflect.deleteProperty(globalThis, "__zguiServices");
    }
  });

  test("media socket uses length framing from host media_ticket, never downgrades on drop, and closes with host", async () => {
    const shell = Object.getOwnPropertyDescriptor(globalThis, "__zguiShell");
    const services = Object.getOwnPropertyDescriptor(globalThis, "__zguiServices");
    const mediaReady = Promise.withResolvers<void>();
    const mediaReconnected = Promise.withResolvers<void>();
    const mediaConnections: {
      readonly options: UnixSocketOptions;
      readonly sent: Record<string, unknown>[];
      closed: boolean;
    }[] = [];
    let hostOptions: UnixSocketOptions | undefined;
    let mediaReadyCount = 0;

    Object.defineProperty(globalThis, "__zguiShell", {
      configurable: true,
      value: {
        subscribeMonitors: () => () => {},
        getSessionGeneration: () => 7,
      },
    });
    Object.defineProperty(globalThis, "__zguiServices", {
      configurable: true,
      value: {
        getResolvedCapabilities: () => ({
          unixSockets: ["/z-shell-test/host-wayland-1.sock", "/z-shell-test/media-wayland-1.sock"],
        }),
        onControlMessage: () => () => {},
        connectUnixSocket(path: string, options: UnixSocketOptions) {
          if (path.includes("media-")) {
            const record = { options, sent: [] as Record<string, unknown>[], closed: false };
            mediaConnections.push(record);
            return {
              send(text: string) {
                const msg = JSON.parse(text) as Record<string, unknown>;
                record.sent.push(msg);
                if (msg.type === "hello") {
                  queueMicrotask(() =>
                    options.onMessage(
                      JSON.stringify({
                        type: "hello_ok",
                        protocol_version: 1,
                        daemon_instance_id: "daemon-media",
                        max_image_bytes: 2 * 1024 * 1024,
                      }),
                    ),
                  );
                }
              },
              close() {
                record.closed = true;
                options.onClose?.(null);
              },
            };
          }
          hostOptions = options;
          return {
            send(line: string) {
              const request = JSON.parse(line);
              const reply = (result: unknown) =>
                options.onMessage(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
              queueMicrotask(() => {
                if (request.method === "bus.hello") {
                  reply({
                    protocol_version: 1,
                    daemon_version: "test",
                    daemon_instance_id: "daemon-media",
                    client_id: 2,
                    role: "privileged_host",
                    media_dir: "/z-shell-test/media",
                  });
                } else {
                  reply({ data: { media_ticket: "ticket-xyz" } });
                }
              });
            },
            close() {
              options.onClose?.(null);
            },
          };
        },
      },
    });

    let dispose: (() => void) | undefined;
    try {
      let store!: ShellStore;
      dispose = mountOwned(() => {
        store = createShellStore();
        createEffect(store.mediaStatus, (status) => {
          if (status === "ready") {
            mediaReadyCount++;
            if (mediaReadyCount === 1) mediaReady.resolve();
            if (mediaReadyCount === 2) mediaReconnected.resolve();
          }
        });
      });

      await mediaReady.promise;
      expect(store.hostStatus()).toBe("ready");
      expect(store.mediaStatus()).toBe("ready");
      expect(isDaemonMediaClient(store.mediaClient())).toBe(true);
      expect(mediaConnections[0]?.options.framing).toBe("length");
      expect(mediaConnections[0]?.sent[0]).toEqual({
        type: "hello",
        protocol_version: 1,
        ticket: "ticket-xyz",
      });

      // Dropping media socket must NOT drop hostStatus or fall back to hostClient.
      flush(() => mediaConnections[0]?.options.onClose?.(null));
      expect(store.hostStatus()).toBe("ready");
      expect(store.hostClient()).toBeDefined();
      expect(store.mediaClient()).toBeUndefined();

      // Media supervisor reconnects with the active session ticket while host stays ready.
      await mediaReconnected.promise;
      expect(mediaConnections).toHaveLength(2);
      expect(isDaemonMediaClient(store.mediaClient())).toBe(true);

      // Dropping host socket tears down the active media connection cleanly.
      flush(() => hostOptions?.onClose?.(null));
      expect(mediaConnections[1]?.closed).toBe(true);
      expect(store.mediaClient()).toBeUndefined();
    } finally {
      dispose?.();
      if (shell) Object.defineProperty(globalThis, "__zguiShell", shell);
      else Reflect.deleteProperty(globalThis, "__zguiShell");
      if (services) Object.defineProperty(globalThis, "__zguiServices", services);
      else Reflect.deleteProperty(globalThis, "__zguiServices");
    }
  });
}
