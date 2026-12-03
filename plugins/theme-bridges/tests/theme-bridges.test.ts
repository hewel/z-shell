import { describe, expect, test } from "bun:test";
import { createPluginContext } from "@z-shell/plugin-api";
import * as Effect from "effect/Effect";
import { createMockBusFixture } from "../../../packages/sdk/tests/mock-bus.ts";
import {
  BridgeFailureError,
  THEME_BRIDGES_DEFAULTS,
  createThemeBridgesPlugin,
  makeThemeBridgesHostLayer,
  type ShojiWmThemeRequest,
  type ThemeBridgesStatus,
} from "../src/service.ts";

const STATUS_TOPIC = "plugin.z-shell.theme-bridges.status";

describe("z-shell/theme-bridges plugin", () => {
  test("bridges stay disabled by default without touching sockets or files", async () => {
    const bus = createMockBusFixture({
      initialTopics: { theme: { mode: "dark", roles: { primary: "#6750a4", surface: "#141218" } } },
    });
    const client = await bus.connect();
    let called = false;
    const plugin = createThemeBridgesPlugin(
      makeThemeBridgesHostLayer({
        sendShojiWmTheme: () => Effect.sync(() => void (called = true)),
        writeFileAtomic: () => Effect.sync(() => void (called = true)),
      }),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* plugin.setup(
            createPluginContext("z-shell/theme-bridges", client, THEME_BRIDGES_DEFAULTS),
          );
          expect(called).toBe(false);
          expect(bus.topics.get(STATUS_TOPIC)?.data).toMatchObject({
            shojiwm: { state: "disabled" },
            zenBrowser: { state: "disabled" },
          });
        }),
      ),
    );
    client.close();
  });

  test("isolates ShojiWM failure while applying and reverting Zen Browser CSS with conflict detection", async () => {
    const bus = createMockBusFixture({
      initialTopics: {
        theme: {
          mode: "dark",
          roles: { primary: "#d0bcff", surface: "#141218", on_surface: "#e6e0e9" },
        },
      },
    });
    const client = await bus.connect();
    const files = new Map<string, string>([
      ["/tmp/zen-profile/chrome/userChrome.css", "/* user original css */\n"],
    ]);
    const shojiRequests: { socket: string; payload: ShojiWmThemeRequest }[] = [];
    let failShoji = true;

    const plugin = createThemeBridgesPlugin(
      makeThemeBridgesHostLayer({
        sendShojiWmTheme: (socketPath, payload) =>
          Effect.gen(function* () {
            shojiRequests.push({ socket: socketPath, payload });
            if (failShoji) {
              return yield* new BridgeFailureError({
                target: socketPath,
                message: "socket unavailable",
              });
            }
          }),
        readFile: (path) => Effect.sync(() => files.get(path) ?? null),
        writeFileAtomic: (path, content) => Effect.sync(() => void files.set(path, content)),
        removeFile: (path) => Effect.sync(() => void files.delete(path)),
      }),
    );
    const ctx = createPluginContext("z-shell/theme-bridges", client, THEME_BRIDGES_DEFAULTS, {
      enable_shojiwm: true,
      shojiwm_socket: "/run/user/1000/shojiwm.sock",
      enable_zen_browser: true,
      zen_chrome_dir: "/tmp/zen-profile/chrome",
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* plugin.setup(ctx);

          // ShojiWM failed, yet Zen Browser still applied cleanly and preserved original backup.
          expect(bus.topics.get(STATUS_TOPIC)?.data).toMatchObject({
            shojiwm: { state: "error" },
            zenBrowser: { state: "applied" },
          });
          expect(files.get("/tmp/zen-profile/chrome/userChrome.css")).toContain(
            "--zen-primary-color: #d0bcff;",
          );
          expect(files.has("/tmp/zen-profile/chrome/z-shell-theme-recovery.json")).toBe(true);

          // Recover ShojiWM and push live theme update -> both bridges apply deterministically.
          failShoji = false;
          const nextStatus = bus.waitForTopic<ThemeBridgesStatus>(
            STATUS_TOPIC,
            (status) => status.shojiwm.lastRevision === 2,
          );
          bus.emitTopicUpdate("theme", {
            mode: "light",
            roles: { primary: "#6750a4", surface: "#fef7ff", on_surface: "#1d1b20" },
          });
          const status2 = yield* Effect.promise(() => nextStatus);
          expect(status2).toMatchObject({
            shojiwm: { state: "applied", lastRevision: 2 },
            zenBrowser: { state: "applied" },
          });
          expect(shojiRequests.at(-1)?.payload).toMatchObject({
            method: "theme.set",
            params: { mode: "light" },
          });
          expect(files.get("/tmp/zen-profile/chrome/userChrome.css")).toContain(
            "--zen-primary-color: #6750a4;",
          );

          // External edit to userChrome.css -> reapply and non-forced revert both refuse to clobber.
          const customUserCss = "/* manual edit by user */\n";
          files.set("/tmp/zen-profile/chrome/userChrome.css", customUserCss);
          const conflictReply = yield* Effect.promise(() =>
            bus.dispatchCommand("plugin.z-shell.theme-bridges.reapply"),
          );
          expect(conflictReply.result?.data).toMatchObject({ zenBrowser: { state: "conflict" } });
          expect(files.get("/tmp/zen-profile/chrome/userChrome.css")).toBe(customUserCss);

          const blockedRevert = yield* Effect.promise(() =>
            bus.dispatchCommand("plugin.z-shell.theme-bridges.revert"),
          );
          expect(blockedRevert.result?.data).toMatchObject({ zenBrowser: { state: "conflict" } });
          expect(files.get("/tmp/zen-profile/chrome/userChrome.css")).toBe(customUserCss);

          // Forced revert restores the pre-bridge userChrome.css and removes the recovery record.
          const forcedRevert = yield* Effect.promise(() =>
            bus.dispatchCommand("plugin.z-shell.theme-bridges.revert", {
              payload: { force: true },
            }),
          );
          expect(forcedRevert.result?.data).toMatchObject({ zenBrowser: { state: "reverted" } });
          expect(files.get("/tmp/zen-profile/chrome/userChrome.css")).toBe(
            "/* user original css */\n",
          );
          expect(files.has("/tmp/zen-profile/chrome/z-shell-theme-recovery.json")).toBe(false);
        }),
      ),
    );
    client.close();
  });
});
