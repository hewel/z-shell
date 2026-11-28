export type Cancel = () => void;
export type Schedule = (delayMs: number, cb: () => void) => Cancel;

const timers = globalThis as {
  setTimeout?(cb: () => void, ms: number): unknown;
  clearTimeout?(id: unknown): void;
};
export const schedule: Schedule = (delay, callback) => {
  if (!timers.setTimeout || !timers.clearTimeout) throw new Error("Niri timers are unavailable");
  const timer = timers.setTimeout(callback, delay);
  return () => timers.clearTimeout?.(timer);
};

export const transforms = ["Normal", "90", "180", "270", "Flipped", "Flipped90", "Flipped180", "Flipped270"] as const;
export type Transform = typeof transforms[number];
export interface Mode { readonly width: number; readonly height: number; readonly refreshRate: number }
export interface NiriOutput {
  readonly name: string;
  readonly make?: string;
  readonly model?: string;
  readonly serial?: string;
  readonly modes: readonly Mode[];
  readonly currentMode: number | null;
  readonly customMode: boolean;
  readonly logical: { readonly x: number; readonly y: number; readonly width: number; readonly height: number;
    readonly scale: number; readonly transform: Transform } | null;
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
export interface Rect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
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
}
export interface KeyboardLayouts { readonly names: readonly string[]; readonly currentIndex: number }
export interface NiriState {
  readonly outputs: readonly NiriOutput[];
  readonly workspaces: readonly NiriWorkspace[];
  readonly windows: readonly NiriWindow[];
  readonly keyboardLayouts: KeyboardLayouts | null;
  readonly nativeOverviewOpen: boolean;
  readonly version: string | null;
}
export type NiriEvent =
  | { type: "OutputsChanged"; outputs: NiriState["outputs"] }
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
export type NiriRequest = "Outputs" | { Action: NiriAction } | { Output: { output: string; action: Record<string, object> } };
export interface NiriSocketTransport {
  isAvailable(): boolean;
  openStream(onEvent: (event: NiriEvent) => void, onDisconnect: () => void): { baseline: Promise<NiriState>; close: Cancel };
  sendRequest(request: NiriRequest): Promise<unknown>;
}

interface UnixSocket { send(line: string): void; close(): void }
export interface NiriHost {
  connectUnixSocket(path: string, options: { framing: "line"; onMessage(line: string): void; onClose(): void }): UnixSocket;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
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
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid Niri number");
  return value;
}
function id(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Niri ID");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid Niri string");
  return value;
}
export function isTransform(value: unknown): value is Transform {
  return transforms.some(transform => transform === value);
}
function layout(value: unknown): WindowLayout {
  if (value == null) return { position: null, geometry: null };
  const frame = object(value);
  const position = frame.pos_in_scrolling_layout == null ? null : list(frame.pos_in_scrolling_layout);
  const tile = frame.tile_pos_in_workspace_view == null ? null : list(frame.tile_pos_in_workspace_view);
  const size = tile ? list(frame.tile_size) : null;
  return {
    position: position ? [id(position[0]), id(position[1])] : null,
    geometry: tile && size ? { x: num(tile[0]), y: num(tile[1]), width: num(size[0]), height: num(size[1]) } : null,
  };
}
export function parseOutputs(value: unknown): NiriOutput[] {
  return Object.entries(object(value)).map(([name, raw]) => {
    const output = object(raw);
    const logical = output.logical == null ? null : object(output.logical);
    return {
      name, currentMode: output.current_mode == null ? null : id(output.current_mode), customMode: output.is_custom_mode === true,
      ...(typeof output.make === "string" ? { make: output.make } : {}),
      ...(typeof output.model === "string" ? { model: output.model } : {}),
      ...(typeof output.serial === "string" ? { serial: output.serial } : {}),
      modes: list(output.modes ?? []).map(value => {
        const mode = object(value);
        return { width: id(mode.width), height: id(mode.height), refreshRate: id(mode.refresh_rate) };
      }),
      logical: logical && { width: num(logical.width), height: num(logical.height), x: num(logical.x ?? 0),
        y: num(logical.y ?? 0), scale: num(logical.scale ?? 1), transform: isTransform(logical.transform) ? logical.transform : "Normal" },
      vrrSupported: output.vrr_supported === true, vrrEnabled: output.vrr_enabled === true,
    };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
function workspace(raw: unknown): NiriWorkspace {
  const ws = object(raw);
  return { id: id(ws.id), index: id(ws.idx), output: ws.output == null ? null : text(ws.output),
    name: ws.name == null ? null : text(ws.name), active: ws.is_active === true, focused: ws.is_focused === true };
}
function window(raw: unknown): NiriWindow {
  const win = object(raw);
  return { ...layout(win.is_minimized === true ? null : win.layout), id: id(win.id),
    workspaceId: win.workspace_id == null ? null : id(win.workspace_id),
    ...(typeof win.title === "string" ? { title: win.title } : {}), ...(typeof win.app_id === "string" ? { appId: win.app_id } : {}),
    floating: win.is_floating === true, focused: win.is_focused === true, urgent: win.is_urgent === true };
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
    case "OutputsChanged": return { type, outputs: parseOutputs(value.outputs) };
    case "WorkspacesChanged": return { type, workspaces: list(value.workspaces).map(workspace) };
    case "WorkspaceActivated": return { type, id: id(value.id), focused: value.focused === true };
    case "WindowsChanged": return { type, windows: list(value.windows).map(window) };
    case "WindowOpenedOrChanged": return { type, window: window(value.window) };
    case "WindowClosed": return { type, id: id(value.id) };
    case "WindowFocusChanged": return { type, id: value.id == null ? null : id(value.id) };
    case "WindowUrgencyChanged": return { type, id: id(value.id), urgent: value.urgent === true };
    case "WindowLayoutsChanged": return { type, changes: list(value.changes).map(change => {
      const [key, next] = list(change);
      return [id(key), layout(next)];
    }) };
    case "KeyboardLayoutsChanged": return { type, layouts: keyboard(value.keyboard_layouts) };
    case "KeyboardLayoutSwitched": return { type, index: id(value.idx) };
    case "OverviewOpenedOrClosed": return { type, open: value.is_open === true };
    case "ConfigLoaded": if (typeof value.failed === "boolean") return { type, failed: value.failed };
  }
  return undefined;
}

const handshake = ["Version", "Outputs", "Workspaces", "Windows", "KeyboardLayouts", "OverviewState", "EventStream"] as const;
const deadlineMs = 5_000;

export function createNiriSocketTransport(socketPath: string | undefined, host?: NiriHost, timer = schedule): NiriSocketTransport {
  return {
    isAvailable: () => Boolean(socketPath && host),
    openStream(onEvent, onDisconnect) {
      if (!socketPath || !host) throw new Error("Niri socket unavailable");
      let socket: UnixSocket | undefined;
      let closed = false, streaming = false;
      let outputs: NiriOutput[] | undefined, workspaces: NiriWorkspace[] | undefined, windows: NiriWindow[] | undefined;
      let version: string | null = null, keyboardLayouts: KeyboardLayouts | null = null, nativeOverviewOpen = false;
      let resolve!: (value: NiriState) => void, reject!: (error: Error) => void;
      const baseline = new Promise<NiriState>((yes, no) => { resolve = yes; reject = no; });
      const cancelDeadline = timer(deadlineMs, () => disconnect(new Error("Niri stream handshake timed out")));
      function close() {
        if (closed) return;
        closed = true;
        cancelDeadline();
        socket?.close();
        reject(new Error("Niri stream closed"));
      }
      function disconnect(error: Error) {
        if (closed) return;
        reject(error);
        close();
        onDisconnect();
      }
      try {
        socket = host.connectUnixSocket(socketPath, {
          framing: "line", onClose: () => disconnect(new Error("Niri disconnected")),
          onMessage(line) {
            if (closed) return;
            try {
              const frame = object(JSON.parse(line));
              if (streaming) {
                const event = parseEvent(frame);
                if (event) onEvent(event);
              } else if (frame.Ok === "Handled") {
                if (!outputs || !workspaces || !windows) throw new Error("Incomplete Niri baseline");
                streaming = true;
                cancelDeadline();
                resolve({ outputs, workspaces, windows, version, keyboardLayouts, nativeOverviewOpen });
              } else if (!("Err" in frame)) {
                // Match response variants, not offsets: older versions may reject optional queries.
                const data = object(frame.Ok);
                if ("Version" in data) version = text(data.Version);
                if ("Outputs" in data) outputs = parseOutputs(data.Outputs);
                if ("Workspaces" in data) workspaces = list(data.Workspaces).map(workspace);
                if ("Windows" in data) windows = list(data.Windows).map(window);
                if ("KeyboardLayouts" in data) keyboardLayouts = keyboard(data.KeyboardLayouts);
                if ("OverviewState" in data) nativeOverviewOpen = object(data.OverviewState).is_open === true;
              }
            } catch (error) {
              disconnect(error instanceof Error ? error : new Error(String(error)));
            }
          },
        });
        if (closed) socket.close();
        else for (const request of handshake) {
          if (closed) break;
          socket.send(JSON.stringify(request));
        }
      } catch (error) {
        disconnect(error instanceof Error ? error : new Error(String(error)));
      }
      return { baseline, close };
    },
    async sendRequest(request) {
      if (!socketPath || !host) throw new Error("Niri socket unavailable");
      let socket: UnixSocket | undefined, cancelDeadline: Cancel | undefined;
      try {
        return await new Promise<unknown>((resolve, reject) => {
          cancelDeadline = timer(deadlineMs, () => reject(new Error("Niri request timed out after 5 seconds")));
          socket = host.connectUnixSocket(socketPath, {
            framing: "line", onClose: () => reject(new Error("Niri disconnected before replying")),
            onMessage(line) {
              try {
                const reply = object(JSON.parse(line));
                if ("Ok" in reply) resolve(reply.Ok);
                else reject(new Error(String(reply.Err ?? "Invalid Niri reply")));
              } catch (error) { reject(error); }
            },
          });
          socket.send(JSON.stringify(request));
        });
      } finally {
        cancelDeadline?.();
        socket?.close();
      }
    },
  };
}
