import { connectUnixSocket, type UnixSocket } from "@hewel/zgui-services";
import { errorText } from "@z-shell/sdk/effect";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import {
  BridgeFailureError,
  createThemeBridgesPlugin,
  makeThemeBridgesHostLayer,
} from "./service.ts";

export const zguiThemeBridgesHostLayer = makeThemeBridgesHostLayer({
  sendShojiWmTheme: (socketPath, payload) =>
    Effect.suspend(() => {
      let socket: UnixSocket | undefined;
      return Effect.callback<void, BridgeFailureError>((resume) => {
        try {
          socket = connectUnixSocket(socketPath, {
            framing: "line",
            onMessage: () => resume(Effect.void),
            onClose: (error) =>
              resume(
                Effect.fail(
                  new BridgeFailureError({
                    target: socketPath,
                    message: error ? errorText(error) : "ShojiWM disconnected before replying",
                  }),
                ),
              ),
          });
          socket.send(JSON.stringify(payload));
        } catch (cause) {
          resume(
            Effect.fail(new BridgeFailureError({ target: socketPath, message: errorText(cause) })),
          );
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(5_000),
          orElse: () =>
            Effect.fail(
              new BridgeFailureError({
                target: socketPath,
                message: "ShojiWM did not reply within 5 seconds",
              }),
            ),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            socket?.close();
          }),
        ),
      );
    }),
});

export function createZguiThemeBridgesPlugin() {
  return createThemeBridgesPlugin(zguiThemeBridgesHostLayer);
}

export default createZguiThemeBridgesPlugin();
