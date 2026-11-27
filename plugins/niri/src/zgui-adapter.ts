import type { PluginDefinition } from "@z-shell/plugin-api";
import { connectUnixSocket, getAuthorizedEndpoint } from "@hewel/zgui-services";
import { createNiriPlugin, type NiriConfig } from "./service.ts";
import { createNiriSocketTransport } from "./socket.ts";

const plugin: PluginDefinition<NiriConfig> = {
  ...createNiriPlugin(),
  setup(ctx) {
    // Endpoint authorization is a host operation; defer it until service setup.
    let endpoint: string | null;
    try { endpoint = getAuthorizedEndpoint("niri"); } catch { endpoint = null; }
    return createNiriPlugin(createNiriSocketTransport(endpoint ?? undefined, { connectUnixSocket })).setup(ctx);
  },
};

export default plugin;
