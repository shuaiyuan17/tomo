/**
 * The slice of the Claude Managed Agents API (beta) a cloud-hosted task uses,
 * behind one narrow interface so the backend can be driven by a fake in tests.
 *
 * THE API KEY: it is handed to this client explicitly and nowhere else. It
 * must never reach `process.env`: auth.ts gives ANTHROPIC_API_KEY the highest
 * priority, and a key there would silently move every Claude Code session
 * this daemon starts onto API billing. The client is also told not to read
 * any credential, base URL or auth token from the environment.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  AgentCreateParams,
  AgentUpdateParams,
} from "@anthropic-ai/sdk/resources/beta/agents/agents";
import type { EnvironmentCreateParams } from "@anthropic-ai/sdk/resources/beta/environments/environments";
import type {
  BetaManagedAgentsSession,
  SessionCreateParams,
  SessionUpdateParams,
} from "@anthropic-ai/sdk/resources/beta/sessions/sessions";
import type {
  BetaManagedAgentsSessionEvent,
  BetaManagedAgentsStreamSessionEvents,
  EventSendParams,
  BetaManagedAgentsSendSessionEvents,
} from "@anthropic-ai/sdk/resources/beta/sessions/events";

export type ManagedSession = BetaManagedAgentsSession;
export type ManagedEvent = BetaManagedAgentsSessionEvent | BetaManagedAgentsStreamSessionEvents;
export type ManagedSendEvent = EventSendParams["events"][number];

/** An open event stream: iterate it; `close()` ends it (the iterator then finishes). */
export interface ManagedStream extends AsyncIterable<ManagedEvent> {
  close(): void;
}

export interface ManagedApi {
  createAgent(params: AgentCreateParams): Promise<{ id: string; version: number }>;
  updateAgent(id: string, params: AgentUpdateParams): Promise<{ id: string; version: number }>;
  createEnvironment(params: EnvironmentCreateParams): Promise<{ id: string }>;
  createSession(params: SessionCreateParams): Promise<ManagedSession>;
  retrieveSession(id: string): Promise<ManagedSession>;
  updateSession(id: string, params: SessionUpdateParams): Promise<ManagedSession>;
  deleteSession(id: string): Promise<void>;
  /** Sessions this API key can see, newest first, at most `limit`. */
  listSessions(limit: number): Promise<ManagedSession[]>;
  /** `noRetry`: never retried by the SDK (a message must not land twice). */
  sendEvents(sessionId: string, events: ManagedSendEvent[], opts?: { noRetry?: boolean; timeoutMs?: number }): Promise<BetaManagedAgentsSendSessionEvents>;
  /** Open the live stream. Resolves once the connection is up (events after this point are delivered). */
  openStream(sessionId: string): Promise<ManagedStream>;
  /** The full event history, oldest first. */
  listEvents(sessionId: string): Promise<ManagedEvent[]>;
}

/** Not found (deleted or never there). */
export function isNotFound(err: unknown): boolean {
  return err instanceof Anthropic.NotFoundError || (typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404);
}

export const DEFAULT_MANAGED_BASE_URL = "https://api.anthropic.com";

/**
 * The real client. `apiKey` is the only credential it uses: `authToken` is
 * pinned to null and `baseURL` given, so ANTHROPIC_AUTH_TOKEN or
 * ANTHROPIC_BASE_URL in the daemon's environment (a proxy for the local
 * sessions, say) change nothing here.
 */
export function createSdkManagedApi(opts: { apiKey: string; baseURL?: string; fetch?: typeof fetch }): ManagedApi {
  const client = new Anthropic({
    apiKey: opts.apiKey,
    authToken: null,
    baseURL: opts.baseURL ?? DEFAULT_MANAGED_BASE_URL,
    maxRetries: 2,
    // A session's create call carries a repository's GitHub token: the SDK
    // must never write a request out, whatever ANTHROPIC_LOG says, nor put
    // one in a trace span.
    logLevel: "off",
    openTelemetry: false,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const beta = client.beta;
  return {
    createAgent: async (params) => {
      const agent = await beta.agents.create(params);
      return { id: agent.id, version: agent.version };
    },
    updateAgent: async (id, params) => {
      const agent = await beta.agents.update(id, params);
      return { id: agent.id, version: agent.version };
    },
    createEnvironment: async (params) => {
      const env = await beta.environments.create(params);
      return { id: env.id };
    },
    // Never retried: a retry after a lost response would create a second session.
    createSession: (params) => beta.sessions.create(params, { maxRetries: 0 }),
    retrieveSession: (id) => beta.sessions.retrieve(id),
    updateSession: (id, params) => beta.sessions.update(id, params),
    deleteSession: async (id) => { await beta.sessions.delete(id); },
    listSessions: async (limit) => {
      const out: ManagedSession[] = [];
      for await (const s of beta.sessions.list({ limit: Math.min(limit, 100) })) {
        out.push(s);
        if (out.length >= limit) break;
      }
      return out;
    },
    sendEvents: (sessionId, events, opts) => beta.sessions.events.send(sessionId, { events }, {
      ...(opts?.noRetry ? { maxRetries: 0 } : {}),
      ...(opts?.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    }),
    openStream: async (sessionId) => {
      const stream = await beta.sessions.events.stream(sessionId);
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator]() as AsyncIterator<ManagedEvent>,
        close: () => stream.controller.abort(),
      };
    },
    listEvents: async (sessionId) => {
      const out: ManagedEvent[] = [];
      for await (const ev of beta.sessions.events.list(sessionId, { order: "asc" })) out.push(ev);
      return out;
    },
  };
}
