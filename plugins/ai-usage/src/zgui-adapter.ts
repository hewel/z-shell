import { spawnCommand } from "@hewel/zgui-services";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AiUsageHost, AiUsageRequestError, createAiUsagePlugin } from "./service.ts";

export const zguiAiUsageHostLayer: Layer.Layer<AiUsageHost> = Layer.succeed(AiUsageHost, {
  execCommand: (cmd, args) =>
    Effect.callback((resume) => {
      const request = spawnCommand(cmd, args);
      let cancelled = false;
      void request.promise.then(
        (result) => resume(Effect.succeed(result)),
        (cause: unknown) =>
          resume(Effect.fail(new AiUsageRequestError({ source: "command", cause }))),
      );
      return Effect.sync(() => {
        if (cancelled) return;
        cancelled = true;
        request.cancel();
      });
    }),
  fetchJson: () =>
    // The native host has no HTTP service; do not bypass its capability model.
    Effect.fail(
      new AiUsageRequestError({ source: "network", cause: new Error("HTTP adapter unavailable") }),
    ),
});

export function createZguiAiUsagePlugin() {
  return createAiUsagePlugin(zguiAiUsageHostLayer);
}

export default createZguiAiUsagePlugin();
