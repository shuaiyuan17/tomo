// A scripted stand-in for the embedded OpenCode host and for the plugin
// context, in the shapes read from @opencode/sdk 2.5.1. Nothing here decides
// anything: a test pushes events and reads what was called.
// tests/opencode-plugin-contract.test.ts holds the two against the real
// package (every call the fake has, the real host has; every hook the harness
// records, the real context declares).
import { SESSION_NOT_FOUND, type HostJob, type OpencodeHost, type PermissionRule, type RawEvent } from "../../src/runtime/opencode/host.js";
import type { OpencodePluginContext, TomoPlugin } from "../../src/runtime/opencode/plugin.js";

type StreamItem = { event: RawEvent } | { end: true } | { fail: Error };

/** One `events.subscribe()` call: its own queue, opened with `server.connected` as the real stream is. */
class FakeStream implements AsyncIterable<RawEvent> {
  private readonly items: StreamItem[] = [{ event: { type: "server.connected" } }];
  private waiter: (() => void) | undefined;
  returned = false;

  push(item: StreamItem): void {
    this.items.push(item);
    this.waiter?.();
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<RawEvent> {
    return {
      next: async () => {
        // Like the real stream, a waiting read does not end when the subscriber's signal aborts.
        while (this.items.length === 0) await new Promise<void>((resolve) => { this.waiter = resolve; });
        const item = this.items.shift()!;
        if ("fail" in item) throw item.fail;
        if ("end" in item) return { done: true, value: undefined };
        return { done: false, value: item.event };
      },
      return: async () => {
        this.returned = true;
        return { done: true, value: undefined };
      },
    };
  }
}

export class FakeOpencodeHost implements OpencodeHost {
  /** Every call made, in order, as `[dotted path, input]`. */
  readonly calls: Array<[string, unknown]> = [];
  readonly streams: FakeStream[] = [];
  readonly known = new Set<string>();
  readonly environments = new Map<string, Record<string, string>>();
  readonly permissions = new Map<string, PermissionRule[] | undefined>();
  jobs: HostJob[] = [];
  models: Array<{ id: string; providerID: string }> = [];
  closed = false;
  /** What `sessions.get` adds to the id of a known session. */
  readonly info = new Map<string, { model?: { providerID: string; id: string }; location?: { directory?: string } }>();
  /** What `experimental.session.contextUsage` answers; undefined makes it reject. */
  contextWindow: { measured: number; limit: number } | undefined = { measured: 1_000, limit: 200_000 };
  /** When set, the call of that name rejects with it. */
  getError: Error | undefined;
  promptError: Error | undefined;
  interruptError: Error | undefined;
  environmentError: Error | undefined;
  /** When set, `sessions.interrupt` does not settle before it does. */
  interruptGate: Promise<void> | undefined;
  /** When set, `sessions.prompt` does not settle before it does. */
  promptGate: Promise<void> | undefined;
  /** When set, `sessions.prompt` returns the inbox id it is enqueued under, `msg_prompt<n>`, as the real host does. */
  promptIds = false;
  private nextPrompt = 1;
  /** When set, `events.subscribe` throws it once. */
  subscribeError: Error | undefined;
  private nextSession = 1;

  sessions = {
    create: async (input: Parameters<OpencodeHost["sessions"]["create"]>[0]) => {
      this.calls.push(["sessions.create", input]);
      const id = `ses_fake${this.nextSession++}`;
      this.known.add(id);
      this.permissions.set(id, input.permissions);
      this.info.set(id, { ...(input.model ? { model: { providerID: input.model.providerID, id: input.model.id } } : {}), location: input.location });
      return { id };
    },
    get: async (input: { sessionID: string }) => {
      this.calls.push(["sessions.get", input]);
      if (this.getError) throw this.getError;
      if (!this.known.has(input.sessionID)) throw Object.assign(new Error(`Session not found: ${input.sessionID}`), { name: SESSION_NOT_FOUND });
      return { id: input.sessionID, ...this.info.get(input.sessionID) };
    },
    update: async (input: { sessionID: string; permissions: PermissionRule[] }) => {
      this.calls.push(["sessions.update", input]);
      this.permissions.set(input.sessionID, input.permissions);
    },
    switchModel: async (input: { sessionID: string; model: { providerID: string; id: string } }) => {
      this.calls.push(["sessions.switchModel", input]);
      this.info.set(input.sessionID, { ...this.info.get(input.sessionID), model: input.model });
    },
    prompt: async (input: { sessionID: string; text: string }) => {
      this.calls.push(["sessions.prompt", input]);
      const id = `msg_prompt${this.nextPrompt++}`;
      await this.promptGate;
      if (this.promptError) throw this.promptError;
      return this.promptIds ? { id } : {};
    },
    interrupt: async (input: { sessionID: string }) => {
      this.calls.push(["sessions.interrupt", input]);
      await this.interruptGate;
      if (this.interruptError) throw this.interruptError;
      return {};
    },
    environment: async (input: { sessionID: string; variables: Record<string, string> }) => {
      this.calls.push(["sessions.environment", input]);
      if (this.environmentError) throw this.environmentError;
      this.environments.set(input.sessionID, { ...input.variables });
    },
    context: async (input: { sessionID: string }) => {
      this.calls.push(["sessions.context", input]);
      return this.stored.get(input.sessionID) ?? [];
    },
    generate: async (input: { sessionID: string; prompt: string }) => {
      this.calls.push(["sessions.generate", input]);
      if (this.generateError) throw this.generateError;
      return { text: this.generated };
    },
    remove: async (input: { sessionID: string }) => {
      this.calls.push(["sessions.remove", input]);
      this.known.delete(input.sessionID);
    },
  };

  /** What `sessions.context` answers per session: the stored messages with their creation times. */
  readonly stored = new Map<string, Array<{ id: string; type: string; time: { created: number } }>>();
  /** What `sessions.generate` answers. */
  generated = "A summary of the stretch, long enough to be taken as one by the checks.";
  generateError: Error | undefined;

  events = {
    subscribe: (): AsyncIterable<RawEvent> => {
      this.calls.push(["events.subscribe", undefined]);
      if (this.subscribeError) {
        const error = this.subscribeError;
        this.subscribeError = undefined;
        throw error;
      }
      const stream = new FakeStream();
      this.streams.push(stream);
      return stream;
    },
  };

  model = {
    list: async (input: { location: { directory: string } }) => {
      this.calls.push(["model.list", input]);
      return { data: this.models };
    },
  };

  /** Permission questions waiting, as the real host lists them. */
  asked: Array<{ id: string; sessionID: string; action?: string }> = [];
  /** When set, `permission.reply` rejects with it. */
  replyError: Error | undefined;
  /** When set, says for each request whether this `permission.reply` fails. */
  replyFails: ((requestID: string) => boolean) | undefined;
  /** When set, `permission.reply` does not settle before it does. */
  replyHold: Promise<void> | undefined;
  /** When set, `permission.request.list` holds the list it took until it settles. */
  listHold: Promise<void> | undefined;

  permission = {
    request: {
      list: async (input?: { location?: { directory: string } }) => {
        this.calls.push(["permission.request.list", input]);
        const data = [...this.asked];
        await this.listHold;
        return { data };
      },
    },
    reply: async (input: { sessionID: string; requestID: string; decision: "reject" }) => {
      this.calls.push(["permission.reply", input]);
      await this.replyHold;
      if (this.replyError) throw this.replyError;
      if (this.replyFails?.(input.requestID)) throw new Error("the host was busy");
      this.asked = this.asked.filter((request) => request.id !== input.requestID);
    },
  };

  experimental = {
    session: {
      contextUsage: async (input: { sessionID: string }) => {
        this.calls.push(["experimental.session.contextUsage", input]);
        if (!this.contextWindow) throw new Error("no context reading");
        return { window: this.contextWindow };
      },
    },
    job: {
      list: async (input: { sessionID?: string }) => {
        this.calls.push(["experimental.job.list", input]);
        return this.jobs;
      },
      cancel: async (input: { id: string }) => {
        this.calls.push(["experimental.job.cancel", input]);
        this.jobs = this.jobs.filter((job) => job.id !== input.id);
      },
    },
  };

  close = async (): Promise<void> => {
    this.calls.push(["close", undefined]);
    this.closed = true;
    this.endStream();
  };

  /** Send one event to the current subscriber. */
  emit(type: string, data?: Record<string, unknown>): void {
    this.streams.at(-1)?.push({ event: { type, ...(data ? { data } : {}) } });
  }

  /** The current stream ends, as when the host drops a reader. */
  endStream(): void {
    this.streams.at(-1)?.push({ end: true });
  }

  /** The current stream fails. */
  failStream(error: Error): void {
    this.streams.at(-1)?.push({ fail: error });
  }
}

/** The dotted paths of every function on `host`. */
export function callPaths(host: object, prefix = ""): string[] {
  return Object.entries(host).flatMap(([key, value]) => {
    if (typeof value === "function") return [`${prefix}${key}`];
    if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype) return callPaths(value, `${prefix}${key}.`);
    return [];
  });
}

interface RegisteredTool {
  name: string;
  description: string;
  input: unknown;
  options: { namespace?: string; codemode?: unknown };
  execute: (input: unknown, context: { sessionID?: unknown }) => Promise<{ content: unknown }>;
}

/** What a plugin's `setup` registered, and a way to fire each hook as 2.5.1 does. */
export interface PluginHarness {
  /** `"<domain> <name>"` in registration order, e.g. `"tool execute.before"`. */
  order: string[];
  namespaces: Array<{ name: string; description: string }>;
  /** Tools by the id OpenCode gives them: `<namespace>_<name>`. */
  tools: Map<string, RegisteredTool>;
  /**
   * Fire a hook. For `tool execute.before` this is the promise adapter's own
   * behaviour: the callback gets a COPY of the event, and only `tool` and
   * `input` are copied back when it returns. Rejects with what the callback
   * threw.
   */
  fire<E extends Record<string, unknown>>(hook: string, event: E): Promise<E>;
  /** What `setup` returned: OpenCode calls it when it takes the plugin's hooks out of a location. */
  cleanup: () => void;
}

/** Hook names 2.5.1 declares, per domain. The tool domain rejects any other name; the rest accept it silently. */
export const DECLARED_HOOKS: Readonly<Record<string, readonly string[]>> = {
  tool: ["execute.before", "execute.after"],
  session: ["fork", "prompt", "context", "compaction", "generate", "title", "experimental.model.resolve", "model.request", "http.request", "http.response", "experimental.ws.handshake", "experimental.ws.send", "experimental.ws.receive", "retry", "experimental.idle"],
  shell: ["create.before"],
  permission: ["evaluate"],
};

/** The location a harness's setup is for, unless the test names another. */
export const FAKE_LOCATION = "/tomo/fake-location";

/**
 * Run `plugin.setup` against a recording context. `failOn` makes that
 * registration reject (`"tool transform"`), or, as `"tool transform
 * callback"`, makes the transform's own callback throw the way a broken tool
 * definition does.
 */
export async function runPluginSetup(plugin: TomoPlugin, options: { failOn?: string; directory?: string } = {}): Promise<PluginHarness> {
  const callbacks = new Map<string, (event: unknown) => unknown>();
  const harness: PluginHarness = {
    order: [],
    namespaces: [],
    tools: new Map(),
    cleanup: () => {},
    fire: async (hook, event) => {
      const callback = callbacks.get(hook);
      if (!callback) throw new Error(`no ${hook} hook was registered`);
      if (hook === "tool execute.before") {
        const adapted = { ...event };
        await callback(adapted);
        Object.assign(event, { tool: adapted.tool, input: adapted.input });
        return event;
      }
      await callback(event);
      return event;
    },
  };
  const hook = (domain: string) => async (name: string, callback: (event: unknown) => unknown) => {
    const key = `${domain} ${name}`;
    if (!DECLARED_HOOKS[domain]?.includes(name)) throw new Error(`${key} is not a hook of @opencode/plugin 2.5.1`);
    if (options.failOn === key) throw new Error(`registering ${key} failed`);
    harness.order.push(key);
    callbacks.set(key, callback);
    return { dispose: async () => {} };
  };
  const context: OpencodePluginContext = {
    location: { directory: options.directory ?? FAKE_LOCATION },
    tool: {
      hook: hook("tool"),
      transform: async (edit) => {
        if (options.failOn === "tool transform") throw new Error("registering tool transform failed");
        harness.order.push("tool transform");
        edit({
          namespace: (namespace) => { harness.namespaces.push(namespace); },
          add: (tool) => {
            if (options.failOn === "tool transform callback") throw new Error("the tool could not be added");
            const registered = tool as unknown as RegisteredTool;
            const namespace = registered.options?.namespace;
            harness.tools.set(namespace ? `${namespace.replaceAll(".", "_")}_${registered.name}` : registered.name, registered);
          },
        });
        return { dispose: async () => {} };
      },
    },
    session: { hook: hook("session") },
    shell: { hook: hook("shell") },
    permission: { hook: hook("permission") },
  };
  harness.cleanup = await plugin.setup(context);
  return harness;
}
