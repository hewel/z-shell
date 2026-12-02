import { expect, test } from "bun:test";
import { createEffect } from "@hewel/zgui";
import { mountOwned } from "@hewel/zgui/renderer";
import type { UnixSocketOptions } from "@hewel/zgui-services";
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
}
