import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "@hewel/zgui";
import type { QuickTasksList } from "../../desktop-widget-layout.ts";
import type { ShellStore } from "../../store.ts";
import type { QuickTasksOperation } from "../../topics.ts";

export interface QuickTasksModel {
  readonly available: Accessor<boolean>;
  readonly list: Accessor<QuickTasksList | undefined>;
  readonly busy: Accessor<boolean>;
  readonly error: Accessor<string | undefined>;
  retry(): void;
  apply(operation: QuickTasksOperation): Promise<boolean>;
}

/** One private model per shell, backed only by the host control channel. */
export function createQuickTasks(store: ShellStore, visible: () => boolean): QuickTasksModel {
  const [list, setList] = createSignal<QuickTasksList>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [reload, setReload] = createSignal(0);
  const client = createMemo(() => {
    const lock = store.sessionLock.data();
    return visible() &&
      lock?.phase === "unlocked" &&
      !lock.sleep_hold &&
      store.hostStatus() === "ready"
      ? store.hostClient()
      : undefined;
  });
  let activeRequest: symbol | undefined;
  let pendingWrite = false;
  createEffect(
    () => {
      const current = client();
      reload();
      const request = Symbol();
      onCleanup(() => {
        activeRequest = undefined;
      });
      return { current, request };
    },
    ({ current, request }) => {
      setList(undefined);
      setError(undefined);
      pendingWrite = false;
      setBusy(false);
      if (!current) return;
      activeRequest = request;
      void store.readQuickTasks().then((result) => {
        if (activeRequest !== request || client() !== current) return;
        if (result.ok) setList(result.value);
        else setError("Couldn’t load tasks");
      });
    },
  );

  return {
    available: () => client() !== undefined,
    list: () => {
      const value = list();
      return client() && activeRequest ? value : undefined;
    },
    busy,
    error,
    retry: () => setReload((value) => value + 1),
    async apply(operation: QuickTasksOperation): Promise<boolean> {
      const current = client();
      const request = activeRequest;
      if (!request || !current || !list() || pendingWrite) return false;
      pendingWrite = true;
      setBusy(true);
      setError(undefined);
      const result = await store.applyQuickTasks(operation);
      if (activeRequest !== request || client() !== current) return false;
      pendingWrite = false;
      setBusy(false);
      if (result.ok) {
        setList(result.value);
        return true;
      }
      setError("Couldn’t confirm task change");
      return false;
    },
  };
}
