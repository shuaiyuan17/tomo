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
 * client explicitly, never through process.env (see ./api.ts).
 */
import { randomUUID } from "node:crypto";
import { log } from "../../logger.js";
import { MODEL_ALIASES, normalizeModelId } from "../../models.js";
import { registerSecretValue, scrubKnownSecrets } from "../../credentials/redactor.js";
import { CLOUD_TRAITS, type BackendRecord, type BackendTurn, type TaskBackend } from "../subsessions/backend.js";
import type { TaskTurnOutcome } from "../subsessions/service-types.js";
import type { ManagedRemoteState, ManagedRepoState, SubsessionRecord } from "../subsessions/types.js";
import { createSdkManagedApi, isNotFound, type ManagedApi, type ManagedEvent, type ManagedStream } from "./api.js";
import type { AgentSpec, ManagedProvisioner } from "./provision.js";
import { runTaskTool, type TaskToolDefinition, type ToolResultText } from "./tools.js";
import { repoResource } from "./repos.js";
import { errorMessage } from "../../error-text.js";
import { sleep } from "../../sleep.js";

interface ManagedBackendConfig {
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
  /**
   * The token to mount a task's repository with, its listing and push right
   * checked again now (repos.ts mountToken). Absent: no task may mount one.
   */
  repoToken?(repo: ManagedRepoState): Promise<{ ok: true; token: string } | { ok: false; error: string }>;
  /** Tests inject a fake; default: the real SDK client. */
  createApi?(opts: { apiKey: string; baseURL?: string }): ManagedApi;
  provisioner: ManagedProvisioner;
  /** The agent's system prompt and custom tool declarations. */
  agentSpec(): AgentSpec;
  /** The task_* tools bound to one task's key (buildTaskSelfTools with `managed`). */
  tools(key: string): readonly TaskToolDefinition[];
  /** Undefined when there is no such record or the store cannot be read: a check that guards a send falls back to the record it was handed. */
  getRecord(id: string): SubsessionRecord | undefined;
  /** Change the record's remote state (persisted before it returns); undefined when there is no such record. */
  updateRemote(id: string, patch: (remote: ManagedRemoteState) => void): ManagedRemoteState | undefined;
  /** A tool call ran on the task (the no-progress count). */
  noteToolUse?(key: string): void;
  /**
   * What the task has spent, after every turn however it ended, and once more
   * before its remote session is deleted (awaited there: nothing can ask the
   * session afterwards). Must not throw or reject.
   */
  onUsage?(record: BackendRecord, usage: ManagedUsage): void | Promise<void>;
  /** The platform compacted the session's context. */
  onCompacted?(record: BackendRecord): void;
  /** How long the stream may stay silent before the session is looked at again (ms). */
  quietMs?: number;
  /** Pause between reconnect attempts (ms, doubled each time). */
  reconnectDelayMs?: number;
  sleep?(ms: number): Promise<void>;
}

/** Something about the setup, not the turn: no key, no record. */
class ManagedUnavailableError extends Error {}

const RECONNECT_TRIES = 5;
const DEFAULT_QUIET_MS = 5 * 60_000;
const DEFAULT_RECONNECT_MS = 1_000;
const RESULT_MAX = 100_000;
/** How long after an idle that sorts before our message's processing the history is read again. */
const CONFIRM_DELAY_MS = 1_000;
/** A message send that has not answered by then is given up on (and settled later from the history). */
const SEND_TIMEOUT_MS = 60_000;
/** How long an interrupted turn gets to drain to idle before its stream is closed. */
const INTERRUPT_TIMEOUT_MS = 30_000;
/** A send not found in the history this long after it went out never landed. */
const SEND_SETTLE_MS = 5 * 60_000;

/** What a restart that died mid-call tells the agent about that call. */
export const UNCERTAIN_RESULT = "Tomo restarted while this call was running, so it may or may not have taken effect. Check with task_status before calling it again.";

interface TurnControl {
  stopRequested: boolean;
  stopDeadline?: number;
  stream?: ManagedStream;
  /** What the turn has seen so far (its tokens, for reportUsage). */
  view?: SessionView;
}

type Status = "idle" | "running" | "rescheduling" | "terminated" | undefined;

/**
 * An event time as a string that sorts by time. The API drops a zero fraction
 * ("12:00:00Z", then "12:00:00.5Z"), which as plain strings sort the wrong way
 * round. Not through a number: milliseconds would lose the order of two events
 * microseconds apart. "" (the lowest) for no time, or one that can't be read.
 */
function timeKey(at: string | null | undefined): string {
  const m = /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$/i.exec(at ?? "");
  const seconds = m ? Date.parse(`${m[1]}${m[3]}`) : NaN;
  return Number.isNaN(seconds) ? "" : `${new Date(seconds).toISOString().slice(0, 19)}.${(m![2] ?? "").slice(0, 9).padEnd(9, "0")}`;
}

/**
 * What one runTurn has learned about the session so far. Every event is
 * folded in once (by id: the stream and the history overlap). The session's
 * state is its newest status event by `processed_at` (the order the history
 * is sorted in), never the order events happened to arrive in.
 */
class SessionView {
  seen = new Set<string>();
  answered = new Set<string>();
  pending = new Map<string, { id: string; name: string; input: unknown }>();
  confirmations = new Map<string, string>();
  confirmed = new Set<string>();
  /** `seq`: the order this view took it in (to tell "a status came after X", never which is newest). */
  latest: { /** A timeKey. */ at: string; status: Status; stop?: string; seq: number } | undefined;
  private folds = 0;
  /** latest.seq when our message went out: a turn ends only on a status taken in after it. */
  sentSeq = -1;
  terminated = false;
  /** Our message: sent, its ids, and whether the session has processed it (its processed_at is set). */
  sent = false;
  sentIds = new Set<string>();
  /** The one-off marker our message carries. */
  marker: string | undefined;
  processed = false;
  /** When the session processed our message (a timeKey): only a status from then on is this turn's. */
  processedAt = "";
  /** After a budget raise: status events at or before this time are from before it (the paused work resumes on its own). */
  staleThrough: number | undefined;
  /** The processedAt a session-status check was made for (a processed_at later than the final idle's). */
  confirmedFor: string | undefined;
  /** The newest status time a history re-read was made for (a processed echo that never streamed). */
  recheckedAt: string | undefined;
  texts: string[] = [];
  error: string | undefined;
  usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

  get status(): Status { return this.latest?.status; }
  get stop(): string | undefined { return this.latest?.stop; }

  noteStatus(at: string | null | undefined, status: Status, stop?: string): void {
    const t = timeKey(at);
    if (!this.latest || t >= this.latest.at) this.latest = { at: t, status, ...(stop ? { stop } : {}), seq: ++this.folds };
  }

  /** Idle and waiting on nobody: not on us (a tool call), not on a raise taking effect. */
  get settled(): boolean {
    return this.status === "idle" && this.stop !== "requires_action" && this.pending.size === 0
      && (this.staleThrough === undefined || (this.latest?.seq ?? -1) > this.staleThrough);
  }
}

export class ManagedBackend implements TaskBackend {
  readonly kind = "managed" as const;
  readonly traits = CLOUD_TRAITS;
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
    const deadline = Date.now() + timeoutMs;
    if (ctl) {
      ctl.stopRequested = true;
      ctl.stopDeadline = deadline;
    }
    const sessionId = (this.deps.getRecord(record.id) ?? record).remote?.sessionId;
    if (sessionId) {
      // Bounded like the rest of stop(): a stalled request does not hold it past timeoutMs.
      const interrupt = this.api()
        .then((api) => api.sendEvents(sessionId, [{ type: "user.interrupt" }]))
        .catch((err) => { log.warn({ err: errText(err), id: record.id }, "Managed task: interrupt failed"); });
      await Promise.race([interrupt, this.sleep(timeoutMs)]);
    }
    // The running turn drains to idle and returns `stopped`; wait for it, within the same deadline.
    while (this.turns.has(record.id) && Date.now() < deadline) await this.sleep(100);
    const still = this.turns.get(record.id);
    if (still) still.stream?.close();
  }

  /** Stop only the turn in flight (TaskBackend.interruptTurn): the remote session and its history stay. */
  async interruptTurn(record: BackendRecord): Promise<boolean> {
    // Only this turn: stop() waits on and closes whatever turn the task runs
    // by then, which can be the next one (carrying the message).
    const ctl = this.turns.get(record.id);
    if (!ctl) return false;
    ctl.stopRequested = true;
    ctl.stopDeadline = Date.now() + INTERRUPT_TIMEOUT_MS;
    const sessionId = (this.deps.getRecord(record.id) ?? record).remote?.sessionId;
    if (sessionId) {
      // Sent only while that turn runs: an interrupt reaching the next one would stop it.
      await this.api()
        .then((api) => (this.turns.get(record.id) === ctl ? api.sendEvents(sessionId, [{ type: "user.interrupt" }]) : undefined))
        .catch((err) => { log.warn({ err: errText(err), id: record.id }, "Managed task: interrupt failed"); });
    }
    return true;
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
    const remote = (this.deps.getRecord(record.id) ?? record).remote;
    if (!remote?.pendingSend || !remote.sessionId || remote.deleted) return;
    const api = await this.api();
    const history = await api.listEvents(remote.sessionId);
    if (!this.reconcileSend(record, history)) {
      throw new Error("a message sent moments ago may still be landing; looked at again shortly");
    }
  }

  /**
   * Settle a recorded pendingSend against the history, by the marker its
   * message carries: delivered when the message is there; not delivered
   * when it is not and the send is old enough that it would be by now.
   * False: too soon to tell (it stays pending).
   */
  private reconcileSend(record: BackendRecord, history: readonly ManagedEvent[]): boolean {
    const pending = (this.deps.getRecord(record.id) ?? record).remote?.pendingSend;
    if (!pending) return true;
    const arrived = findSent(history, pending.marker) !== undefined;
    if (!arrived && Date.now() - pending.at < SEND_SETTLE_MS) return false;
    this.deps.updateRemote(record.id, (r) => {
      if (arrived) {
        if (pending.start) r.startSent = true;
        if (pending.throughSeq !== undefined) r.deliveredThrough = Math.max(r.deliveredThrough ?? 0, pending.throughSeq);
      }
      delete r.pendingSend;
    });
    log.info({ id: record.id, arrived }, "Managed task: settled a send whose result was not recorded");
    return true;
  }

  /**
   * Delete the remote session (its history, events and sandbox): the task
   * ended. Interrupts it first when it is still running. Idempotent.
   */
  async deleteRemote(record: BackendRecord): Promise<boolean> {
    const remote = (this.deps.getRecord(record.id) ?? record).remote;
    if (!remote?.sessionId || remote.deleted) return true;
    const spentBefore = remote.spentCents ?? 0;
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
      const spent = centsOf(session.usage.list_cost?.amount);
      if (spent !== undefined) this.deps.updateRemote(record.id, (r) => { r.spentCents = Math.max(r.spentCents ?? 0, spent); });
      await this.reportUsage(record, spentBefore);
      await api.deleteSession(remote.sessionId);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      await this.reportUsage(record, spentBefore);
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
    const spentBefore = this.deps.getRecord(record.id)?.remote?.spentCents ?? 0;
    try {
      return await this.turn(record, turn, ctl);
    } catch (err) {
      log.warn({ err: errText(err), id: record.id }, "Managed task turn failed");
      return { ok: false, failure: { detail: errText(err).slice(0, 300) } };
    } finally {
      ctl.stream?.close();
      this.turns.delete(record.id);
      void this.reportUsage(record, spentBefore, ctl.view);
    }
  }

  /**
   * Report every task whose spend the ledger does not have in full: a crash or
   * a failed write left it out, and an ended task has no later turn to carry it.
   */
  settleSpend(records: readonly SubsessionRecord[]): void {
    for (const record of records) {
      const { spentCents = 0, ledgerCents = 0 } = record.remote ?? {};
      if (spentCents > ledgerCents) void this.reportUsage(record, spentCents);
    }
  }

  /** Tell onUsage what the task has spent. Never rejects: bookkeeping must not fail a turn or keep a session from being deleted. */
  private async reportUsage(record: BackendRecord, before: number, view?: SessionView): Promise<void> {
    try {
      const spent = this.deps.getRecord(record.id)?.remote?.spentCents ?? before;
      await this.deps.onUsage?.(record, {
        deltaCents: Math.max(0, spent - before), spentCents: spent,
        inputTokens: view?.usage.input ?? 0, outputTokens: view?.usage.output ?? 0,
        cacheReadTokens: view?.usage.cacheRead ?? 0, cacheCreationTokens: view?.usage.cacheCreation ?? 0,
      });
    } catch (err) {
      log.warn({ err: errText(err), id: record.id }, "Managed task: could not record what it spent");
    }
  }

  private async turn(record: BackendRecord, turn: BackendTurn, ctl: TurnControl): Promise<TaskTurnOutcome> {
    const api = await this.api();
    if (ctl.stopRequested) return { ok: false, stopped: true };
    const sessionId = await this.ensureRemote(api, record);
    if (ctl.stopRequested) return { ok: false, stopped: true };
    const tools = this.deps.tools(record.sessionKey);
    const view = ctl.view = new SessionView();
    const spentBefore = this.deps.getRecord(record.id)?.remote?.spentCents ?? 0;
    let raised = false;
    // Connects in a row that brought nothing new (a server that keeps closing the stream).
    let tries = 0;
    let first = true;
    // Only a failed call to the cloud is retried: a task table that cannot
    // be written fails the turn (runTurn), it is not a lost connection.
    const lost = async (err: unknown): Promise<TaskTurnOutcome | undefined> => {
      if (isNotFound(err)) return this.gone(record);
      if (++tries > RECONNECT_TRIES) return { ok: false, failure: { detail: `lost the connection to the cloud session: ${errText(err).slice(0, 200)}` } };
      await this.sleep((this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_MS) * 2 ** (tries - 1));
      return undefined;
    };
    for (;;) {
      // (Re)connect: stream first, then history, de-duplicated by id.
      const seenBefore = view.seen.size;
      let iterator: AsyncIterator<ManagedEvent>;
      let history: ManagedEvent[];
      try {
        ctl.stream?.close();
        const stream = await api.openStream(sessionId);
        ctl.stream = stream;
        iterator = stream[Symbol.asyncIterator]();
        history = await api.listEvents(sessionId);
      } catch (err) {
        const outcome = await lost(err);
        if (outcome) return outcome;
        continue;
      }
      // A message sent earlier may still land: nothing new goes out until
      // it is settled. One found here landed after this turn was planned:
      // the plan may repeat it, so it is planned again.
      if (first && (this.deps.getRecord(record.id) ?? record).remote?.pendingSend) {
        const settled = this.reconcileSend(record, history);
        return { ok: false, failure: { detail: settled ? "an earlier message was found delivered; the turn is planned again" : "a message sent moments ago may still be landing; tried again shortly" } };
      }
      for (const ev of history) this.see(record, view, ev, false);
      if (first && view.status === undefined) {
        // A session with no status event yet (just created): ask it.
        try {
          view.noteStatus("", (await api.retrieveSession(sessionId)).status);
        } catch (err) {
          const outcome = await lost(err);
          if (outcome) return outcome;
          continue;
        }
      }
      first = false;
      // Drive the session from what is known, then wait for the next event.
      let ended = false;
      for (;;) {
        const done = await this.step(api, sessionId, record, turn, ctl, view, tools, raised);
        if (done === "raised") { raised = true; continue; }
        if (done === "recheck") break;
        if (done === "confirm") {
          // A moment later, the history: if the session had taken our message
          // up to run it, a status from then on is there by now. If the
          // newest status is still older, processed_at marked the end of the
          // processing, and the idle is this turn's.
          await this.sleep(CONFIRM_DELAY_MS);
          try {
            for (const ev of await api.listEvents(sessionId)) this.see(record, view, ev, false);
            if ((view.latest?.at ?? "") < view.processedAt) view.processedAt = "";
          } catch (err) {
            log.warn({ err: errText(err), id: record.id }, "Managed task: could not read the history to settle a turn's end");
          }
          continue;
        }
        if (done) return await this.finish(api, sessionId, record, view, done, spentBefore);
        const next = await this.nextEvent(iterator, ctl);
        if (next === "quiet" && view.sent && view.processed && view.settled) {
          // Idle with our message processed, but no status after its
          // processing time has come: the session itself says whether it is idle.
          const session = await api.retrieveSession(sessionId).catch(() => undefined);
          if (session?.status === "idle") { view.processedAt = ""; continue; }
        }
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
    // The repository's token goes to the platform's git proxy in this one
    // call, and nowhere else: not the record, a prompt or a log line.
    let resources: ReturnType<typeof repoResource>[] | undefined;
    if (remote.repo) {
      const mount = this.deps.repoToken ? await this.deps.repoToken(remote.repo) : { ok: false as const, error: "repositories are not set up for cloud tasks" };
      if (!mount.ok) throw new ManagedUnavailableError(mount.error);
      registerSecretValue(mount.token, remote.repo.readCredential);
      resources = [repoResource(remote.repo, mount.token)];
    }
    const session = await api.createSession({
      ...(resources ? { resources } : {}),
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

  /** Fold one event into the view, once. `live`: it came on the stream (counted as work now). */
  private see(record: BackendRecord, view: SessionView, ev: ManagedEvent, live: boolean): void {
    const id = (ev as { id?: string }).id;
    // A send answered without ids: our message is the one carrying its marker.
    if (ev.type === "user.message" && view.marker && !view.sentIds.has(ev.id) && textOf(ev.content).includes(view.marker)) view.sentIds.add(ev.id);
    // A queued message comes back twice under one id: unprocessed, then processed.
    if (ev.type === "user.message" && view.sentIds.has(ev.id) && ev.processed_at) {
      view.processed = true;
      const at = timeKey(ev.processed_at);
      if (at > view.processedAt) view.processedAt = at;
    }
    if (id) {
      if (view.seen.has(id)) return;
      view.seen.add(id);
    }
    switch (ev.type) {
      case "session.status_running":
        view.noteStatus(ev.processed_at, "running");
        break;
      case "session.status_rescheduled":
        view.noteStatus(ev.processed_at, "rescheduling");
        break;
      case "session.status_idle":
        view.noteStatus(ev.processed_at, "idle", ev.stop_reason.type);
        break;
      case "session.status_terminated":
      case "session.deleted":
        view.noteStatus((ev as { processed_at?: string }).processed_at, "terminated");
        view.terminated = true;
        break;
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
      // The session was settled when our message went out: what it says from
      // then on is this turn's.
      case "agent.message":
        if (view.sent) for (const block of ev.content) if (block.type === "text") view.texts.push(block.text);
        break;
      case "agent.thread_context_compacted":
        if (live) this.deps.onCompacted?.(record);
        break;
      case "session.error":
        if (view.sent) view.error = errorText(ev.error);
        break;
      case "span.model_request_end":
        if (view.sent && ev.model_usage) {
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
  ): Promise<FinishReason | "raised" | "recheck" | "confirm" | undefined> {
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
    const settled = view.settled;
    if (ctl.stopRequested) return settled || view.status === undefined ? "stopped" : undefined;
    if (!view.sent) {
      // Settle what the session was doing before (a remote turn still
      // running after a restart, a tool call left waiting) before anything new.
      if (!settled && view.status !== undefined) return undefined;
      if (view.stop === "budget_reached") {
        // One owner go-ahead raises the cap once, even when the turn that
        // made the raise failed afterwards and is tried again.
        const approval = turn.approvalSeq ?? 0;
        if (turn.ownerApproved && !raised && approval > (this.deps.getRecord(record.id)?.remote?.raisedFor ?? 0)) {
          await this.raiseBudget(api, sessionId, record, approval);
          // The paused work resumes by itself; the idle it paused on is now stale.
          view.staleThrough = view.latest?.seq ?? -1;
          return "raised";
        }
        return "budget";
      }
      if (turn.resumeOnly) return view.stop === "retries_exhausted" ? "failed" : "done";
      await this.send(api, sessionId, record, turn, view);
      // A stop that came in while the message was on its way: the interrupt
      // may have landed first, so it goes again, after the message.
      if (ctl.stopRequested) await api.sendEvents(sessionId, [{ type: "user.interrupt" }]).catch(() => undefined);
      return undefined;
    }
    if (!settled || (view.latest?.seq ?? -1) <= view.sentSeq) return undefined;
    // Idle, but our message not yet seen processed: its processed echo may
    // not have streamed. The history says (read again once per idle).
    if (!view.processed) {
      if (view.recheckedAt === view.latest?.at) return undefined;
      view.recheckedAt = view.latest?.at;
      return "recheck";
    }
    // A status from before the session took our message up is the earlier
    // work's, unless processed_at marks the end of the processing (later than
    // the final idle): then the session's own status settles it, once.
    if ((view.latest?.at ?? "") < view.processedAt) {
      if (view.confirmedFor === view.processedAt) return undefined;
      view.confirmedFor = view.processedAt;
      return "confirm";
    }
    if (view.stop === "budget_reached") return "budget";
    if (view.stop === "end_turn") return "done";
    if (view.stop === "refusal") return "refused";
    return "failed";
  }

  private async send(api: ManagedApi, sessionId: string, record: BackendRecord, turn: BackendTurn, view: SessionView): Promise<void> {
    // Every message carries a one-off marker, recorded before the send: a
    // send whose response is lost (or whose process dies) is found in the
    // history by it later (prepare), never mistaken for an earlier message
    // with the same words.
    const marker = `tomo-send-${randomUUID()}`;
    const pending = {
      marker, at: Date.now(),
      ...(turn.start ? { start: true } : {}),
      ...(turn.throughSeq !== undefined ? { throughSeq: turn.throughSeq } : {}),
    };
    this.deps.updateRemote(record.id, (r) => { r.pendingSend = pending; });
    // Not over the marker: a short stored value could match part of it.
    const text = `${scrubKnownSecrets(turn.prompt)}\n\n<!-- ${marker} -->`;
    // Never retried by the SDK: a retry after a lost response would send it
    // twice. A failed send stays pending (it may still land) and fails the
    // turn; prepare() settles it before the next one.
    const response = await api.sendEvents(sessionId, [{ type: "user.message", content: [{ type: "text", text }] }], { noRetry: true, timeoutMs: SEND_TIMEOUT_MS });
    for (const ev of response.data ?? []) if (ev.id) view.sentIds.add(ev.id);
    view.sent = true;
    // With no ids in the answer, the echo is matched by the marker (see()).
    view.marker = marker;
    // What the session does now is told by a status taken in after this.
    view.sentSeq = view.latest?.seq ?? -1;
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
      content: [{ type: "text", text: scrubKnownSecrets(result.text) }],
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
  private async raiseBudget(api: ManagedApi, sessionId: string, record: BackendRecord, approvalSeq: number): Promise<void> {
    const session = await api.retrieveSession(sessionId);
    const spent = Math.max(centsOf(session.usage.list_cost?.amount) ?? 0, this.deps.getRecord(record.id)?.remote?.spentCents ?? 0);
    const cap = spent + Math.max(1, this.deps.config().budgetStepCents);
    // Recorded before the update: a raise whose answer is lost is not made twice on the same word,
    // and the next cap needs a stop of its own.
    this.deps.updateRemote(record.id, (r) => { r.raisedFor = Math.max(r.raisedFor ?? 0, approvalSeq); delete r.budgetToldAt; });
    await api.updateSession(sessionId, { budget: { type: "limit", max_list_cost: { amount: String(cap), currency: "USD" } } });
    this.deps.updateRemote(record.id, (r) => { r.budgetCents = cap; r.spentCents = spent; delete r.budgetPaused; delete r.budgetToldAt; });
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
    const response = view.texts.join("\n\n").trim();
    switch (reason) {
      case "stopped":
        return { ok: false, stopped: true };
      case "budget":
        return {
          ok: true,
          budget: { spentCents: spent, capCents: updated?.budgetCents ?? budgetCents ?? 0, ...(view.sent ? {} : { unsent: true as const }) },
          ...(response ? { response } : {}),
        };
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
    return this.deps.sleep ? this.deps.sleep(ms) : sleep(ms);
  }
}

type FinishReason = "done" | "budget" | "stopped" | "failed" | "refused" | "gone";

/** The id of the message carrying `marker`, if the history has it. */
function findSent(history: readonly ManagedEvent[], marker: string): string | undefined {
  for (const ev of history) {
    if (ev.type === "user.message" && textOf(ev.content).includes(marker)) return ev.id;
  }
  return undefined;
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("");
}

/** "2500" (cents) → 2500; undefined for anything else. */
function centsOf(amount: string | undefined | null): number | undefined {
  if (typeof amount !== "string" || !/^\d+$/.test(amount)) return undefined;
  return Number(amount);
}

function errorText(error: unknown): string {
  const e = error as { type?: unknown; message?: unknown } | null;
  const type = typeof e?.type === "string" ? e.type : "error";
  const message = typeof e?.message === "string" ? e.message : "";
  return `${type}${message ? `: ${message}` : ""}`.slice(0, 300);
}

/** An error's text, with every secret Tomo knows taken out (a create call's error may echo its request). */
function errText(err: unknown): string {
  return scrubKnownSecrets(errorMessage(err));
}
