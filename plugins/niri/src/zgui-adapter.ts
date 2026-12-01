import type { BusError, PluginDefinition, PluginPermissionError } from "@z-shell/plugin-api";
import { connectUnixSocket, getAuthorizedEndpoint } from "@hewel/zgui-services";
import * as Effect from "effect/Effect";
import { createNiriPlugin, type NiriConfig } from "./service.ts";
import { layerFromNiriHost } from "./socket.ts";

const base = createNiriPlugin();

const plugin: PluginDefinition<NiriConfig, BusError | PluginPermissionError> = {
  manifest: base.manifest,
  setup(ctx) {
    return Effect.suspend(() => {
      // Endpoint authorization is a host operation; defer it until service setup.
      let endpoint: string | null;
      try {
        endpoint = getAuthorizedEndpoint("niri");
      } catch {
        endpoint = null;
      }
      return createNiriPlugin(
        layerFromNiriHost(endpoint ?? undefined, { connectUnixSocket }),
      ).setup(ctx);
    });
  },
};

export default plugin;
