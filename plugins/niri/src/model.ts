import type { NiriEvent, NiriState, NiriWindow, Rect } from "./socket.ts";

export interface WindowTile extends Rect {
  readonly id: number;
  readonly title?: string;
  readonly appId?: string;
  readonly floating: boolean;
  readonly focused: boolean;
  readonly urgent: boolean;
}
export interface WorkspaceViewportLayout extends Rect {
  readonly output: string;
  readonly workspaceId: number;
  readonly index: number;
  readonly name: string | null;
  readonly active: boolean;
  readonly focused: boolean;
  readonly windows: readonly WindowTile[];
}

const unit = (value: number) => Math.max(0, Math.min(1, value));

export class NiriModel {
  outputs: NiriState["outputs"];
  workspaces: NiriState["workspaces"];
  keyboardLayouts: NiriState["keyboardLayouts"];
  nativeOverviewOpen: boolean;
  readonly version: string | null;
  readonly windows = new Map<number, NiriWindow>();

  constructor(state: NiriState) {
    this.outputs = state.outputs;
    this.workspaces = state.workspaces;
    this.keyboardLayouts = state.keyboardLayouts;
    this.nativeOverviewOpen = state.nativeOverviewOpen;
    this.version = state.version;
    for (const window of state.windows) this.windows.set(window.id, window);
  }

  apply(event: NiriEvent): void {
    switch (event.type) {
      case "WorkspacesChanged":
        this.workspaces = event.workspaces;
        break;
      case "WorkspaceActivated": {
        const target = this.workspaces.find((ws) => ws.id === event.id);
        if (target)
          this.workspaces = this.workspaces.map((ws) => ({
            ...ws,
            active: ws.output === target.output ? ws.id === target.id : ws.active,
            focused: event.focused ? ws.id === target.id : ws.focused,
          }));
        break;
      }
      case "WindowsChanged":
        this.windows.clear();
        for (const window of event.windows) this.windows.set(window.id, window);
        break;
      case "WindowOpenedOrChanged":
        if (event.window.focused) this.focus(event.window.id);
        this.windows.set(event.window.id, event.window);
        break;
      case "WindowClosed":
        this.windows.delete(event.id);
        break;
      case "WindowFocusChanged":
        this.focus(event.id);
        break;
      case "WindowLayoutsChanged":
        for (const [id, layout] of event.changes) {
          const window = this.windows.get(id);
          if (window)
            this.windows.set(
              id,
              window.minimized
                ? { ...window, position: null, geometry: null }
                : { ...window, ...layout },
            );
        }
        break;
      case "WindowUrgencyChanged": {
        const window = this.windows.get(event.id);
        if (window) this.windows.set(event.id, { ...window, urgent: event.urgent });
        break;
      }
      case "KeyboardLayoutsChanged":
        this.keyboardLayouts = event.layouts;
        break;
      case "KeyboardLayoutSwitched":
        if (this.keyboardLayouts)
          this.keyboardLayouts = { ...this.keyboardLayouts, currentIndex: event.index };
        break;
      case "OverviewOpenedOrClosed":
        this.nativeOverviewOpen = event.open;
        break;
    }
  }

  focusedWindow(): NiriWindow | undefined {
    for (const window of this.windows.values()) if (window.focused) return window;
    return undefined;
  }

  windowWorkspace(window: NiriWindow | undefined): NiriState["workspaces"][number] | undefined {
    return this.workspaces.find((workspace) => workspace.id === window?.workspaceId);
  }

  private focus(id: number | null): void {
    for (const [key, window] of this.windows) {
      if (window.focused !== (key === id))
        this.windows.set(key, { ...window, focused: key === id });
    }
  }

  layouts(zoomScale: number): WorkspaceViewportLayout[] {
    const zoom = Math.max(0.25, Math.min(1, zoomScale));
    const inset = (1 - zoom) / 2;
    const layouts: WorkspaceViewportLayout[] = [];
    const windows = new Map<number, NiriWindow[]>();
    for (const window of this.windows.values()) {
      if (window.workspaceId === null) continue;
      const group = windows.get(window.workspaceId);
      if (group) group.push(window);
      else windows.set(window.workspaceId, [window]);
    }
    for (const output of this.outputs) {
      const size = output.logical;
      if (!size || size.width <= 0 || size.height <= 0) continue;
      const group = this.workspaces
        .filter((ws) => ws.output === output.name)
        .sort((a, b) => a.index - b.index);
      const height = zoom / group.length;
      for (const [row, workspace] of group.entries()) {
        const y = (row + inset) / group.length;
        const tiles = windows.get(workspace.id) ?? [];
        tiles.sort((a, b) => Number(a.floating) - Number(b.floating) || a.id - b.id);
        layouts.push({
          output: output.name,
          workspaceId: workspace.id,
          index: workspace.index,
          name: workspace.name,
          active: workspace.active,
          focused: workspace.focused,
          x: inset,
          y,
          width: zoom,
          height,
          windows: tiles.map(({ id, title, appId, floating, focused, urgent, geometry }) => {
            const left = geometry ? unit(geometry.x / size.width) : 0;
            const top = geometry ? unit(geometry.y / size.height) : 0;
            const right = geometry ? unit((geometry.x + geometry.width) / size.width) : left;
            const bottom = geometry ? unit((geometry.y + geometry.height) / size.height) : top;
            return {
              id,
              ...(title === undefined ? {} : { title }),
              ...(appId === undefined ? {} : { appId }),
              floating,
              focused,
              urgent,
              x: inset + left * zoom,
              y: y + top * height,
              width: Math.max(0, right - left) * zoom,
              height: Math.max(0, bottom - top) * height,
            };
          }),
        });
      }
    }
    return layouts;
  }
}
