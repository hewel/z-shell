/** Length-framed (`0x00` control / `0x01` binary image) client for `z-shelld`'s `media-*.sock`. */

import { getOwner, onCleanup, runWithOwner } from "@hewel/zgui";
import { connectUnixSocket, type HostServiceError, type ImageHandle } from "@hewel/zgui-services";
import { BusRpcError, MAX_SAFE_JS_INT, type ErrorCode } from "./protocol.ts";

export const MEDIA_PROTOCOL_VERSION = 1 as const;
const MAX_CONCURRENT_MEDIA_REQUESTS = 3;

export type DaemonMediaDomain =
  | "notifications"
  | "tray"
  | "clipboard"
  | "plugins.catalog"
  | "theme_assets";

export interface MediaHelloResult {
  readonly protocol_version: number;
  readonly daemon_instance_id: string;
  readonly max_image_bytes: number;
}

export interface MediaImageRequest {
  readonly promise: Promise<ImageHandle>;
  cancel(): void;
}

export interface DaemonMediaClient {
  readonly helloInfo: MediaHelloResult | undefined;
  readonly closed: boolean;
  fetchImage(domain: DaemonMediaDomain, token: string): MediaImageRequest;
  onClose(listener: () => void): () => void;
  close(): void;
}

export interface PendingZguiMediaConnection {
  readonly ready: Promise<DaemonMediaClient>;
  close(): void;
}

export interface ZguiMediaClientOptions {
  readonly onError?: (error: unknown) => void;
}

export function mediaDomainFromCommand(fetchCommand: string): DaemonMediaDomain | undefined {
  switch (fetchCommand) {
    case "notifications.fetch-blob":
      return "notifications";
    case "tray.fetch-blob":
      return "tray";
    case "clipboard.fetch-blob":
      return "clipboard";
    case "theme.fetch-blob":
      return "theme_assets";
    case "plugins.catalog.fetch-blob":
      return "plugins.catalog";
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isDaemonMediaClient(value: unknown): value is DaemonMediaClient {
  return isRecord(value) && "fetchImage" in value && typeof value.fetchImage === "function";
}

interface PendingFetch {
  readonly id: number;
  readonly domain: DaemonMediaDomain;
  readonly token: string;
  readonly resolve: (handle: ImageHandle) => void;
  readonly reject: (reason: unknown) => void;
  sent: boolean;
  canceled: boolean;
}

function isErrorCode(value: unknown): value is ErrorCode {
  return (
    value === "invalid_request" ||
    value === "handshake_required" ||
    value === "version_mismatch" ||
    value === "method_not_found" ||
    value === "invalid_params" ||
    value === "not_found" ||
    value === "already_exists" ||
    value === "permission_denied" ||
    value === "resource_exhausted" ||
    value === "timeout" ||
    value === "disabled" ||
    value === "internal"
  );
}

function makeMediaError(code: unknown, message: unknown): Error {
  const text = typeof message === "string" && message.length > 0 ? message : "media fetch failed";
  return isErrorCode(code) ? new BusRpcError({ code, message: text }) : new Error(text);
}

/**
 * Opens `media-<display>.sock` using `zgui-js` `"length"` framing (`0x00` JSON control,
 * `0x01` encoded binary image) and returns both the handshake promise and a synchronous `close()`
 * handle so callers can abort in-flight handshakes cleanly without leaking the socket.
 */
export function openZguiMediaConnection(
  path: string,
  ticket: string,
  options?: ZguiMediaClientOptions,
): PendingZguiMediaConnection {
  let closeConnection = () => {};
  const ready = new Promise<DaemonMediaClient>((resolveConnect, rejectConnect) => {
    const closeListeners = new Set<() => void>();
    const pendingById = new Map<number, PendingFetch>();
    const queue: PendingFetch[] = [];
    let nextId = 1;
    let inFlight = 0;
    let awaitingBinaryForId: number | null = null;
    let helloInfo: MediaHelloResult | undefined;
    let settledConnect = false;
    let closed = false;

    const notifyError = (error: unknown) => {
      try {
        options?.onError?.(error);
      } catch {
        // Error observers must not interrupt teardown.
      }
    };

    const failPending = (reason: Error) => {
      for (const entry of queue.splice(0)) {
        if (!entry.canceled) entry.reject(reason);
      }
      for (const entry of pendingById.values()) {
        if (!entry.canceled) entry.reject(reason);
      }
      pendingById.clear();
      inFlight = 0;
      awaitingBinaryForId = null;
    };

    const emitClose = () => {
      const listeners = [...closeListeners];
      closeListeners.clear();
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Deliver close to every observer even if one throws.
        }
      }
    };

    const failAndClose = (reason: Error, report = true) => {
      if (closed) return;
      closed = true;
      if (report) notifyError(reason);
      if (!settledConnect) {
        settledConnect = true;
        rejectConnect(reason);
      }
      failPending(reason);
      socket.close();
      emitClose();
    };

    const pump = () => {
      while (!closed && inFlight < MAX_CONCURRENT_MEDIA_REQUESTS) {
        const next = queue.shift();
        if (next === undefined) break;
        if (next.canceled) continue;
        next.sent = true;
        inFlight++;
        pendingById.set(next.id, next);
        try {
          socket.send(
            JSON.stringify({
              type: "fetch",
              id: next.id,
              domain: next.domain,
              token: next.token,
            }),
          );
        } catch (cause) {
          pendingById.delete(next.id);
          inFlight = Math.max(0, inFlight - 1);
          const err = cause instanceof Error ? cause : new Error(String(cause));
          if (!next.canceled) next.reject(err);
          failAndClose(err);
          return;
        }
      }
    };

    const socket = runWithOwner(null, () =>
      connectUnixSocket(path, {
        framing: "length",
        onMessage(text: string) {
          if (closed) return;
          if (awaitingBinaryForId !== null) {
            failAndClose(new Error("media protocol desync: expected binary image frame"));
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            failAndClose(new Error("media protocol error: malformed JSON frame"));
            return;
          }
          if (!isRecord(parsed)) {
            failAndClose(new Error("media protocol error: expected JSON object frame"));
            return;
          }
          const msg = parsed;
          const type = msg.type;

          if (!settledConnect) {
            if (
              type === "hello_ok" &&
              msg.protocol_version === MEDIA_PROTOCOL_VERSION &&
              typeof msg.daemon_instance_id === "string" &&
              typeof msg.max_image_bytes === "number" &&
              Number.isSafeInteger(msg.max_image_bytes) &&
              msg.max_image_bytes > 0
            ) {
              helloInfo = {
                protocol_version: msg.protocol_version,
                daemon_instance_id: msg.daemon_instance_id,
                max_image_bytes: msg.max_image_bytes,
              };
              settledConnect = true;
              resolveConnect(client);
              return;
            }
            if (type === "error") {
              failAndClose(makeMediaError(msg.code, msg.message));
              return;
            }
            failAndClose(new Error("media protocol error: invalid handshake reply"));
            return;
          }

          if (
            type === "image" &&
            typeof msg.id === "number" &&
            Number.isSafeInteger(msg.id) &&
            msg.id > 0
          ) {
            awaitingBinaryForId = msg.id;
            return;
          }

          if (type === "error") {
            const id = msg.id;
            if (typeof id === "number" && Number.isSafeInteger(id)) {
              const entry = pendingById.get(id);
              if (entry !== undefined) {
                pendingById.delete(id);
                inFlight = Math.max(0, inFlight - 1);
                if (!entry.canceled) entry.reject(makeMediaError(msg.code, msg.message));
                pump();
              }
              return;
            }
            failAndClose(makeMediaError(msg.code, msg.message));
            return;
          }

          failAndClose(new Error("media protocol error: unexpected control frame"));
        },
        onBinaryImage(handle: ImageHandle) {
          if (closed) {
            handle.release();
            return;
          }
          const id = awaitingBinaryForId;
          awaitingBinaryForId = null;
          if (id === null) {
            handle.release();
            failAndClose(new Error("media protocol desync: unexpected binary image frame"));
            return;
          }
          const entry = pendingById.get(id);
          if (entry === undefined) {
            handle.release();
            failAndClose(new Error("media protocol desync: binary image for unknown request id"));
            return;
          }
          pendingById.delete(id);
          inFlight = Math.max(0, inFlight - 1);
          if (entry.canceled) {
            // Release canceled late handles immediately so zgui-host never leaks image handles.
            handle.release();
          } else {
            entry.resolve(handle);
          }
          pump();
        },
        onClose(error: HostServiceError | null) {
          if (closed) return;
          closed = true;
          if (error !== null) notifyError(error);
          const reason = error ?? new Error("z-shell media socket closed");
          if (!settledConnect) {
            settledConnect = true;
            rejectConnect(reason);
          }
          failPending(reason);
          emitClose();
        },
      }),
    );

    const close = () => {
      if (closed) return;
      closed = true;
      const reason = new Error("z-shell media client closed");
      if (!settledConnect) {
        settledConnect = true;
        rejectConnect(reason);
      }
      failPending(reason);
      socket.close();
      emitClose();
    };

    closeConnection = close;

    const client: DaemonMediaClient = {
      get helloInfo() {
        return helloInfo;
      },
      get closed() {
        return closed;
      },
      fetchImage(domain, token) {
        if (closed) {
          return {
            promise: Promise.reject(new Error("z-shell media client is closed")),
            cancel() {},
          };
        }
        const id = nextId++;
        if (id > MAX_SAFE_JS_INT) {
          return {
            promise: Promise.reject(new Error("media request id exceeded MAX_SAFE_JS_INT")),
            cancel() {},
          };
        }
        let resolve!: (handle: ImageHandle) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<ImageHandle>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        const entry: PendingFetch = {
          id,
          domain,
          token,
          resolve,
          reject,
          sent: false,
          canceled: false,
        };
        queue.push(entry);
        pump();
        return {
          promise,
          cancel() {
            if (entry.canceled) return;
            entry.canceled = true;
            if (!entry.sent) {
              const index = queue.indexOf(entry);
              if (index !== -1) queue.splice(index, 1);
            }
            // Keep sent entries in `pendingById` so any arriving 0x01 handle is released cleanly.
            reject(new Error("media fetch canceled"));
          },
        };
      },
      onClose(listener) {
        if (closed) return () => {};
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      },
      close,
    };

    if (getOwner()) onCleanup(close);

    try {
      socket.send(
        JSON.stringify({
          type: "hello",
          protocol_version: MEDIA_PROTOCOL_VERSION,
          ticket,
        }),
      );
    } catch (cause) {
      failAndClose(cause instanceof Error ? cause : new Error(String(cause)));
    }
  });
  return { ready, close: closeConnection };
}

/**
 * Connects to `media-<display>.sock` using `zgui-js` `"length"` framing (`0x00` JSON control,
 * `0x01` encoded binary image) and authenticates with the host-issued `ticket`.
 */
export function connectZguiMediaClient(
  path: string,
  ticket: string,
  options?: ZguiMediaClientOptions,
): Promise<DaemonMediaClient> {
  return openZguiMediaConnection(path, ticket, options).ready;
}
