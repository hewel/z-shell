import { errorText } from "@z-shell/sdk/effect";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";

export class NiriSocketError extends Data.TaggedError("NiriSocketError")<{
  readonly message: string;
}> {}

export const transforms = [
  "Normal",
  "90",
  "180",
  "270",
  "Flipped",
  "Flipped90",
  "Flipped180",
  "Flipped270",
] as const;
export type Transform = (typeof transforms)[number];
export interface Mode {
  readonly width: number;
  readonly height: number;
  readonly refreshRate: number;
}
export interface NiriOutput {
  readonly name: string;
  readonly make?: string;
  readonly model?: string;
  readonly serial?: string;
  readonly modes: readonly Mode[];
  readonly currentMode: number | null;
  readonly customMode: boolean;
  readonly logical: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    readonly transform: Transform;
  } | null;
  readonly vrrSupported: boolean;
  readonly vrrEnabled: boolean;
}
export interface NiriWorkspace {
  readonly id: number;
  readonly index: number;
  readonly output: string | null;
  readonly name: string | null;
  readonly active: boolean;
  readonly focused: boolean;
}
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface WindowLayout {
  readonly position: readonly [number, number] | null;
  readonly geometry: Rect | null;
}
export interface NiriWindow extends WindowLayout {
  readonly id: number;
  readonly workspaceId: number | null;
  readonly title?: string;
  readonly appId?: string;
  readonly floating: boolean;
  readonly focused: boolean;
  readonly urgent: boolean;
  /** Personal-fork progressive enhancement (`spicy-main`); always `false` on upstream `niri-wm/niri`. */
  readonly minimized: boolean;
}
export interface KeyboardLayouts {
  readonly names: readonly string[];
  readonly currentIndex: number;
}
export interface NiriState {
  readonly outputs: readonly NiriOutput[];
  readonly workspaces: readonly NiriWorkspace[];
  readonly windows: readonly NiriWindow[];
  readonly keyboardLayouts: KeyboardLayouts | null;
  readonly nativeOverviewOpen: boolean;
  readonly version: string | null;
}
export type NiriEvent =
  | { type: "WorkspacesChanged"; workspaces: NiriState["workspaces"] }
  | { type: "WorkspaceActivated"; id: number; focused: boolean }
  | { type: "WindowsChanged"; windows: NiriState["windows"] }
  | { type: "WindowOpenedOrChanged"; window: NiriWindow }
  | { type: "WindowClosed"; id: number }
  | { type: "WindowFocusChanged"; id: number | null }
  | { type: "WindowUrgencyChanged"; id: number; urgent: boolean }
  | { type: "WindowLayoutsChanged"; changes: readonly (readonly [number, WindowLayout])[] }
  | { type: "KeyboardLayoutsChanged"; layouts: KeyboardLayouts }
  | { type: "KeyboardLayoutSwitched"; index: number }
  | { type: "OverviewOpenedOrClosed"; open: boolean }
  | { type: "ConfigLoaded"; failed: boolean };

type NiriAction = Record<string, object> & {
  readonly PowerOffMonitors?: Record<string, never>;
  readonly PowerOnMonitors?: Record<string, never>;
};
export type NiriRequest =
  | "Outputs"
  | { Action: NiriAction }
  | { Output: { output: string; action: Record<string, object> } };

export interface NiriTransportService {
  readonly isAvailable: boolean;
  readonly openStream: (
    onEvent: (event: NiriEvent) => void,
    onDisconnect: () => void,
  ) => Effect.Effect<NiriState, NiriSocketError, Scope.Scope>;
  readonly sendRequest: (request: NiriRequest) => Effect.Effect<unknown, NiriSocketError>;
}

export class NiriTransport extends Context.Service<NiriTransport, NiriTransportService>()(
  "z-shell/plugins/niri/NiriTransport",
) {}

interface UnixSocket {
  send(line: string): void;
  close(): void;
}
export interface NiriHost {
  connectUnixSocket(
    path: string,
    options: { framing: "line"; onMessage(line: string): void; onClose(): void },
  ): UnixSocket;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) ? value : undefined;
}
function object(value: unknown): Record<string, unknown> {
  const result = record(value);
  if (!result) throw new Error("Invalid Niri object");
  return result;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid Niri list");
  return value;
}
function num(value: unknown): number {
  if (!Predicate.isNumber(value) || !Number.isFinite(value)) throw new Error("Invalid Niri number");
  return value;
}
function id(value: unknown): number {
  if (!Predicate.isNumber(value) || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid Niri ID");
  return value;
}
function text(value: unknown): string {
  if (!Predicate.isString(value)) throw new Error("Invalid Niri string");
  return value;
}
export function isTransform(value: unknown): value is Transform {
  return transforms.some((transform) => transform === value);
}
function layout(value: unknown): WindowLayout {
  if (value == null) return { position: null, geometry: null };
  const frame = object(value);
  const position =
    frame.pos_in_scrolling_layout == null ? null : list(frame.pos_in_scrolling_layout);
  const tile =
    frame.tile_pos_in_workspace_view == null ? null : list(frame.tile_pos_in_workspace_view);
  const size = tile ? list(frame.tile_size) : null;
  return {
    position: position ? [id(position[0]), id(position[1])] : null,
    geometry:
      tile && size
        ? { x: num(tile[0]), y: num(tile[1]), width: num(size[0]), height: num(size[1]) }
        : null,
  };
}
export function parseOutputs(value: unknown): NiriOutput[] {
  return Object.entries(object(value))
    .map(([name, raw]) => {
      const output = object(raw);
      const logical = output.logical == null ? null : object(output.logical);
      return {
        name,
        currentMode: output.current_mode == null ? null : id(output.current_mode),
        customMode: output.is_custom_mode === true,
        ...(Predicate.isString(output.make) ? { make: output.make } : {}),
        ...(Predicate.isString(output.model) ? { model: output.model } : {}),
        ...(Predicate.isString(output.serial) ? { serial: output.serial } : {}),
        modes: list(output.modes ?? []).map((value) => {
          const mode = object(value);
          return {
            width: id(mode.width),
            height: id(mode.height),
            refreshRate: id(mode.refresh_rate),
          };
        }),
        logical: logical && {
          width: num(logical.width),
          height: num(logical.height),
          x: num(logical.x ?? 0),
          y: num(logical.y ?? 0),
          scale: num(logical.scale ?? 1),
          transform: isTransform(logical.transform) ? logical.transform : "Normal",
        },
        vrrSupported: output.vrr_supported === true,
        vrrEnabled: output.vrr_enabled === true,
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
function workspace(raw: unknown): NiriWorkspace {
  const ws = object(raw);
  return {
    id: id(ws.id),
    index: id(ws.idx),
    output: ws.output == null ? null : text(ws.output),
    name: ws.name == null ? null : text(ws.name),
    active: ws.is_active === true,
    focused: ws.is_focused === true,
  };
}
function window(raw: unknown): NiriWindow {
  const win = object(raw);
  // Personal-fork progressive enhancement (`spicy-main`): upstream niri-wm/niri never sends
  // `is_minimized`, so absent/false keeps geometry intact while forks keep minimized tiles hidden.
  const minimized = win.is_minimized === true;
  return {
    ...layout(minimized ? null : win.layout),
    id: id(win.id),
    workspaceId: win.workspace_id == null ? null : id(win.workspace_id),
    ...(Predicate.isString(win.title) ? { title: win.title } : {}),
    ...(Predicate.isString(win.app_id) ? { appId: win.app_id } : {}),
    floating: win.is_floating === true,
    focused: win.is_focused === true,
    urgent: win.is_urgent === true,
    minimized,
  };
}
function keyboard(raw: unknown): KeyboardLayouts {
  const value = object(raw);
  return { names: list(value.names).map(text), currentIndex: id(value.current_idx) };
}
function parseEvent(frame: Record<string, unknown>): NiriEvent | undefined {
  const type = Object.keys(frame)[0];
  if (type === undefined) return undefined;
  const value = record(frame[type]);
  if (!value) return undefined;
  switch (type) {
    case "WorkspacesChanged":
      return { type, workspaces: list(value.workspaces).map(workspace) };
    case "WorkspaceActivated":
      return { type, id: id(value.id), focused: value.focused === true };
    case "WindowsChanged":
      return { type, windows: list(value.windows).map(window) };
    case "WindowOpenedOrChanged":
      return { type, window: window(value.window) };
    case "WindowClosed":
      return { type, id: id(value.id) };
    case "WindowFocusChanged":
      return { type, id: value.id == null ? null : id(value.id) };
    case "WindowUrgencyChanged":
      return { type, id: id(value.id), urgent: value.urgent === true };
    case "WindowLayoutsChanged":
      return {
        type,
        changes: list(value.changes).map((change) => {
          const [key, next] = list(change);
          return [id(key), layout(next)];
        }),
      };
    case "KeyboardLayoutsChanged":
      return { type, layouts: keyboard(value.keyboard_layouts) };
    case "KeyboardLayoutSwitched":
      return { type, index: id(value.idx) };
    case "OverviewOpenedOrClosed":
      return { type, open: value.is_open === true };
    case "ConfigLoaded":
      if (typeof value.failed === "boolean") return { type, failed: value.failed };
  }
  return undefined;
}

const handshake = [
  "Version",
  "Outputs",
  "Workspaces",
  "Windows",
  "KeyboardLayouts",
  "OverviewState",
  "EventStream",
] as const;
const deadlineMs = 5_000;

function toSocketError(cause: unknown): NiriSocketError {
  return cause instanceof NiriSocketError
    ? cause
    : new NiriSocketError({ message: errorText(cause) });
}

export const unavailableNiriTransportLayer: Layer.Layer<NiriTransport> = Layer.succeed(
  NiriTransport,
  {
    isAvailable: false,
    openStream: () => Effect.fail(new NiriSocketError({ message: "Niri socket unavailable" })),
    sendRequest: () => Effect.fail(new NiriSocketError({ message: "Niri socket unavailable" })),
  },
);

export function layerFromNiriHost(
  socketPath: string | undefined,
  host?: NiriHost,
): Layer.Layer<NiriTransport> {
  if (!socketPath || !host) return unavailableNiriTransportLayer;

  return Layer.succeed(NiriTransport, {
    isAvailable: true,
    openStream(onEvent, onDisconnect) {
      return Effect.gen(function* () {
        let socket: UnixSocket | undefined;
        let closed = false;
        let streaming = false;
        let outputs: NiriOutput[] | undefined;
        let workspaces: NiriWorkspace[] | undefined;
        let windows: NiriWindow[] | undefined;
        let version: string | null = null;
        let keyboardLayouts: KeyboardLayouts | null = null;
        let nativeOverviewOpen = false;
        const baseline = Deferred.makeUnsafe<NiriState, NiriSocketError>();

        const closeSocket = (): void => {
          if (closed) return;
          closed = true;
          socket?.close();
          Deferred.doneUnsafe(
            baseline,
            Effect.fail(new NiriSocketError({ message: "Niri stream closed" })),
          );
        };

        const disconnect = (error: NiriSocketError): void => {
          if (closed) return;
          Deferred.doneUnsafe(baseline, Effect.fail(error));
          closeSocket();
          onDisconnect();
        };

        yield* Effect.addFinalizer(() => Effect.sync(closeSocket));

        yield* Effect.sync(() => {
          try {
            socket = host.connectUnixSocket(socketPath, {
              framing: "line",
              onClose: () => disconnect(new NiriSocketError({ message: "Niri disconnected" })),
              onMessage(line) {
                if (closed) return;
                try {
                  const frame = object(JSON.parse(line));
                  if (streaming) {
                    const event = parseEvent(frame);
                    if (event) onEvent(event);
                  } else if (frame.Ok === "Handled") {
                    if (!outputs || !workspaces || !windows) {
                      throw new NiriSocketError({ message: "Incomplete Niri baseline" });
                    }
                    streaming = true;
                    Deferred.doneUnsafe(
                      baseline,
                      Effect.succeed({
                        outputs,
                        workspaces,
                        windows,
                        version,
                        keyboardLayouts,
                        nativeOverviewOpen,
                      }),
                    );
                  } else if (!("Err" in frame)) {
                    // Match response variants, not offsets: older versions may reject optional queries.
                    const data = object(frame.Ok);
                    if ("Version" in data) version = text(data.Version);
                    if ("Outputs" in data) outputs = parseOutputs(data.Outputs);
                    if ("Workspaces" in data) workspaces = list(data.Workspaces).map(workspace);
                    if ("Windows" in data) windows = list(data.Windows).map(window);
                    if ("KeyboardLayouts" in data) keyboardLayouts = keyboard(data.KeyboardLayouts);
                    if ("OverviewState" in data)
                      nativeOverviewOpen = object(data.OverviewState).is_open === true;
                  }
                } catch (error) {
                  disconnect(toSocketError(error));
                }
              },
            });
            if (closed) socket.close();
            else {
              for (const request of handshake) {
                if (closed) break;
                socket.send(JSON.stringify(request));
              }
            }
          } catch (error) {
            disconnect(toSocketError(error));
          }
        });

        return yield* Deferred.await(baseline).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(deadlineMs),
            orElse: () => {
              const timeoutError = new NiriSocketError({
                message: "Niri stream handshake timed out",
              });
              return Effect.sync(() => disconnect(timeoutError)).pipe(
                Effect.andThen(Effect.fail(timeoutError)),
              );
            },
          }),
        );
      });
    },
    sendRequest(request) {
      return Effect.suspend(() => {
        let socket: UnixSocket | undefined;
        return Effect.callback<unknown, NiriSocketError>((resume) => {
          try {
            socket = host.connectUnixSocket(socketPath, {
              framing: "line",
              onClose: () =>
                resume(
                  Effect.fail(
                    new NiriSocketError({ message: "Niri disconnected before replying" }),
                  ),
                ),
              onMessage(line) {
                try {
                  const reply = object(JSON.parse(line));
                  if ("Ok" in reply) resume(Effect.succeed(reply.Ok));
                  else {
                    const message = Predicate.isString(reply.Err)
                      ? reply.Err
                      : reply.Err === undefined
                        ? "Invalid Niri reply"
                        : JSON.stringify(reply.Err);
                    resume(Effect.fail(new NiriSocketError({ message })));
                  }
                } catch (cause) {
                  resume(Effect.fail(toSocketError(cause)));
                }
              },
            });
            socket.send(JSON.stringify(request));
          } catch (cause) {
            resume(Effect.fail(toSocketError(cause)));
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(deadlineMs),
            orElse: () =>
              Effect.fail(
                new NiriSocketError({ message: "Niri request timed out after 5 seconds" }),
              ),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              socket?.close();
            }),
          ),
        );
      });
    },
  });
}
