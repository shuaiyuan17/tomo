/**
 * An in-process stand-in for the Claude Managed Agents API (ManagedApi):
 * sessions with an event history, live streams that only see what happens
 * after they open (no replay, like the real SSE stream), and a scripted
 * agent that reacts to what the client sends.
 */
import type { ManagedApi, ManagedEvent, ManagedSendEvent, ManagedSession, ManagedStream } from "../../src/agent/managed/api.js";

export interface FakeSession {
  id: string;
  status: "idle" | "running" | "rescheduling" | "terminated";
  events: FakeEvent[];
  budgetCents: number | null;
  spentCents: number;
  metadata: Record<string, string>;
  createParams: unknown;
  deleted: boolean;
}


/** An event as the fake records it: every one gets an id (the API's own start event has none). */
export type FakeEvent = ManagedEvent & { id: string };

/** What the scripted agent does when the client sends an event. */
export type AgentScript = (api: FakeManagedApi, session: FakeSession, sent: FakeEvent) => void | Promise<void>;

class Queue implements ManagedStream {
  private items: Array<ManagedEvent | null> = [];
  private waiters: Array<(v: IteratorResult<ManagedEvent>) => void> = [];
  closed = false;
  constructor(private readonly onClose: () => void) {}
  push(ev: ManagedEvent | null): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) {
      if (ev === null) { this.closed = true; w({ done: true, value: undefined }); } else w({ done: false, value: ev });
      return;
    }
    this.items.push(ev);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
    for (const w of this.waiters.splice(0)) w({ done: true, value: undefined });
  }
  [Symbol.asyncIterator](): AsyncIterator<ManagedEvent> {
    return {
      next: () => {
        if (this.items.length > 0) {
          const ev = this.items.shift()!;
          if (ev === null) { this.closed = true; return Promise.resolve({ done: true, value: undefined }); }
          return Promise.resolve({ done: false, value: ev });
        }
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export class FakeManagedApi implements ManagedApi {
  sessions = new Map<string, FakeSession>();
  streams = new Map<string, Set<Queue>>();
  /** Every call, in order: "createSession", "send:user.message", "update", ... */
  calls: string[] = [];
  sent: Array<{ sessionId: string; event: ManagedSendEvent }> = [];
  agents: Array<{ id: string; version: number; params: unknown }> = [];
  environments: Array<{ id: string; params: unknown }> = [];
  script: AgentScript = () => {};
  /** Fail the next openStream calls with this error (a count). */
  failOpens = 0;
  /** Streams that close right after opening (a proxy that keeps dropping them). */
  closeOnOpen = 0;
  /** Runs after each history read, before it returns (to land an event between the snapshot and what follows). */
  afterList?: (sessionId: string) => void;
  /** Holds createSession until resolved (to act while a session is being created). */
  createGate?: Promise<void>;
  private seq = 0;

  nextId(prefix = "sevt"): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  /** A session that already exists (a restart picks it up). */
  addSession(id: string, init: Partial<FakeSession> = {}): FakeSession {
    const s: FakeSession = { id, status: "idle", events: [], budgetCents: 500, spentCents: 0, metadata: {}, createParams: undefined, deleted: false, ...init };
    this.sessions.set(id, s);
    return s;
  }

  /** The agent side: record an event in the history and deliver it to open streams. */
  emit(sessionId: string, ev: Record<string, unknown>): FakeEvent {
    const s = this.sessions.get(sessionId)!;
    // Starting to run takes up what is queued: those messages come back processed first.
    if (ev.type === "session.status_running") {
      for (const queued of s.events.filter((e) => e.type === "user.message" && !e.processed_at)) {
        this.emit(sessionId, { ...queued, processed_at: new Date().toISOString() });
      }
    }
    const full = { id: this.nextId(), processed_at: new Date().toISOString(), ...ev } as unknown as FakeEvent;
    if (full.type === "session.status_idle") s.status = "idle";
    if (full.type === "session.status_running") s.status = "running";
    if (full.type === "session.status_terminated") s.status = "terminated";
    this.store(s, full);
    for (const q of this.streams.get(sessionId) ?? []) q.push(full);
    return full;
  }

  /** The history holds one entry per id, in processed_at order: a re-emitted event (a processed echo) moves to its new place. */
  private store(s: FakeSession, ev: FakeEvent): void {
    const at = s.events.findIndex((e) => e.id === ev.id);
    if (at >= 0) s.events.splice(at, 1);
    s.events.push(ev);
  }

  /** Emit, but only into the history (as if it happened while no stream was open). */
  record(sessionId: string, ev: Record<string, unknown>): FakeEvent {
    const s = this.sessions.get(sessionId)!;
    const full = { id: this.nextId(), processed_at: new Date().toISOString(), ...ev } as unknown as FakeEvent;
    if (full.type === "session.status_idle") s.status = "idle";
    if (full.type === "session.status_running") s.status = "running";
    this.store(s, full);
    return full;
  }

  /** Drop every open stream on the session (a network blip). */
  dropStreams(sessionId: string): void {
    for (const q of [...(this.streams.get(sessionId) ?? [])]) q.push(null);
    this.streams.get(sessionId)?.clear();
  }

  openStreamCount(sessionId: string): number {
    return [...(this.streams.get(sessionId) ?? [])].filter((q) => !q.closed).length;
  }

  async createAgent(params: unknown) {
    this.calls.push("createAgent");
    const agent = { id: `agent_${this.agents.length + 1}`, version: 1, params };
    this.agents.push(agent);
    return { id: agent.id, version: agent.version };
  }

  async updateAgent(id: string, params: unknown) {
    this.calls.push("updateAgent");
    const agent = this.agents.find((a) => a.id === id)!;
    agent.version += 1;
    agent.params = params;
    return { id, version: agent.version };
  }

  async createEnvironment(params: unknown) {
    this.calls.push("createEnvironment");
    const env = { id: `env_${this.environments.length + 1}`, params };
    this.environments.push(env);
    return { id: env.id };
  }

  async createSession(params: { budget?: { max_list_cost: { amount: string } }; metadata?: Record<string, string> }): Promise<ManagedSession> {
    this.calls.push("createSession");
    if (this.createGate) await this.createGate;
    const id = this.nextId("sesn");
    const s = this.addSession(id, { budgetCents: params.budget ? Number(params.budget.max_list_cost.amount) : null, metadata: params.metadata ?? {}, createParams: params });
    return this.view(s);
  }

  async retrieveSession(id: string): Promise<ManagedSession> {
    this.calls.push("retrieve");
    const s = this.sessions.get(id);
    if (!s || s.deleted) throw Object.assign(new Error("not found"), { status: 404 });
    return this.view(s);
  }

  async updateSession(id: string, params: { budget?: { max_list_cost: { amount: string } } | null }): Promise<ManagedSession> {
    this.calls.push(`update:${params.budget ? params.budget.max_list_cost.amount : "none"}`);
    const s = this.sessions.get(id)!;
    if (params.budget) {
      const cap = Number(params.budget.max_list_cost.amount);
      if (cap <= s.spentCents) throw Object.assign(new Error("budget.max_list_cost must be greater than the session's consumed list cost"), { status: 400 });
      s.budgetCents = cap;
    }
    const updated = this.emit(id, { type: "session.updated", ...(params.budget !== undefined ? { budget: params.budget } : {}) });
    await this.script(this, s, updated);
    return this.view(s);
  }

  async deleteSession(id: string): Promise<void> {
    this.calls.push("delete");
    const s = this.sessions.get(id);
    if (!s || s.deleted) throw Object.assign(new Error("not found"), { status: 404 });
    if (s.status === "running") throw Object.assign(new Error("cannot delete while running"), { status: 400 });
    s.deleted = true;
  }

  async listSessions(): Promise<ManagedSession[]> {
    return [...this.sessions.values()].filter((s) => !s.deleted).map((s) => this.view(s));
  }

  /** Answer sends with no `data` (the SDK declares it optional). */
  omitSendIds = false;
  /** Lose the response of the next send of this type (the event still lands). */
  loseResponse?: string;
  /** Hold the next send of this type until released. */
  sendGate?: { type: string; until: Promise<void> };

  async sendEvents(sessionId: string, events: ManagedSendEvent[], _opts?: { noRetry?: boolean }) {
    const gate = this.sendGate;
    if (gate && events.some((e) => e.type === gate.type)) { this.sendGate = undefined; await gate.until; }
    const s = this.sessions.get(sessionId);
    if (!s || s.deleted) throw Object.assign(new Error("not found"), { status: 404 });
    const data: FakeEvent[] = [];
    for (const event of events) {
      this.calls.push(`send:${event.type}`);
      this.sent.push({ sessionId, event });
      const echoed = this.emit(sessionId, { ...event, ...(event.type === "user.message" ? { processed_at: null } : {}) });
      data.push(echoed);
    }
    for (const ev of data) {
      // Queued messages are marked processed once the agent takes them (the script decides when).
      setTimeout(() => { void this.script(this, s, ev); }, 0);
    }
    if (this.omitSendIds) return {} as never;
    if (this.loseResponse && events.some((e) => e.type === this.loseResponse)) {
      this.loseResponse = undefined;
      throw new Error("socket hang up");
    }
    return { data } as never;
  }

  async openStream(sessionId: string): Promise<ManagedStream> {
    this.calls.push("openStream");
    if (this.failOpens > 0) {
      this.failOpens -= 1;
      throw new Error("connection refused");
    }
    const s = this.sessions.get(sessionId);
    if (!s || s.deleted) throw Object.assign(new Error("not found"), { status: 404 });
    let set = this.streams.get(sessionId);
    if (!set) { set = new Set(); this.streams.set(sessionId, set); }
    const q: Queue = new Queue(() => set!.delete(q));
    set.add(q);
    if (this.closeOnOpen > 0) { this.closeOnOpen -= 1; q.push(null); }
    return q;
  }

  async listEvents(sessionId: string): Promise<ManagedEvent[]> {
    this.calls.push("list");
    const s = this.sessions.get(sessionId);
    if (!s || s.deleted) throw Object.assign(new Error("not found"), { status: 404 });
    const snapshot = [...s.events];
    this.afterList?.(sessionId);
    return snapshot;
  }

  private view(s: FakeSession): ManagedSession {
    return {
      id: s.id,
      status: s.status,
      budget: s.budgetCents === null ? null : { type: "limit", max_list_cost: { amount: String(s.budgetCents), currency: "USD" } },
      usage: { list_cost: { amount: String(s.spentCents), currency: "USD" } },
      metadata: s.metadata,
    } as unknown as ManagedSession;
  }
}

/** Send a user message's processed echo, then run a turn: running → agent text → idle end_turn. */
export function replyTurn(api: FakeManagedApi, sessionId: string, sent: FakeEvent, text: string): void {
  api.emit(sessionId, { type: "user.message", id: sent.id, content: (sent as { content?: unknown }).content, processed_at: new Date().toISOString() });
  api.emit(sessionId, { type: "session.status_running" });
  api.emit(sessionId, { type: "agent.message", content: [{ type: "text", text }] });
  api.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "end_turn" }, stop_details: null });
}
