import {
  FixtureTransport,
  METHODS,
  PROTOCOL_VERSION,
  ZShellClient,
  type BusHelloResult,
  type ClientOptions,
  type ClientRequestFrame,
  type CommandInvokeResult,
  type FixtureOptions,
  type RpcErrorPayload,
} from "../src/index.ts";

export interface MockTopicEntry {
  readonly topicInstanceId: number;
  revision: number;
  data: unknown;
  readonly history: unknown[];
}

export interface MockCommandReply {
  readonly call_id: number;
  readonly result?: CommandInvokeResult;
  readonly error?: string;
}

export interface MockBusOptions extends FixtureOptions {
  readonly hello?: Partial<BusHelloResult>;
  readonly initialTopics?: Readonly<Record<string, unknown>>;
  readonly topicRevisions?: Readonly<Record<string, number>>;
  readonly unknownMethodError?: boolean;
  readonly onRequest?: (
    request: ClientRequestFrame,
  ) => { readonly result: unknown } | { readonly error: RpcErrorPayload } | undefined;
}

export function createMockBusFixture(options: MockBusOptions = {}) {
  const hello: BusHelloResult = {
    protocol_version: PROTOCOL_VERSION,
    daemon_version: "0.1.0-fixture",
    daemon_instance_id: "daemon-fixture",
    client_id: 1,
    role: "public",
    media_dir: "/tmp/z-shell-media",
    ...options.hello,
  };

  let nextTopicId = 1;
  let nextCallId = 1;
  const topics = new Map<string, MockTopicEntry>();
  const replies = new Map<number, MockCommandReply>();
  const pendingReplies = new Map<number, (reply: MockCommandReply) => void>();
  const waiters = new Map<
    string,
    Set<{
      predicate?: (data: unknown, rev: number) => boolean;
      resolve: (data: unknown) => void;
    }>
  >();

  const ensureTopic = (name: string, data: unknown = {}, revision = 1): MockTopicEntry => {
    let entry = topics.get(name);
    if (!entry) {
      entry = { topicInstanceId: nextTopicId++, revision, data, history: [] };
      topics.set(name, entry);
    }
    return entry;
  };

  for (const [topic, data] of Object.entries(options.initialTopics ?? {})) {
    ensureTopic(topic, data, options.topicRevisions?.[topic] ?? 1);
  }

  const notify = (topic: string, entry: MockTopicEntry) => {
    const set = waiters.get(topic);
    if (!set) return;
    for (const w of [...set]) {
      if (!w.predicate || w.predicate(entry.data, entry.revision)) {
        set.delete(w);
        w.resolve(entry.data);
      }
    }
    if (set.size === 0) waiters.delete(topic);
  };

  const transport = new FixtureTransport((frame) => {
    const custom = options.onRequest?.(frame);
    if (custom !== undefined) return custom;
    const params = (frame.params ?? {}) as Record<string, unknown>;
    switch (frame.method) {
      case METHODS.BUS_HELLO:
        return { result: hello };
      case METHODS.TOPIC_SUBSCRIBE: {
        const topic = String(params.topic);
        const entry = ensureTopic(topic);
        return {
          result: {
            daemon_instance_id: hello.daemon_instance_id,
            topic_instance_id: entry.topicInstanceId,
            topic,
            revision: entry.revision,
            data: entry.data,
          },
        };
      }
      case METHODS.TOPIC_REGISTER:
      case METHODS.TOPIC_PUBLISH: {
        const topic = String(params.topic);
        const isRegister = frame.method === METHODS.TOPIC_REGISTER;
        const data = isRegister ? params.initial : params.data;
        const entry = ensureTopic(topic, data, 0);
        entry.revision = isRegister ? 1 : entry.revision + 1;
        entry.data = data;
        entry.history.push(data);
        notify(topic, entry);
        return {
          result: isRegister
            ? { topic_instance_id: entry.topicInstanceId, revision: entry.revision }
            : { revision: entry.revision },
        };
      }
      case METHODS.TOPIC_UNSUBSCRIBE:
      case METHODS.TOPIC_UNREGISTER:
      case METHODS.COMMAND_REGISTER:
      case METHODS.COMMAND_UNREGISTER:
        return { result: {} };
      case METHODS.COMMAND_REPLY: {
        const reply = params as unknown as MockCommandReply;
        replies.set(reply.call_id, reply);
        pendingReplies.get(reply.call_id)?.(reply);
        pendingReplies.delete(reply.call_id);
        return { result: {} };
      }
      default:
        return options.unknownMethodError
          ? { error: { code: "method_not_found", message: `unknown ${frame.method}` } }
          : { result: {} };
    }
  }, options);

  return {
    hello,
    transport,
    topics,
    replies,
    connect: (clientName?: string, clientOptions?: ClientOptions) =>
      ZShellClient.connect(transport, clientName, clientOptions),
    emitTopicUpdate(
      topic: string,
      data: unknown,
      opts?: { readonly revision?: number; readonly sourceBaseline?: boolean },
    ) {
      const entry = ensureTopic(topic, data, 0);
      const revision = opts?.revision ?? entry.revision + 1;
      if (revision >= entry.revision) {
        entry.revision = revision;
        entry.data = data;
      }
      transport.emitTopicUpdate({
        daemon_instance_id: hello.daemon_instance_id,
        topic_instance_id: entry.topicInstanceId,
        topic,
        revision,
        source_baseline: opts?.sourceBaseline ?? false,
        data,
      });
      return revision;
    },
    dispatchCommand(
      name: string,
      opts?: {
        readonly args?: readonly string[];
        readonly payload?: unknown;
        readonly callId?: number;
      },
    ) {
      const call_id = opts?.callId ?? nextCallId++;
      const promise = new Promise<MockCommandReply>((resolve) => {
        pendingReplies.set(call_id, resolve);
      });
      transport.emitCommandDispatch({
        call_id,
        name,
        args: opts?.args ?? [],
        ...(opts?.payload !== undefined ? { payload: opts.payload } : {}),
      });
      return promise;
    },
    waitForTopic<T = unknown>(topic: string, predicate?: (data: T, revision: number) => boolean) {
      const existing = topics.get(topic);
      if (existing && (!predicate || predicate(existing.data as T, existing.revision))) {
        return Promise.resolve(existing.data as T);
      }
      return new Promise<T>((resolve) => {
        const set = waiters.get(topic) ?? new Set();
        waiters.set(topic, set);
        set.add({
          ...(predicate ? { predicate: (data, rev) => predicate(data as T, rev) } : {}),
          resolve: (data) => resolve(data as T),
        });
      });
    },
  };
}
