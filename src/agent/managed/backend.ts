/**
 * A task whose turns run on Claude Managed Agents (beta): the agent loop and
 * a fresh Linux sandbox in Anthropic's cloud. Tomo stays the client: it
 * opens the session's event stream, and when the agent calls one of its
 * task_* tools (declared as custom tools) it runs the same handler a local
 * task would, here, and sends the result back. Nothing listens for inbound
 * connections.
 *
 * One turn = from the user.message the service hands over to the session's
 * next idle that is not waiting on us (`requires_action`). On every connect
 * the stream is opened first and the history read after, de-duplicated by
 * event id (the stream does not replay), so a dropped connection or a
 * restart picks the session up where it is and never sends the same
 * message or runs the same tool call twice:
 * - a custom tool call with no result in the history is run (or, when this
 *   process already ran it, its stored result is sent again);
 * - one that was mid-run when the process died is answered as "may or may
 *   not have taken effect", never run a second time;
 * - a remote turn still running is drained before anything new is sent.
 *
 * The API key is read from the keychain per client and handed to the SDK
 * client explicitly (see ./api.ts): never put in process.env.
 */
import { createHash } from "node:crypto";
import { log } from "../../logger.js";
import { MODEL_ALIASES, normalizeModelId } from "../../models.js";
import { registerSecretValue } from "../../credentials/redactor.js";
import type { BackendRecord, BackendTurn, TaskBackend } from "../subsessions/backend.js";
import type { TaskTurnOutcome } from "../subsessions/service.js";
import type { ManagedRemoteState, SubsessionRecord } from "../subsessions/types.js";
import { createSdkManagedApi, isNotFound, type ManagedApi, type ManagedEvent, type ManagedStream } from "./api.js";
import type { AgentSpec, ManagedProvisioner } from "./provision.js";
import { runTaskTool, type TaskToolDefinition, type ToolResultText } from "./tools.js";

export interface ManagedBackendConfig {
  /** Keychain item (credential broker name) holding the Anthropic API key. */
  credentialName: string;
  /** Model for a task that names none. */
  defaultModel: string;
  /** Each owner go-ahead past a budget pause raises the cap by this much, in US cents. */
  budgetStepCents: number;
  /** API base URL (default https://api.anthropic.com). */
  baseURL?: string;
}

export interface ManagedUsage {
  /** List cost added since the last reading, in US cents (never negative). */
  deltaCents: number;
  /** The session's list cost so far, in US cents. */
  spentCents: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ManagedBackendDeps {
  config(): ManagedBackendConfig;
  /** The API key from the keychain; null when there is none. */
  readApiKey(name: string): Promise<string | null>;
  /** Tests inject a fake; default: the real SDK client. */
  createApi?(opts: { apiKey: string; baseURL?: string }): ManagedApi;
  provisioner: ManagedProvisioner;
  /** The agent's system prompt and custom tool declarations. */
  agentSpec(): AgentSpec;
  /** The task_* tools bound to one task's key (buildTaskSelfTools with `managed`). */
  tools(key: string): readonly TaskToolDefinition[];
  getRecord(id: string): SubsessionRecord | undefined;
  /** Change the record's remote state (persisted before it returns); undefined when there is no such record. */
  updateRemote(id: string, patch: (remote: ManagedRemoteState) => void): ManagedRemoteState | undefined;
  /** A tool call ran on the task (the no-progress count). */
  noteToolUse?(key: string): void;
  /** What a turn cost (read from the session after each turn). */
  onUsage?(record: BackendRecord, usage: ManagedUsage): void;
  /** The platform compacted the session's context. */
  onCompacted?(record: BackendRecord): void;
  /** How long the stream may stay silent before the session is looked at again (ms). */
  quietMs?: number;
  /** Pause between reconnect attempts (ms, doubled each time). */
  reconnectDelayMs?: number;
  sleep?(ms: number): Promise<void>;
}

/** Something about the setup, not the turn: no key, no record. */
export class ManagedUnavailableError extends Error {}

const RECONNECT_TRIES = 5;
const DEFAULT_QUIET_MS = 5 * 60_000;
const DEFAULT_RECONNECT_MS = 1_000;
const RESULT_MAX = 100_000;

/** What a restart that died mid-call tells the agent about that call. */
export const UNCERTAIN_RESULT = "Tomo restarted while this call was running, so it may or may not have taken effect. Check with task_status before calling it again.";

interface TurnControl {
  stopRequested: boolean;
  stopDeadline?: number;
  stream?: ManagedStream;
}

type Status = "idle" | "running" | "rescheduling" | "terminated" | undefined;

/** What one runTurn has learned about the session so far. */
class SessionView {
  seen = new Set<string>();
  /** The id of the newest event folded in (in history order). */
  lastId: string | undefined;
  answered = new Set<string>();
  pending = new Map<string, { id: string; name: string; input: unknown }>();
  confirmations = new Map<string, string>();
  confirmed = new Set<string>();
  status: Status;
  stop: string | undefined;
  /** Ids the send of our user.message returned. */
  sentIds = new Set<string>();
  sent = false;
  /** Sent, and no idle since: only an idle that comes after our message can end the turn. */
  awaitingIdle = false;
  /** Our message's echo has been seen (queued or processed). */
  echoed = false;
  /** Our message was taken up (its echo came back processed, or the session ran after it): what follows belongs to this turn. */
  processed = false;

  /**
   * Before a pass through the history: the order-dependent state is derived
   * again from the history, start to end, so the view ends where it ends
   * (an event seen earlier is re-applied in its place, never on top).
   */
  resetOrdered(): void {
    this.status = undefined;
    this.stop = undefined;
    this.processed = this.sent && this.sentIds.size === 0;
    this.echoed = this.processed;
    this.awaitingIdle = this.sent;
    this.resuming = false;
  }
  /** A budget raise was just made: the stale budget_reached idle does not count until the session runs again. */
  resuming = false;
  texts: string[] = [];
  error: string | undefined;
  terminated = false;
  usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
}

export class ManagedBackend implements TaskBackend {
  readonly kind = "managed" as const;
  private client: { key: string; api: ManagedApi } | undefined;
  private readonly turns = new Map<string, TurnControl>();

  constructor(private readonly deps: ManagedBackendDeps) {}

  /** The client, made with the key as it is in the keychain now (a replaced key makes a new one). */
  async api(): Promise<ManagedApi> {
    const cfg = this.deps.config();
    const key = await this.deps.readApiKey(cfg.credentialName);
    if (!key) throw new ManagedUnavailableError(`no Anthropic API key in the keychain under "${cfg.credentialName}"`);
    if (this.client?.key === key) return this.client.api;
    registerSecretValue(key, cfg.credentialName);
    const api = (this.deps.createApi ?? createSdkManagedApi)({ apiKey: key, ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}) });
    this.client = { key, api };
    return api;
  }

  /** The model id a task runs: its own (alias or id), else the configured default. */
  modelFor(record: Pick<SubsessionRecord, "model">): string {
    const name = (record.model ?? this.deps.config().defaultModel).trim();
    return normalizeModelId(MODEL_ALIASES[name] ?? name);
  }

  hasTurnInFlight(record: BackendRecord): boolean {
    return this.turns.has(record.id);
  }

  hasSession(record: BackendRecord): boolean {
    const r = this.deps.getRecord(record.id) ?? record;
    return !!r.remote?.sessionId && !r.remote.deleted;
  }

  /** A remote session is created on the first turn; nothing to set up before. */
  ensureSession(): void {}

  /** The record keeps the session id; the session itself is deleted when the task ends (deleteRemote). */
  unlinkSession(): void {}

  /** The platform compacts on its own: no reading, so the service never asks for a /compact turn. */
  contextUsage(): undefined {
    return undefined;
  }

  async stop(record: BackendRecord, timeoutMs: number): Promise<void> {
    // Marked first: a turn still creating its session sends nothing once it sees this.
    const ctl = this.turns.get(record.id);
    if (ctl) {
      ctl.stopRequested = true;
      ctl.stopDeadline = Date.now() + timeoutMs;
    }
    const sessionId = (this.deps.getRecord(record.id) ?? record).remote?.sessionId;
    if (sessionId) {
      try {
        const api = await this.api();
        await api.sendEvents(sessionId, [{ type: "user.interrupt" }]);
      } catch (err) {
        log.warn({ err: errText(err), id: record.id }, "Managed task: interrupt failed");
      }
    }
    // The running turn drains to idle and returns `stopped`; wait for it, bounded.
    const end = Date.now() + timeoutMs;
    while (this.turns.has(record.id) && Date.now() < end) await this.sleep(100);
    const still = this.turns.get(record.id);
    if (still) still.stream?.close();
  }

  /** The task ended: its remote session goes (TaskBackend.release). */
  async release(record: BackendRecord): Promise<void> {
    await this.deleteRemote(record);
  }

  /**
   * Before the service plans a turn: a message whose send may have reached
   * the session without this process recording it (a crash, a lost
   * response) is looked up in the session's history, so what reached the
   * session is never planned again.
   */
  async prepare(record: BackendRecord): Promise<void> {
    const remote = this.deps.getRecord(record.id)?.remote;
    if (!remote?.pendingSend || !remote.sessionId || remote.deleted) return;
    const api = await this.api();
    const history = await api.listEvents(remote.sessionId);
    this.reconcileSend(record, history);
  }

  /** Settle a recorded pendingSend against the history: delivered when its message is there. */
  private reconcileSend(record: BackendRecord, history: readonly ManagedEvent[]): void {
    const pending = this.deps.getRecord(record.id)?.remote?.pendingSend;
    if (!pending) return;
    const arrived = findSent(history, pending) !== undefined;
    this.deps.updateRemote(record.id, (r) => {
      if (arrived) {
        if (pending.start) r.startSent = true;
        if (pending.throughSeq !== undefined) r.deliveredThrough = Math.max(r.deliveredThrough ?? 0, pending.throughSeq);
      }
      delete r.pendingSend;
    });
    log.info({ id: record.id, arrived }, "Managed task: settled a send whose result was not recorded");
  }

  /**
   * Delete the remote session (its history, events and sandbox): the task
   * ended. Interrupts it first when it is still running. Idempotent.
   */
  async deleteRemote(record: BackendRecord): Promise<boolean> {
    const remote = (this.deps.getRecord(record.id) ?? record).remote;
    if (!remote?.sessionId || remote.deleted) return true;
    const api = await this.api();
    try {
      let session = await api.retrieveSession(remote.sessionId);
      if (session.status === "running" || session.status === "rescheduling") {
        await api.sendEvents(remote.sessionId, [{ type: "user.interrupt" }]).catch(() => undefined);
        for (let i = 0; i < 50 && (session.status === "running" || session.status === "rescheduling"); i++) {
          await this.sleep(200);
          session = await api.retrieveSession(remote.sessionId);
        }
      }
      await api.deleteSession(remote.sessionId);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    this.deps.updateRemote(record.id, (r) => { r.deleted = true; });
    log.info({ id: record.id, sessionId: remote.sessionId }, "Managed task: remote session deleted");
    return true;
  }

  async runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome> {
    // The platform compacts the context itself; a /compact turn has nothing to do.
    if (turn.bare) return { ok: true };
    if (this.turns.has(record.id)) return { ok: false, failure: { detail: "a turn is already running on this task" } };
    const ctl: TurnControl = { stopRequested: false };
    this.turns.set(record.id, ctl);
    try {
      return await this.turn(record, turn, ctl);
    } catch (err) {
      log.warn({ err: errText(err), id: record.id }, "Managed task turn failed");
      return { ok: false, failure: { detail: errText(err).slice(0, 300) } };
    } finally {
      ctl.stream?.close();
      this.turns.delete(record.id);
    }
  }

  private async turn(record: BackendRecord, turn: BackendTurn, ctl: TurnControl): Promise<TaskTurnOutcome> {
    const api = await this.api();
    if (ctl.stopRequested) return { ok: false, stopped: true };
    const sessionId = await this.ensureRemote(api, record);
    if (ctl.stopRequested) return { ok: false, stopped: true };
    const tools = this.deps.tools(record.sessionKey);
    const view = new SessionView();
    const spentBefore = this.deps.getRecord(record.id)?.remote?.spentCents ?? 0;
    let raised = false;
    // Connects in a row that brought nothing new (a server that keeps closing the stream).
    let tries = 0;
    let first = true;
    for (;;) {
      // (Re)connect: stream first, then history, de-duplicated by id.
      const seenBefore = view.seen.size;
      let iterator: AsyncIterator<ManagedEvent>;
      try {
        ctl.stream?.close();
        const stream = await api.openStream(sessionId);
        ctl.stream = stream;
        iterator = stream[Symbol.asyncIterator]();
        const history = await api.listEvents(sessionId);
        if (first) this.reconcileSend(record, history);
        view.resetOrdered();
        for (const ev of history) this.see(record, view, ev, false);
        if (first && view.status === undefined) {
          // A session with no status event yet (just created): ask it.
          const session = await api.retrieveSession(sessionId);
          view.status = session.status;
        }
        first = false;
      } catch (err) {
        if (isNotFound(err)) return this.gone(record);
        if (++tries > RECONNECT_TRIES) return { ok: false, failure: { detail: `lost the connection to the cloud session: ${errText(err).slice(0, 200)}` } };
        await this.sleep((this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS) * 2 ** (tries - 1));
        continue;
      }
      // Drive the session from what is known, then wait for the next event.
      let ended = false;
      for (;;) {
        const done = await this.step(api, sessionId, record, turn, ctl, view, tools, raised);
        if (done === "raised") { raised = true; continue; }
        if (done) return await this.finish(api, sessionId, record, view, done, spentBefore);
        const next = await this.nextEvent(iterator, ctl);
        if (next === "quiet") break;
        if (next === "ended") { ended = true; break; }
        this.see(record, view, next, true);
      }
      if (view.terminated) return this.gone(record);
      if (ctl.stopRequested && ctl.stopDeadline !== undefined && Date.now() > ctl.stopDeadline) return { ok: false, stopped: true };
      // A quiet stream is looked at again freely (a long tool call); a stream
      // the server closed with nothing new, repeatedly, is given up on.
      if (view.seen.size > seenBefore || !ended) tries = 0;
      else {
        if (++tries > RECONNECT_TRIES) return { ok: false, failure: { detail: "lost the connection to the cloud session: the stream kept closing" } };
        await this.sleep((this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS) * 2 ** (tries - 1));
      }
    }
  }

  /** Create the remote session when the task has none. Its id is written to the record before anything is sent to it. */
  private async ensureRemote(api: ManagedApi, record: BackendRecord): Promise<string> {
    const current = this.deps.getRecord(record.id);
    if (!current) throw new ManagedUnavailableError("no task record");
    const remote = current.remote ?? { budgetCents: 0 };
    if (remote.sessionId && !remote.deleted) return remote.sessionId;
    if (!(remote.budgetCents > 0)) throw new ManagedUnavailableError("the task has no budget");
    const agent = await this.deps.provisioner.ensure(api, this.deps.agentSpec());
    const model = this.modelFor(current);
    const effort = current.effort && ["low", "medium", "high", "xhigh", "max"].includes(current.effort) ? current.effort as "low" | "medium" | "high" | "xhigh" | "max" : undefined;
    const session = await api.createSession({
      agent: { type: "agent_with_overrides", id: agent.agentId, version: agent.agentVersion, model: { id: model, ...(effort ? { effort } : {}) } },
      environment_id: agent.environmentId,
      title: `${current.id}: ${current.title}`.slice(0, 200),
      budget: { type: "limit", max_list_cost: { amount: String(remote.budgetCents), currency: "USD" } },
      // Which install and task it belongs to (one API key can serve several), for finding it from the Console.
      metadata: { tomoTask: current.id, tomoInstall: this.deps.provisioner.installId() },
    });
    this.deps.updateRemote(record.id, (r) => {
      r.sessionId = session.id;
      r.agentId = agent.agentId;
      r.agentVersion = agent.agentVersion;
      r.environmentId = agent.environmentId;
      r.model = model;
      delete r.deleted;
    });
    log.info({ id: record.id, sessionId: session.id, model }, "Managed task: remote session created");
    return session.id;
  }

  /** Fold one event into the view. `live`: it came on the stream (counted as work now). */
  private see(record: BackendRecord, view: SessionView, ev: ManagedEvent, live: boolean): void {
    const id = (ev as { id?: string }).id;
    const fresh = !id || !view.seen.has(id);
    if (id) { view.seen.add(id); view.lastId = id; }
    // Order-dependent state: applied every time, in order (resetOrdered).
    switch (ev.type) {
      case "user.message":
        // A queued message is echoed twice under one id: first unprocessed,
        // then processed. Only once it is taken up does what follows belong
        // to this turn (an idle in between is the earlier work's).
        if (view.sentIds.has(ev.id)) {
          view.echoed = true;
          if (ev.processed_at) view.processed = true;
        }
        return;
      case "session.status_running":
        view.status = "running";
        view.resuming = false;
        // The session starting to run after our message was queued: it took it up.
        if (view.echoed) view.processed = true;
        return;
      case "session.status_rescheduled":
        view.status = "rescheduling";
        return;
      case "session.status_idle":
        view.status = "idle";
        view.stop = ev.stop_reason.type;
        if (!view.sent || view.processed) view.awaitingIdle = false;
        view.resuming = false;
        return;
      case "session.updated":
        // A budget raise resumes paused work by itself: until the session
        // runs (or idles) again, the budget_reached idle before it is stale.
        if ("budget" in ev && ev.budget) view.resuming = true;
        return;
      case "session.status_terminated":
      case "session.deleted":
        view.status = "terminated";
        view.terminated = true;
        return;
      default:
        break;
    }
    if (!fresh) return;
    switch (ev.type) {
      case "agent.custom_tool_use":
        if (!view.answered.has(ev.id)) view.pending.set(ev.id, { id: ev.id, name: ev.name, input: ev.input });
        break;
      case "user.custom_tool_result":
        view.answered.add(ev.custom_tool_use_id);
        view.pending.delete(ev.custom_tool_use_id);
        this.forgetResult(record, ev.custom_tool_use_id);
        break;
      case "agent.tool_use":
      case "agent.mcp_tool_use":
        if (live) this.deps.noteToolUse?.(record.sessionKey);
        if (ev.evaluated_permission === "ask" && !view.confirmed.has(ev.id)) view.confirmations.set(ev.id, ev.name);
        break;
      case "user.tool_confirmation":
        view.confirmed.add(ev.tool_use_id);
        view.confirmations.delete(ev.tool_use_id);
        break;
      case "agent.message":
        if (view.processed) for (const block of ev.content) if (block.type === "text") view.texts.push(block.text);
        break;
      case "agent.thread_context_compacted":
        if (live) this.deps.onCompacted?.(record);
        break;
      case "session.error":
        if (view.processed) view.error = errorText(ev.error);
        break;
      case "span.model_request_end":
        if (view.processed && ev.model_usage) {
          view.usage.input += ev.model_usage.input_tokens ?? 0;
          view.usage.output += ev.model_usage.output_tokens ?? 0;
          view.usage.cacheRead += ev.model_usage.cache_read_input_tokens ?? 0;
          view.usage.cacheCreation += ev.model_usage.cache_creation_input_tokens ?? 0;
        }
        break;
      case "session.usage": {
        const cents = centsOf(ev.usage.list_cost?.amount);
        if (cents !== undefined) this.deps.updateRemote(record.id, (r) => { r.spentCents = Math.max(r.spentCents ?? 0, cents); });
        break;
      }
      default:
        break;
    }
  }

  /**
   * One decision on the session as the view has it: answer what waits on
   * us, send the turn's message once the session is settled, or say the
   * turn is over. Returns a finish reason, "raised" after a budget raise, or
   * undefined to wait for the next event.
   */
  private async step(
    api: ManagedApi, sessionId: string, record: BackendRecord, turn: BackendTurn, ctl: TurnControl,
    view: SessionView, tools: readonly TaskToolDefinition[], raised: boolean,
  ): Promise<FinishReason | "raised" | undefined> {
    if (view.terminated) return "gone";
    // Waiting on us: custom tool calls first, in order.
    for (const call of [...view.pending.values()]) {
      const result = ctl.stopRequested ? { text: "The owner stopped this turn; the call was not run.", isError: true } : await this.callTool(record, call, tools);
      await this.sendResult(api, sessionId, record, call.id, result);
      view.pending.delete(call.id);
      view.answered.add(call.id);
    }
    // A built-in tool paused for approval (it should not: the toolset is
    // always_allow): nobody is watching, so it is denied, never left hanging.
    for (const [toolId] of [...view.confirmations]) {
      await api.sendEvents(sessionId, [{ type: "user.tool_confirmation", tool_use_id: toolId, result: "deny", deny_message: "Tool approvals are not available for this task; carry on without it." }]);
      view.confirmations.delete(toolId);
      view.confirmed.add(toolId);
    }
    const settled = view.status === "idle" && view.stop !== "requires_action" && !view.resuming && view.pending.size === 0;
    if (ctl.stopRequested) return settled || view.status === undefined ? "stopped" : undefined;
    if (!view.sent) {
      // Settle what the session was doing before (a remote turn still
      // running after a restart, a tool call left waiting) before anything new.
      if (!settled && view.status !== undefined) return undefined;
      if (view.stop === "budget_reached") {
        if (turn.ownerApproved && !raised) {
          await this.raiseBudget(api, sessionId, record);
          view.resuming = true;
          return "raised";
        }
        return "budget";
      }
      if (turn.resumeOnly) return view.stop === "retries_exhausted" ? "failed" : "done";
      await this.send(api, sessionId, record, turn, view, view.lastId);
      // A stop that came in while the message was on its way: the interrupt
      // may have landed first, so it goes again, after the message.
      if (ctl.stopRequested) await api.sendEvents(sessionId, [{ type: "user.interrupt" }]).catch(() => undefined);
      return undefined;
    }
    if (view.awaitingIdle || !settled) return undefined;
    if (view.stop === "budget_reached") return "budget";
    if (view.stop === "end_turn") return "done";
    if (view.stop === "refusal") return "refused";
    return "failed";
  }

  private async send(api: ManagedApi, sessionId: string, record: BackendRecord, turn: BackendTurn, view: SessionView, lastEventId: string | undefined): Promise<void> {
    // Written before the send: a send that lands while its response is lost
    // (or the process dies) is found in the history later, after the event
    // that was last when it went out (prepare).
    const pending = {
      hash: promptHash(turn.prompt),
      ...(lastEventId ? { afterEventId: lastEventId } : {}),
      ...(turn.start ? { start: true } : {}),
      ...(turn.throughSeq !== undefined ? { throughSeq: turn.throughSeq } : {}),
    };
    this.deps.updateRemote(record.id, (r) => { r.pendingSend = pending; });
    let ids: string[];
    try {
      // Never retried by the SDK: a retry after a lost response would send it twice.
      const response = await api.sendEvents(sessionId, [{ type: "user.message", content: [{ type: "text", text: turn.prompt }] }], { noRetry: true });
      ids = (response.data ?? []).map((ev) => ev.id).filter((id): id is string => !!id);
    } catch (err) {
      // Did it land? The history says; if not, the turn fails and is tried again.
      const found = findSent(await api.listEvents(sessionId), pending);
      if (!found) {
        this.deps.updateRemote(record.id, (r) => { delete r.pendingSend; });
        throw err;
      }
      ids = [found];
    }
    for (const id of ids) view.sentIds.add(id);
    view.sent = true;
    view.awaitingIdle = true;
    // No id to match the echo by: any idle from here on counts.
    view.processed = ids.length === 0;
    view.echoed = view.processed;
    // What reached the session: never sent again after a restart.
    this.deps.updateRemote(record.id, (r) => {
      if (turn.start) r.startSent = true;
      if (turn.throughSeq !== undefined) r.deliveredThrough = Math.max(r.deliveredThrough ?? 0, turn.throughSeq);
      delete r.pendingSend;
    });
  }

  /** Run one custom tool call once: a stored result is sent again; a call cut short by a restart is not run twice. */
  private async callTool(record: BackendRecord, call: { id: string; name: string; input: unknown }, tools: readonly TaskToolDefinition[]): Promise<ToolResultText> {
    const remote = this.deps.getRecord(record.id)?.remote;
    const stored = remote?.toolResults?.[call.id];
    if (stored) return stored;
    if (remote?.toolInflight === call.id) {
      log.warn({ id: record.id, call: call.id, tool: call.name }, "Managed task: a tool call was cut short by a restart; answering it as uncertain");
      const result = { text: UNCERTAIN_RESULT, isError: true };
      this.deps.updateRemote(record.id, (r) => { delete r.toolInflight; (r.toolResults ??= {})[call.id] = result; });
      return result;
    }
    this.deps.updateRemote(record.id, (r) => { r.toolInflight = call.id; });
    this.deps.noteToolUse?.(record.sessionKey);
    const raw = await runTaskTool(tools, call.name, call.input);
    const result = { text: raw.text.length > RESULT_MAX ? `${raw.text.slice(0, RESULT_MAX)}…` : raw.text, ...(raw.isError ? { isError: true } : {}) };
    this.deps.updateRemote(record.id, (r) => { delete r.toolInflight; (r.toolResults ??= {})[call.id] = result; });
    return result;
  }

  private async sendResult(api: ManagedApi, sessionId: string, record: BackendRecord, callId: string, result: ToolResultText): Promise<void> {
    await api.sendEvents(sessionId, [{
      type: "user.custom_tool_result",
      custom_tool_use_id: callId,
      content: [{ type: "text", text: result.text }],
      ...(result.isError ? { is_error: true } : {}),
    }]);
    this.forgetResult(record, callId);
  }

  private forgetResult(record: BackendRecord, callId: string): void {
    const remote = this.deps.getRecord(record.id)?.remote;
    if (!remote?.toolResults?.[callId] && remote?.toolInflight !== callId) return;
    this.deps.updateRemote(record.id, (r) => {
      if (r.toolResults) {
        delete r.toolResults[callId];
        if (Object.keys(r.toolResults).length === 0) delete r.toolResults;
      }
      if (r.toolInflight === callId) delete r.toolInflight;
    });
  }

  /** The owner's go-ahead past a budget pause: the cap moves to what was spent plus one step. */
  private async raiseBudget(api: ManagedApi, sessionId: string, record: BackendRecord): Promise<void> {
    const session = await api.retrieveSession(sessionId);
    const spent = Math.max(centsOf(session.usage.list_cost?.amount) ?? 0, this.deps.getRecord(record.id)?.remote?.spentCents ?? 0);
    const cap = spent + Math.max(1, this.deps.config().budgetStepCents);
    await api.updateSession(sessionId, { budget: { type: "limit", max_list_cost: { amount: String(cap), currency: "USD" } } });
    this.deps.updateRemote(record.id, (r) => { r.budgetCents = cap; r.spentCents = spent; delete r.budgetPaused; });
    log.info({ id: record.id, spentCents: spent, budgetCents: cap }, "Managed task: budget raised on the owner's word");
  }

  private async nextEvent(iterator: AsyncIterator<ManagedEvent>, ctl: TurnControl): Promise<ManagedEvent | "quiet" | "ended"> {
    const quietMs = this.deps.quietMs ?? DEFAULT_QUIET_MS;
    const wait = ctl.stopRequested && ctl.stopDeadline !== undefined ? Math.max(0, Math.min(quietMs, ctl.stopDeadline - Date.now())) : quietMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        iterator.next().then((r) => (r.done ? "ended" as const : r.value), () => "ended" as const),
        new Promise<"quiet">((resolve) => { timer = setTimeout(() => resolve("quiet"), wait); }),
      ]);
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The turn is over: read what it cost, then say how it ended. */
  private async finish(api: ManagedApi, sessionId: string, record: BackendRecord, view: SessionView, reason: FinishReason, before: number): Promise<TaskTurnOutcome> {
    if (reason === "gone") return this.gone(record);
    let spentCents: number | undefined;
    let budgetCents: number | undefined;
    try {
      const session = await api.retrieveSession(sessionId);
      spentCents = centsOf(session.usage.list_cost?.amount);
      budgetCents = centsOf(session.budget?.max_list_cost.amount);
    } catch (err) {
      log.warn({ err: errText(err), id: record.id }, "Managed task: could not read the session's usage");
    }
    const updated = this.deps.updateRemote(record.id, (r) => {
      if (spentCents !== undefined) r.spentCents = Math.max(r.spentCents ?? 0, spentCents);
      if (budgetCents !== undefined) r.budgetCents = budgetCents;
      if (reason === "budget") r.budgetPaused = true;
    });
    const spent = updated?.spentCents ?? spentCents ?? before;
    this.deps.onUsage?.(record, {
      deltaCents: Math.max(0, spent - before), spentCents: spent,
      inputTokens: view.usage.input, outputTokens: view.usage.output,
      cacheReadTokens: view.usage.cacheRead, cacheCreationTokens: view.usage.cacheCreation,
    });
    const response = view.texts.join("\n\n").trim();
    switch (reason) {
      case "stopped":
        return { ok: false, stopped: true };
      case "budget":
        return { ok: true, budget: { spentCents: spent, capCents: updated?.budgetCents ?? budgetCents ?? 0 }, ...(response ? { response } : {}) };
      case "done":
        return { ok: true, ...(response ? { response } : {}) };
      case "refused":
        return { ok: false, failure: { refusal: "refusal", ...(view.error ? { detail: view.error } : {}) } };
      default:
        return { ok: false, failure: { detail: view.error ?? `the cloud session stopped: ${view.stop ?? "unknown"}` } };
    }
  }

  /** The remote session is gone (deleted or terminated): the task cannot go on there. */
  private gone(record: BackendRecord): TaskTurnOutcome {
    log.warn({ id: record.id }, "Managed task: the remote session is gone");
    return { ok: false, failure: { detail: "the cloud session ended or was deleted" } };
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }
}

type FinishReason = "done" | "budget" | "stopped" | "failed" | "refused" | "gone";

/** The id of the message a pendingSend sent, if the history has it after the event that was last when it went out. */
function findSent(history: readonly ManagedEvent[], pending: { hash: string; afterEventId?: string }): string | undefined {
  const start = pending.afterEventId ? history.findIndex((ev) => (ev as { id?: string }).id === pending.afterEventId) + 1 : 0;
  for (const ev of history.slice(start)) {
    if (ev.type === "user.message" && promptHash(textOf(ev.content)) === pending.hash) return ev.id;
  }
  return undefined;
}

/** A short hash of a prompt, to find its message in a session's history. */
function promptHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("");
}

/** "2500" (cents) → 2500; undefined for anything else. */
export function centsOf(amount: string | undefined | null): number | undefined {
  if (typeof amount !== "string" || !/^\d+$/.test(amount)) return undefined;
  return Number(amount);
}

function errorText(error: unknown): string {
  const e = error as { type?: unknown; message?: unknown } | null;
  const type = typeof e?.type === "string" ? e.type : "error";
  const message = typeof e?.message === "string" ? e.message : "";
  return `${type}${message ? `: ${message}` : ""}`.slice(0, 300);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
