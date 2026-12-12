import {
  createDelay,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type Accessor,
} from "@hewel/zgui";
import { registerImageBytes, type ImageHandle } from "@hewel/zgui-services";
import type { ZShellClient } from "./client.ts";
import {
  isDaemonMediaClient,
  mediaDomainFromCommand,
  type DaemonMediaClient,
  type DaemonMediaDomain,
} from "./zgui-media.ts";
import {
  BusRpcError,
  type MediaRef,
  type TopicRemovedNotification,
  type TopicResetNotification,
  type TopicUpdate,
} from "./protocol.ts";

export type MaybeAccessor<T> = T | Accessor<T>;
export type TopicStatus = "idle" | "loading" | "ready" | "removed" | "error";

export interface UseTopicOptions<T> {
  readonly initialData?: T;
  /** Restore initialData on removal. Defaults to true. */
  readonly resetOnRemoved?: boolean;
  /** Resubscribe after not_found or topic removal while a late publisher is expected. */
  readonly retryMissingMs?: MaybeAccessor<number | false>;
  readonly onLiveUpdate?: (update: TopicUpdate<T>) => void;
  readonly onBaselineUpdate?: (update: TopicUpdate<T>) => void;
  readonly onRemoved?: (event: TopicRemovedNotification) => void;
  readonly onReset?: (event: TopicResetNotification) => void;
  readonly onError?: (error: unknown) => void;
}

export interface TopicState<T> {
  readonly data: Accessor<T | undefined>;
  readonly revision: Accessor<number>;
  readonly status: Accessor<TopicStatus>;
  readonly error: Accessor<unknown>;
  readonly sourceBaseline: Accessor<boolean>;
}

export function isTopicMissing(state: TopicState<unknown>): boolean {
  const error = state.error();
  return (
    state.status() === "removed" || (error instanceof BusRpcError && error.code === "not_found")
  );
}

function read<T>(input: MaybeAccessor<T>): T {
  return typeof input === "function" ? (input as Accessor<T>)() : input;
}

function notifyError(listener: ((error: unknown) => void) | undefined, error: unknown): void {
  try {
    listener?.(error);
  } catch {
    // Like the bus client, isolate secondary failures in error observers.
  }
}

// The daemon subscribes per connection/topic, not per listener. Settle the old
// start (including any late unsubscribe) before sending another for that pair.
const pendingStarts = new WeakMap<ZShellClient, Map<string, Promise<void>>>();

function startSubscription(client: ZShellClient, topic: string, start: () => Promise<void>): void {
  let topics = pendingStarts.get(client);
  if (!topics) {
    topics = new Map();
    pendingStarts.set(client, topics);
  }
  const pending = topics.get(topic);
  const next = pending === undefined ? start() : pending.then(start, start);
  topics.set(topic, next);
  const clear = () => {
    if (topics.get(topic) === next) topics.delete(topic);
  };
  void next.then(clear, clear);
}

export function useTopic<T>(
  client: MaybeAccessor<ZShellClient | null | undefined>,
  topic: MaybeAccessor<string | null | undefined>,
  options?: UseTopicOptions<T>,
): TopicState<T> {
  const initialData = options?.initialData;
  const resetOnRemoved = options?.resetOnRemoved ?? true;
  const [data, setData] = createSignal<T>();
  if (initialData !== undefined) setData(() => initialData);
  const [revision, setRevision] = createSignal(0);
  const [status, setStatus] = createSignal<TopicStatus>("idle");
  const [error, setError] = createSignal<unknown>();
  const [sourceBaseline, setSourceBaseline] = createSignal(false);
  const [reconnect, setReconnect] = createSignal(0);

  createEffect(
    () => {
      const scope = {
        client: read(client),
        topic: read(topic),
        active: true,
        unsubscribe: undefined as (() => Promise<void>) | undefined,
      };
      reconnect();
      // Solid 2 tracks ownership in the computation, not in its apply callback.
      onCleanup(() => {
        scope.active = false;
        void scope.unsubscribe?.().catch(() => undefined);
      });
      return scope;
    },
    (scope) => {
      const { client, topic } = scope;
      setData(() => initialData);
      setRevision(0);
      setSourceBaseline(false);
      setError(undefined);
      if (client == null || topic == null) {
        setStatus("idle");
        return;
      }
      setStatus("loading");

      startSubscription(client, topic, async () => {
        if (!scope.active) return;
        // A notification can follow the snapshot on the wire before this await resumes.
        let acceptSnapshot = true;
        let removed = false;
        try {
          const { snapshot, unsubscribe } = await client.subscribe<T>(topic, {
            onUpdate(update) {
              if (!scope.active) return;
              acceptSnapshot = false;
              setData(() => update.data);
              setRevision(update.revision);
              setSourceBaseline(update.source_baseline);
              setStatus("ready");
              if (update.source_baseline) options?.onBaselineUpdate?.(update);
              else options?.onLiveUpdate?.(update);
            },
            onRemoved(event) {
              if (!scope.active) return;
              removed = true;
              if (resetOnRemoved) {
                setData(() => initialData);
                setSourceBaseline(false);
              }
              setStatus("removed");
              options?.onRemoved?.(event);
            },
            onReset(event) {
              if (!scope.active) return;
              acceptSnapshot = false;
              setReconnect((value) => value + 1);
              options?.onReset?.(event);
            },
          });
          if (!scope.active) {
            void unsubscribe().catch(() => undefined);
            return;
          }
          scope.unsubscribe = unsubscribe;
          if (acceptSnapshot) {
            if (!removed || !resetOnRemoved) setData(() => snapshot.data);
            setRevision(snapshot.revision);
            if (!removed) setStatus("ready");
          }
        } catch (cause) {
          if (!scope.active) return;
          setError(() => cause);
          setStatus("error");
          notifyError(options?.onError, cause);
        }
      });
    },
  );

  const state = { data, revision, status, error, sourceBaseline };
  const retryMissingMs = options?.retryMissingMs;
  if (retryMissingMs) {
    // Composed publishers can register after their UI. The bus has no topic-added event.
    const retry = createDelay();
    onCleanup(retry.cancel);
    createEffect(
      () => isTopicMissing(state) && read(retryMissingMs),
      (ms) => {
        retry.cancel();
        if (ms && ms > 0) retry.schedule(ms, () => setReconnect((value) => value + 1));
      },
    );
  }
  return state;
}

export interface DaemonMediaCacheOptions {
  readonly maxEntries?: number;
}

interface DaemonMediaLease {
  readonly src: string;
  release(): void;
}

export interface DaemonMediaCache {
  retain(key: string): DaemonMediaLease | undefined;
  insert(key: string, token: string, handle: ImageHandle): DaemonMediaLease;
  retainTokens(activeTokens: ReadonlySet<string>): void;
  clear(): void;
}

export type DaemonMediaSource = DaemonMediaClient | ZShellClient;

export interface UseDaemonMediaOptions {
  readonly fetchCommand: string;
  readonly domain?: DaemonMediaDomain;
  readonly cache?: DaemonMediaCache;
  readonly onError?: (error: unknown) => void;
}

export interface DaemonMediaState {
  readonly src: Accessor<string | undefined>;
  readonly loading: Accessor<boolean>;
  readonly error: Accessor<unknown>;
}

const MAX_CONCURRENT_MEDIA_FETCHES = 3;
const DEFAULT_MEDIA_CACHE_ENTRIES = 32;

interface CacheEntry {
  readonly token: string;
  readonly handle: ImageHandle;
  refs: number;
  evicted: boolean;
}

/**
 * Bounded session-scoped LRU cache for `zgui-blob://` image handles.
 * Active leases cannot be evicted while mounted; idle entries are released on LRU overflow,
 * `retainTokens`, or `clear`.
 */
export function createDaemonMediaCache(options?: DaemonMediaCacheOptions): DaemonMediaCache {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MEDIA_CACHE_ENTRIES));
  const entries = new Map<string, CacheEntry>();

  function touch(key: string, entry: CacheEntry): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  function evictOverflow(): void {
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (entry.refs > 0) continue;
      entries.delete(key);
      entry.evicted = true;
      entry.handle.release();
    }
  }

  function makeLease(entry: CacheEntry): DaemonMediaLease {
    entry.refs++;
    let released = false;
    return {
      src: entry.handle.src,
      release() {
        if (released) return;
        released = true;
        entry.refs--;
        if (entry.refs === 0) {
          if (entry.evicted) entry.handle.release();
          else evictOverflow();
        }
      },
    };
  }

  return {
    retain(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      touch(key, entry);
      return makeLease(entry);
    },
    insert(key, token, handle) {
      const existing = entries.get(key);
      if (existing !== undefined) {
        handle.release();
        touch(key, existing);
        return makeLease(existing);
      }
      const entry: CacheEntry = { token, handle, refs: 0, evicted: false };
      entries.set(key, entry);
      const lease = makeLease(entry);
      evictOverflow();
      return lease;
    },
    retainTokens(activeTokens) {
      for (const [key, entry] of [...entries]) {
        if (activeTokens.has(entry.token)) continue;
        entries.delete(key);
        entry.evicted = true;
        if (entry.refs === 0) entry.handle.release();
      }
    },
    clear() {
      for (const [key, entry] of [...entries]) {
        entries.delete(key);
        entry.evicted = true;
        if (entry.refs === 0) entry.handle.release();
      }
    },
  };
}

export function encodeFileUrlPath(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

function isImageByteArray(bytes: unknown): bytes is number[] {
  if (!Array.isArray(bytes) || bytes.length === 0) return false;
  for (const byte of bytes) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) return false;
  }
  return true;
}

let nextMediaClientId = 1;
const mediaClientIds = new WeakMap<object, number>();

function getMediaClientId(client: DaemonMediaSource | null | undefined): number {
  if (client == null) return 0;
  let id = mediaClientIds.get(client);
  if (id === undefined) {
    id = nextMediaClientId++;
    mediaClientIds.set(client, id);
  }
  return id;
}

interface QueuedMediaFetch {
  canceled: boolean;
  readonly start: () => void;
}

interface MediaFetchQueue {
  inFlight: number;
  readonly pending: QueuedMediaFetch[];
}

const mediaFetchQueues = new WeakMap<ZShellClient, MediaFetchQueue>();

function getMediaFetchQueue(client: ZShellClient): MediaFetchQueue {
  let queue = mediaFetchQueues.get(client);
  if (queue === undefined) {
    queue = { inFlight: 0, pending: [] };
    mediaFetchQueues.set(client, queue);
  }
  return queue;
}

function pumpMediaFetchQueue(queue: MediaFetchQueue): void {
  while (queue.inFlight < MAX_CONCURRENT_MEDIA_FETCHES && queue.pending.length > 0) {
    const next = queue.pending.shift()!;
    if (next.canceled) continue;
    queue.inFlight++;
    next.start();
  }
}

function scheduleMediaFetch(client: ZShellClient, run: () => Promise<void>): () => void {
  const queue = getMediaFetchQueue(client);
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    queue.inFlight = Math.max(0, queue.inFlight - 1);
    pumpMediaFetchQueue(queue);
  };
  const entry: QueuedMediaFetch = {
    canceled: false,
    start() {
      void run().finally(finish);
    },
  };
  if (queue.inFlight < MAX_CONCURRENT_MEDIA_FETCHES) {
    queue.inFlight++;
    entry.start();
  } else {
    queue.pending.push(entry);
  }
  return () => {
    entry.canceled = true;
    const index = queue.pending.indexOf(entry);
    if (index !== -1) queue.pending.splice(index, 1);
  };
}

export function useDaemonMedia(
  hostClient: MaybeAccessor<DaemonMediaSource | null | undefined>,
  media: MaybeAccessor<MediaRef | null | undefined>,
  options: UseDaemonMediaOptions,
): DaemonMediaState {
  const initialRef = untrack(() => read(media));
  const initialRuntimeSrc =
    initialRef?.kind === "runtime_path" ? encodeFileUrlPath(initialRef.path) : undefined;
  let appliedKey =
    initialRef?.kind === "runtime_path" ? `runtime:${initialRef.revision}:${initialRef.path}` : "";
  // A new runtime file revision must publish even when its URL is unchanged.
  const [src, setSrc] = createSignal<string | undefined>(initialRuntimeSrc, { equals: false });
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  let latestSpec:
    | { readonly kind: "runtime_path"; readonly path: string; readonly revision: number }
    | {
        readonly kind: "blob_handle";
        readonly token: string;
        readonly cacheKey: string;
        readonly client: DaemonMediaSource | null | undefined;
      }
    | undefined;

  const mediaKey = createMemo(() => {
    const ref = read(media);
    if (ref?.kind === "runtime_path") {
      latestSpec = { kind: "runtime_path", path: ref.path, revision: ref.revision };
      return `runtime:${ref.revision}:${ref.path}`;
    }
    if (ref?.kind === "blob_handle") {
      const client = read(hostClient);
      const cacheKey = `${options.fetchCommand}\0${ref.token}`;
      latestSpec = { kind: "blob_handle", token: ref.token, cacheKey, client };
      return `blob:${getMediaClientId(client)}:${ref.token}`;
    }
    latestSpec = undefined;
    return "";
  });

  let currentLease: DaemonMediaLease | undefined;
  const releaseCurrentLease = () => {
    currentLease?.release();
    currentLease = undefined;
  };
  const adoptLease = (nextLease: DaemonMediaLease) => {
    const prevLease = currentLease;
    currentLease = nextLease;
    if (prevLease?.src !== nextLease.src) setSrc(nextLease.src);
    prevLease?.release();
  };
  onCleanup(releaseCurrentLease);

  createEffect(mediaKey, (key) => {
    if (key === appliedKey) return;
    appliedKey = key;
    const input = key ? latestSpec : undefined;
    setError(undefined);
    if (input?.kind === "runtime_path") {
      setSrc(encodeFileUrlPath(input.path));
      releaseCurrentLease();
      setLoading(false);
      return;
    }
    if (input === undefined) {
      setSrc(undefined);
      releaseCurrentLease();
      setLoading(false);
      return;
    }
    const cached = options.cache?.retain(input.cacheKey);
    if (cached !== undefined) {
      adoptLease(cached);
      setLoading(false);
      return;
    }
    const client = input.client;
    if (client == null) {
      setSrc(undefined);
      releaseCurrentLease();
      setLoading(false);
      return;
    }
    if (isDaemonMediaClient(client)) {
      const domain = options.domain ?? mediaDomainFromCommand(options.fetchCommand);
      if (domain === undefined) {
        const cause = new TypeError(`unsupported media fetch command: ${options.fetchCommand}`);
        setError(() => cause);
        setLoading(false);
        notifyError(options.onError, cause);
        return;
      }
      setLoading(true);
      let active = true;
      const request = client.fetchImage(domain, input.token);
      void request.promise.then(
        (nextHandle) => {
          if (!active) {
            // Release handles that resolved right as the effect cleaned up.
            nextHandle.release();
            return;
          }
          const nextLease = options.cache
            ? options.cache.insert(input.cacheKey, input.token, nextHandle)
            : nextHandle;
          adoptLease(nextLease);
          setLoading(false);
        },
        (cause: unknown) => {
          if (!active) return;
          setError(() => cause);
          setLoading(false);
          notifyError(options.onError, cause);
        },
      );
      return () => {
        active = false;
        request.cancel();
      };
    }
    setLoading(true);
    let active = true;
    const cancelQueued = scheduleMediaFetch(client, async () => {
      if (!active) return;
      const lateCached = options.cache?.retain(input.cacheKey);
      if (lateCached !== undefined) {
        adoptLease(lateCached);
        setLoading(false);
        return;
      }
      try {
        const { data } = await client.invokeCommand(options.fetchCommand, [], {
          token: input.token,
        });
        if (!active) return;
        const bytes =
          typeof data === "object" && data !== null && "bytes" in data ? data.bytes : undefined;
        if (!isImageByteArray(bytes)) {
          throw new TypeError("daemon media response must contain a non-empty byte array");
        }
        const nextHandle = registerImageBytes(new Uint8Array(bytes));
        const nextLease = options.cache
          ? options.cache.insert(input.cacheKey, input.token, nextHandle)
          : nextHandle;
        adoptLease(nextLease);
        setLoading(false);
      } catch (cause: unknown) {
        if (!active) return;
        setError(() => cause);
        setLoading(false);
        notifyError(options.onError, cause);
      }
    });
    return () => {
      active = false;
      cancelQueued();
    };
  });

  return { src, loading, error };
}
