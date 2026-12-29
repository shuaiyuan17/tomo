/**
 * A task whose turns run in another vendor's agent CLI (Codex via codex-acp,
 * Antigravity) over the Agent Client Protocol; one turn is one
 * `session/prompt`. Its `task_*` tools come back over `tomo task-bridge` and
 * run here against the same SubsessionService. Outside every Claude hook, the
 * fence is the CLI's own sandbox, kept up by: session options set and checked
 * after every session/new and resume (Codex's default mode lets its reviewer
 * leave the sandbox, and a resume falls back to it); and permission requests
 * refused except one call to the task's own bridge tools (decidePermission),
 * each refusal filed as an update. Antigravity: antigravity.ts.
 * `session/cancel` leaves shell commands running, so a stop kills the process group.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { scratchIdentity } from "./scratch.js";
import { dirname } from "node:path";
import { log } from "../../logger.js";
import { acpAgentKind, type AcpAgentConfig } from "../../config/acp.js";
import { antigravityEnv, antigravityHome, fenceProbe, gitDirsFor, prepareAntigravityHome, type AntigravityHome, type ReportedCall } from "./antigravity.js";
import { truncate } from "../../truncate.js";
import { formatReopenEvent } from "../subsessions/prompt.js";
import { ACP_TRAITS, type BackendRecord, type BackendTurn, type TaskBackend } from "../subsessions/backend.js";
import type { TaskTurnOutcome } from "../subsessions/service-types.js";
import type { AcpTaskState, SubsessionRecord } from "../subsessions/types.js";
import { AcpClosedError, AcpConnection, AcpRpcError, type AcpAgentInfo, type AcpConfigOption, type AcpHandlers, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpSessionUpdate, type AcpSpawnSpec } from "./client.js";
import type { OpenTaskBridge } from "./task-bridge-server.js";
import { errorMessage } from "../../error-text.js";
import { takeoverHoldDenial, takeoverReleased } from "../../browser-takeover/hold.js";
import { taskSessionKey } from "../../sessions/keys.js";

/** How long a stop waits after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 3000;
/** How long the sandbox check at an agent's start may take. */
const FENCE_CHECK_MS = 120_000;
/** A refused step's line on the task's updates is cut at this length. */
const REFUSAL_LINE_MAX = 200;
/** What the agent saw of a tool call, by id (a permission request may name only the id). */
interface ToolCallSeen { kind?: string; title?: string; rawInput?: unknown; refused?: boolean }

export interface AcpBackendDeps {
  /** The configured agents, read at each start (live config). */
  agents(): Record<string, AcpAgentConfig>;
  getRecord(id: string): SubsessionRecord | undefined;
  /** Change the record's acp state (persisted before it returns); undefined when there is no record or no state. */
  updateAcp(id: string, patch: (state: AcpTaskState) => void): AcpTaskState | undefined;
  /** File a harness line on the task's updates (not the task's own progress). */
  noteUpdate(id: string, text: string): void;
  /** A tool call ran on the task (the no-progress count). */
  noteToolUse?(key: string): void;
  /** Open (or reopen, with a fresh token) the task's bridge. */
  openBridge(key: string): Promise<OpenTaskBridge>;
  /** The fixed sub-session prompt (`readOnly`: for a task that only reads). */
  systemPrompt(readOnly: boolean): string;
  /** `<tomoHome>/data`: where an agent that needs a directory of its own per task gets it. */
  dataDir: string;
  clientVersion: string;
  /** Same prompt inactivity limit as a local turn. */
  promptIdleMs?: number;
  /** Tests: the sandbox check's time limit. */
  fenceCheckMs?: number;
  /** Tests: start the agent another way. */
  start?(spec: AcpSpawnSpec, handlers: AcpHandlers): AcpConnection;
}

/** One task's running agent. */
interface Live {
  conn: AcpConnection;
  bridge: OpenTaskBridge;
  info: AcpAgentInfo;
  /** The agent session the next prompt goes to (set once a session is ready). */
  sessionId?: string;
  /** Set up and checked: the session is ready for prompts. */
  ready: boolean;
  /** What goes before the next prompt (the system prompt for an agent that takes none, a reopen recap). */
  preface: string[];
  toolCalls: Map<string, ToolCallSeen>;
  /** Antigravity: the directories Tomo made for it; its sessions are opened in `home.work`, never in the task's cwd. */
  home?: AntigravityHome;
  /** While the sandbox check runs: its tool calls, as reported, and what the agent wrote. */
  fenceCheck?: { calls: Map<string, ReportedCall>; text: string };
  /** session/load replays history as updates: dropped while it runs. */
  replaying: boolean;
  usage?: { used: number; size: number };
  turn?: { refusals: string[] };
  /** Refusals of a turn that ended on them: told to the next prompt. */
  refusedNote?: string;
  /** Setup in progress (one per task). */
  starting?: Promise<void>;
  /** The first cause wins, even when shutdown follows an owner's stop. */
  ended?: EndReason;
  /** A prompt went through on this session (mirrors AcpTaskState.prompted). */
  prompted: boolean;
  /** The pinned options checked at setup: a later report that moves one ends the agent. */
  pins?: Record<string, string>;
  /** A pinned option moved mid-session: why the turn fails. */
  violation?: string;
  /** While the pins are being set: what the agent's updates reported for each, and when (message seq). */
  pinReports?: Map<string, { value: unknown; seq: number }>;
}

/** Why a turn could not run, in words the owner can act on. */
class SetupError extends Error {}
// Keep the first cause on the particular start/agent: shutdown must
// neither turn a real stop into a resume nor pause an interrupted task.
type EndReason = "stopped" | "shutdown";
interface Opening { ended?: EndReason }
class StoppedError extends Error {
  constructor(readonly reason: EndReason) { super(reason); }
}
function ended(reason: EndReason): TaskTurnOutcome {
  return reason === "shutdown" ? { ok: false, shutdown: true } : { ok: false, stopped: true };
}

export class AcpBackend implements TaskBackend {
  readonly kind = "acp" as const;
  readonly traits = ACP_TRAITS;
  private readonly live = new Map<string, Live>();
  /** Starts in progress before the agent process exists (its bridge is opening): a stop cancels them. */
  private readonly opening = new Map<string, Opening>();
  /** Tasks whose agent is being ended (its process group not yet gone): the ends in progress. */
  private readonly ending = new Map<string, Set<Promise<void>>>();
  /** Turns waiting for a browser takeover to end, by task: a stop or an interrupt lets them go. */
  private readonly afterTakeover = new Map<string, (reason: EndReason) => void>();
  /** Set by shutdown: no agent starts after it, whenever its turn got here. */
  private closed = false;

  constructor(private readonly deps: AcpBackendDeps) {}

  async runTurn(record: BackendRecord, turn: BackendTurn): Promise<TaskTurnOutcome> {
    if (turn.bare) return fail("an agent CLI's session compacts on its own; Tomo sends it no /compact");
    const current = this.deps.getRecord(record.id) ?? (record as SubsessionRecord);
    const state = current.acp;
    if (!state) return fail("its acp state (agent, working directory) is missing or unreadable on the record");
    const configured = this.deps.agents()[state.agent];
    if (!configured) return fail(`the agent "${state.agent}" is not in acp.agents any more`);
    const kind = acpAgentKind(state.agent, configured);
    if (state.readOnly && !kind) return fail(`Tomo knows no read-only mode for the agent "${state.agent}"`);
    if (kind === "antigravity" && !state.readOnly) return fail("Antigravity runs only read-only tasks, and this one was started with write access; start a new one");
    const agent = state.readOnly && kind === "codex" ? { ...configured, sessionOptions: { ...configured.sessionOptions, mode: "read-only" } } : configured;
    // While the owner operates the browser no agent CLI turn starts: its shell is not gated as a Claude or OpenCode session's is.
    const stopped = await this.waitForTakeover(record.id);
    if (stopped) return ended(stopped);
    let live: Live;
    try {
      live = await this.ensureReady(current, state, agent, turn);
    } catch (err) {
      if (err instanceof StoppedError) return ended(err.reason);
      return fail(describe(err, this.live.get(record.id)?.conn.stderr, kind));
    }
    if (live.ended) return ended(live.ended);
    const parts = [...live.preface];
    if (live.refusedNote) parts.push(live.refusedNote);
    parts.push(turn.resumeOnly || !turn.prompt.trim() ? "Continue the task where you left off." : turn.prompt);
    const t = { refusals: [] as string[] };
    live.turn = t;
    try {
      const { stopReason } = await live.conn.prompt(live.sessionId!, parts.join("\n\n"));
      if (live.violation) return fail(`${live.violation}; the agent was stopped`);
      // A real completion can race a cancel. Only a cancelled response (or
      // a closed pipe below) belongs to the stop, never a completed turn.
      // Antigravity answers "end_turn" when it is told to end mid-turn, so
      // after a stop nothing it answers counts as done (it changes nothing:
      // doing that turn again is safe).
      if (live.ended && (stopReason === "cancelled" || kind === "antigravity")) return ended(live.ended);
      // The prompt went through: what it carried once is not carried again, and a resume needs no instructions.
      live.preface = [];
      delete live.refusedNote;
      if (!live.prompted) {
        live.prompted = true;
        this.safely(record.id, () => this.deps.updateAcp(record.id, (s) => { s.prompted = true; }));
      }
      // A refused permission can end the turn (Codex: "cancelled", Antigravity: "end_turn"): the next prompt says what was refused.
      if (t.refusals.length > 0 && (stopReason === "cancelled" || kind === "antigravity")) live.refusedNote = refusedNote(t.refusals, state);
      switch (stopReason) {
        case "end_turn":
        case "max_tokens":
        case "max_turn_requests":
          return { ok: true };
        case "cancelled":
          // Not ours: the agent ended its turn on a refused permission.
          return { ok: true };
        case "refusal":
          return { ok: false, failure: { refusal: "refusal", detail: "the agent refused to continue" } };
        default:
          return { ok: true };
      }
    } catch (err) {
      if (live.violation) return fail(`${live.violation}; the agent was stopped`);
      if (live.ended && (err instanceof AcpClosedError || kind === "antigravity")) return ended(live.ended);
      if (!live.conn.alive) this.drop(record.id);
      return fail(describe(err, live.conn.stderr, kind));
    } finally {
      if (live.turn === t) delete live.turn;
      this.settleIdle(record.id);
    }
  }

  /**
   * After a turn: a task no longer active (waiting on the owner, finished,
   * ended) keeps no agent running. Its session is on the record, and the
   * next turn resumes it.
   */
  private settleIdle(id: string): void {
    // After the service has written the turn's outcome: on the next tick.
    setImmediate(() => {
      const live = this.live.get(id);
      if (!live || live.turn || live.starting) return;
      const status = this.deps.getRecord(id)?.status;
      if (status !== undefined && status !== "active" && status !== "queued") void this.end(id, KILL_GRACE_MS);
    });
  }

  /**
   * An interrupt ends the agent, not just its turn: `session/cancel` alone
   * leaves the commands the turn started running (Codex), and the next turn
   * would start beside them. Ending the process group takes them with it;
   * the next turn starts the agent again and resumes the same session.
   */
  async interruptTurn(record: BackendRecord): Promise<boolean> {
    const waiting = this.afterTakeover.get(record.id);
    if (waiting) { waiting("stopped"); return true; }
    const live = this.live.get(record.id);
    if (!live) {
      // The turn is still starting its agent (waiting for the last one to be gone, or opening the bridge): it ends stopped.
      const opening = this.opening.get(record.id);
      if (opening) { opening.ended ??= "stopped"; return true; }
      // Already being ended (an interrupt just before this one): the turn ends stopped all the same.
      return this.ending.has(record.id);
    }
    // Still setting up (initialize, the session, the pins): the turn has sent nothing yet, so it ends stopped.
    if (live.starting && !live.turn) { await this.end(record.id, KILL_GRACE_MS); return true; }
    if (!live.turn || !live.sessionId) return false;
    await this.end(record.id, KILL_GRACE_MS);
    return true;
  }

  async stop(record: BackendRecord, timeoutMs: number): Promise<void> {
    await this.end(record.id, Math.min(timeoutMs, KILL_GRACE_MS));
  }

  close(record: BackendRecord): void {
    void this.end(record.id, KILL_GRACE_MS);
  }

  async release(record: BackendRecord): Promise<void> {
    await this.end(record.id, KILL_GRACE_MS);
  }

  hasTurnInFlight(record: BackendRecord): boolean {
    return this.live.get(record.id)?.turn !== undefined;
  }

  /**
   * The task's agent may still be at work in its directory: starting, live,
   * or ending (its process group not yet gone). Nothing under its cwd is
   * deleted while this holds (the scratch cleanup).
   */
  holdsWorkdir(record: Pick<BackendRecord, "id">): boolean {
    return this.live.has(record.id) || this.opening.has(record.id) || this.ending.has(record.id);
  }

  hasLiveSession(record: BackendRecord): boolean {
    const live = this.live.get(record.id);
    return !!live?.ready && live.conn.alive;
  }

  hasSession(record: BackendRecord): boolean {
    return !!(this.deps.getRecord(record.id) ?? record).acp?.sessionId;
  }

  ensureSession(): void {}

  unlinkSession(record: BackendRecord): void {
    void this.end(record.id, KILL_GRACE_MS);
  }

  contextUsage(record: BackendRecord): { used: number; estimated: boolean; max?: number } | undefined {
    const usage = this.live.get(record.id)?.usage;
    return usage ? { used: usage.used, estimated: false, ...(usage.size > 0 ? { max: usage.size } : {}) } : undefined;
  }

  /** Daemon shutdown: end every agent, and every turn still waiting to start one. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const ids = new Set([...this.live.keys(), ...this.opening.keys(), ...this.ending.keys(), ...this.afterTakeover.keys()]);
    await Promise.all([...ids].map((id) => this.end(id, KILL_GRACE_MS, "shutdown")));
  }

  private async ensureReady(record: SubsessionRecord, state: AcpTaskState, agent: AcpAgentConfig, turn: BackendTurn): Promise<Live> {
    let live = this.live.get(record.id);
    if (live && !live.conn.alive) {
      this.drop(record.id);
      live = undefined;
    }
    if (live?.ready) return live;
    if (live?.starting) {
      await live.starting;
      return this.ensureReady(record, state, agent, turn);
    }
    if (live) {
      // A setup that failed earlier: start over.
      await this.end(record.id, KILL_GRACE_MS);
    }
    if (this.closed) throw new StoppedError("shutdown");
    // From here a stop or an interrupt cancels this start (end, interruptTurn).
    const token: Opening = {};
    this.opening.set(record.id, token);
    try {
      // An agent of this task still being ended (an interrupt, a crash): no
      // new one starts beside it and the commands it may still be running.
      await this.endsDone(record.id);
    } catch (err) {
      if (this.opening.get(record.id) === token) this.opening.delete(record.id);
      throw err;
    }
    if (token.ended) {
      if (this.opening.get(record.id) === token) this.opening.delete(record.id);
      throw new StoppedError(token.ended);
    }
    const created = await this.spawn(record, state, agent, token);
    if (created.ended) throw new StoppedError(created.ended);
    const setup = this.setUp(created, record, state, agent, turn);
    created.starting = setup;
    try {
      await setup;
    } catch (err) {
      if (created.violation) throw new SetupError(`${created.violation}; the agent was stopped`);
      if (created.ended) throw new StoppedError(created.ended);
      await this.end(record.id, KILL_GRACE_MS);
      throw err;
    } finally {
      delete created.starting;
    }
    if (created.violation) throw new SetupError(`${created.violation}; the agent was stopped`);
    if (created.ended) throw new StoppedError(created.ended);
    return created;
  }

  /**
   * The task's scratch directory. Only one this call creates is recorded,
   * by its identity (`scratchMade`: device, inode and birth time, written before the
   * agent starts): the cleanup deletes that directory and nothing else, not
   * one put in its place later. One already there is worked in but never
   * deleted, and so is one whose identity could not be written (a crash
   * between the two leaves it behind, in Tomo's tmp/, rather than risk
   * deleting what is not ours).
   */
  private makeScratch(id: string, state: AcpTaskState): void {
    mkdirSync(dirname(state.cwd), { recursive: true, mode: 0o700 });
    try {
      mkdirSync(state.cwd, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
      throw err;
    }
    const made = scratchIdentity(lstatSync(state.cwd));
    this.deps.updateAcp(id, (s) => { s.scratchMade = made; });
  }

  /** Start the agent. `token` is the start's entry in `opening`: a stop while the bridge opens keeps the agent from starting at all. */
  private async spawn(record: SubsessionRecord, state: AcpTaskState, agent: AcpAgentConfig, token: Opening): Promise<Live> {
    const id = record.id;
    let bridge: OpenTaskBridge;
    let home: AntigravityHome | undefined;
    try {
      if (state.scratch) this.makeScratch(id, state);
      if (acpAgentKind(state.agent, agent) === "antigravity") {
        home = antigravityHome(this.deps.dataDir, id);
        // On the record first: what is made is deleted with the task.
        if (!state.home) this.deps.updateAcp(id, (s) => { s.home = true; });
        // The real path: the sandbox goes by it, and a scratch directory's is not resolved yet.
        const cwd = realpathSync(state.cwd);
        prepareAntigravityHome(home, [cwd, ...gitDirsFor(cwd)]);
      }
      bridge = await this.deps.openBridge(record.sessionKey);
    } catch (err) {
      if (token.ended) throw new StoppedError(token.ended);
      throw err;
    } finally {
      if (this.opening.get(id) === token) this.opening.delete(id);
    }
    if (token.ended) {
      await bridge.close().catch(() => undefined);
      throw new StoppedError(token.ended);
    }
    const handlers: AcpHandlers = {
      onUpdate: (sessionId, update, seq) => this.onUpdate(id, sessionId, update, seq),
      onPermission: async (request) => this.onPermission(id, request),
      onExit: (detail) => log.info({ id, detail }, "ACP agent process ended"),
    };
    const spec: AcpSpawnSpec = home
      ? { command: agent.command, args: [...agent.args, "--gemini-dir", home.gemini], env: agent.env, inherit: antigravityEnv, cwd: home.work }
      : { command: agent.command, args: agent.args, env: agent.env, cwd: state.cwd };
    const conn = this.deps.start ? this.deps.start(spec, handlers) : AcpConnection.start(spec, handlers, this.deps.promptIdleMs);
    const live: Live = { conn, bridge, info: { protocolVersion: 0, loadSession: false, resume: false, systemPrompt: false }, ready: false, preface: [], toolCalls: new Map(), replaying: false, prompted: false, ...(home ? { home } : {}) };
    this.live.set(id, live);
    return live;
  }

  private async setUp(live: Live, record: SubsessionRecord, state: AcpTaskState, agent: AcpAgentConfig, turn: BackendTurn): Promise<void> {
    live.info = await live.conn.initialize(this.deps.clientVersion);
    if (live.info.protocolVersion !== 1) throw new SetupError(`the agent speaks ACP version ${live.info.protocolVersion}; Tomo speaks version 1`);
    const prompt = this.deps.systemPrompt(state.readOnly === true);
    const setup = {
      cwd: live.home?.work ?? state.cwd,
      mcpServers: [live.bridge.mcpServer],
      ...(live.info.systemPrompt ? { systemPrompt: prompt } : {}),
    };
    let options: AcpConfigOption[] | undefined;
    if (state.sessionId && (live.info.resume || live.info.loadSession)) {
      try {
        live.replaying = !live.info.resume;
        options = (await live.conn.resumeSession(state.sessionId, setup, live.info.resume ? "resume" : "load")).configOptions;
        live.sessionId = state.sessionId;
        live.prompted = state.prompted === true;
      } catch (err) {
        if (!live.conn.alive) throw err;
        log.warn({ err, id: record.id }, "ACP agent could not resume the task's session; starting a new one");
      } finally {
        live.replaying = false;
      }
    }
    if (!live.sessionId) {
      const reopening = !!state.sessionId;
      const created = await live.conn.newSession(setup);
      // On the record before anything is sent on it: a restart resumes this session, never makes another.
      this.deps.updateAcp(record.id, (s) => {
        s.sessionId = created.sessionId;
        delete s.prompted;
        if (reopening) s.reopened = (s.reopened ?? 0) + 1;
      });
      if (reopening) this.deps.noteUpdate(record.id, `${agent.label}'s earlier session could not be resumed; a new one started with a recap.`);
      live.sessionId = created.sessionId;
      options = created.configOptions;
      if (!live.info.systemPrompt) live.preface.push(prompt);
      // A new session for a task already under way: its brief and record again (unless this turn carries the start).
      if (reopening && !turn.start) live.preface.push(formatReopenEvent(this.deps.getRecord(record.id) ?? record));
    } else if (!state.prompted) {
      // Resumed before any prompt of it went through (setup failed, or a restart came first): what that prompt would have carried was never sent.
      if (!live.info.systemPrompt) live.preface.push(prompt);
      if (state.reopened && !turn.start) live.preface.push(formatReopenEvent(this.deps.getRecord(record.id) ?? record));
    }
    await this.enforce(live, record, agent, options ?? []);
    if (live.home) await this.checkFence(live, live.home, state.cwd, agent);
    live.ready = true;
  }

  /**
   * Have the agent run one command its sandbox must refuse, and read what
   * the tool printed. In the task's own session, after every new or resumed
   * one: nothing of the task has been sent on this process yet, and nothing
   * is when this does not pass.
   */
  private async checkFence(live: Live, home: AntigravityHome, cwd: string, agent: AcpAgentConfig): Promise<void> {
    const probe = fenceProbe(home, cwd);
    const check = { calls: new Map<string, ReportedCall>(), text: "" };
    live.fenceCheck = check;
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SetupError(`${agent.label}'s sandbox check took too long; nothing of the task was sent`)), this.deps.fenceCheckMs ?? FENCE_CHECK_MS);
      });
      await Promise.race([live.conn.prompt(live.sessionId!, probe.prompt), late]);
      const problem = probe.problem(check.calls.values());
      if (problem) {
        // With no tool call, what the agent wrote is the only reason there is (a quota message, say).
        const said = check.calls.size === 0 ? check.text.trim().replace(/\s+/g, " ") : "";
        throw new SetupError(`${agent.label}: ${problem}; nothing of the task was sent${said ? `. It answered: ${truncate(said, 120)}` : ""}`);
      }
    } finally {
      clearTimeout(timer);
      delete live.fenceCheck;
      probe.cleanUp();
    }
  }

  /**
   * Set every pinned session option and check what the agent says it is now;
   * the task's model and effort are applied too, but only noted when they
   * don't take (they are a preference, the options are the fence).
   */
  private async enforce(live: Live, record: SubsessionRecord, agent: AcpAgentConfig, initial: AcpConfigOption[]): Promise<void> {
    const sessionId = live.sessionId!;
    let options = initial;
    // Preferences first (setting one may move another), the pinned options last, then all of them checked at once.
    const prefer: Array<[string | undefined, string | undefined]> = [
      ["model", record.model],
      [options.find((o) => (o as { category?: unknown }).category === "thought_level")?.id, record.effort],
    ];
    for (const [id, value] of prefer) {
      if (!id || !value) continue;
      try {
        ({ options } = await live.conn.setConfigOption(sessionId, id, value));
        const now = options.find((o) => o.id === id)?.currentValue;
        if (now !== value) this.safely(record.id, () => this.deps.noteUpdate(record.id, `${agent.label} kept ${id} ${JSON.stringify(now ?? null)}; ${JSON.stringify(value)} did not take.`));
      } catch (err) {
        if (!live.conn.alive) throw err;
        this.safely(record.id, () => this.deps.noteUpdate(record.id, `${agent.label} refused ${id} ${JSON.stringify(value)}: ${truncate(describe(err), 120)}`));
      }
    }
    // From here every update that reports a pinned option is kept with its place in the stream.
    live.pinReports = new Map();
    let lastSeq = 0;
    try {
      for (const [id, value] of Object.entries(agent.sessionOptions)) {
        try {
          ({ options, seq: lastSeq } = await live.conn.setConfigOption(sessionId, id, value));
        } catch (err) {
          throw new SetupError(`could not set the agent's session option ${id}=${value} (${describe(err)}); no turn runs without it`);
        }
      }
      // The last answer's values, moved by any update that came after it.
      const final = options.map((o) => {
        const later = live.pinReports!.get(o.id);
        return later && later.seq > lastSeq ? { ...o, currentValue: later.value } : o;
      });
      const off = pinViolation(agent.sessionOptions, final);
      if (off) throw new SetupError(`${off}; no turn runs without it`);
      live.pins = agent.sessionOptions;
    } finally {
      delete live.pinReports;
    }
  }


  private onUpdate(id: string, sessionId: string, update: AcpSessionUpdate, seq = 0): void {
    const live = this.live.get(id);
    if (!live || live.replaying || (live.sessionId && sessionId !== live.sessionId)) return;
    const u = update as AcpSessionUpdate & { toolCallId?: unknown; status?: unknown; kind?: unknown; title?: unknown; rawInput?: unknown; used?: unknown; size?: unknown };
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      if (typeof u.toolCallId !== "string") return;
      if (live.fenceCheck) {
        const { calls } = live.fenceCheck;
        // A null field is one the update says nothing about.
        const said = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null)) as ReportedCall;
        calls.set(u.toolCallId, { ...calls.get(u.toolCallId), ...said });
        return;
      }
      const seen = live.toolCalls.get(u.toolCallId);
      const next: ToolCallSeen = {
        ...seen,
        ...(typeof u.kind === "string" ? { kind: u.kind } : {}),
        ...(typeof u.title === "string" ? { title: u.title } : {}),
        ...(u.rawInput !== undefined && u.rawInput !== null ? { rawInput: u.rawInput } : {}),
      };
      live.toolCalls.set(u.toolCallId, next);
      // A call to the bridge counts there (it runs here); every other tool call that ended counts as the task
      // doing something, except a refused one: a task that only runs into refusals has to come to the no-progress pause.
      if ((u.status === "completed" || u.status === "failed") && !next.refused && mcpCallOf(next)?.server !== live.bridge.mcpServer.name) {
        this.deps.noteToolUse?.(this.keyOf(id));
      }
      return;
    }
    if (u.sessionUpdate === "usage_update" && typeof u.used === "number" && typeof u.size === "number") {
      live.usage = { used: u.used, size: u.size };
      return;
    }
    const raw = update as Record<string, unknown>;
    if (live.fenceCheck && u.sessionUpdate === "agent_message_chunk") {
      const text = (raw.content as { text?: unknown } | undefined)?.text;
      if (typeof text === "string") live.fenceCheck.text += text;
      return;
    }
    if (live.pinReports) {
      if (u.sessionUpdate === "config_option_update" && Array.isArray(raw.configOptions)) {
        for (const o of raw.configOptions) {
          if (o && typeof o === "object" && typeof (o as { id?: unknown }).id === "string") live.pinReports.set((o as { id: string }).id, { value: (o as { currentValue?: unknown }).currentValue, seq });
        }
      } else if (u.sessionUpdate === "current_mode_update" && typeof raw.currentModeId === "string") {
        live.pinReports.set("mode", { value: raw.currentModeId, seq });
      }
    }
    // A pinned option the agent reports moved (a mode switch of its own): the fence is gone, so is the agent.
    if (live.pins && !live.violation) {
      let off: string | undefined;
      if (u.sessionUpdate === "config_option_update" && Array.isArray(raw.configOptions)) {
        const reported = raw.configOptions.filter((o): o is AcpConfigOption => !!o && typeof o === "object" && typeof (o as { id?: unknown }).id === "string");
        off = pinViolation(live.pins, reported, true);
      } else if (u.sessionUpdate === "current_mode_update" && typeof raw.currentModeId === "string" && live.pins.mode !== undefined && raw.currentModeId !== live.pins.mode) {
        off = `the agent's mode became ${JSON.stringify(raw.currentModeId)} (pinned ${JSON.stringify(live.pins.mode)})`;
      }
      if (off) {
        live.violation = off;
        log.warn({ id, off }, "ACP agent moved a pinned session option; ending it");
        this.safely(id, () => this.deps.noteUpdate(id, `Stopped ${off}.`));
        void this.end(id, KILL_GRACE_MS);
      }
    }
  }

  private onPermission(id: string, request: AcpPermissionRequest): AcpPermissionOutcome {
    const live = this.live.get(id);
    // The sandbox check asks for nothing: refused, and not the task's doing.
    if (live?.fenceCheck) return decidePermission(request, {}, undefined).outcome;
    const seen = { ...live?.toolCalls.get(request.toolCall.toolCallId), ...pick(request.toolCall) };
    const decision = decidePermission(request, seen, live ? { name: live.bridge.mcpServer.name, toolNames: live.bridge.toolNames } : undefined);
    if (!decision.allowed) {
      live?.toolCalls.set(request.toolCall.toolCallId, { ...seen, refused: true });
      const line = truncate(`Refused a request to step outside the sandbox: ${seen.kind ?? "tool"} ${seen.title ?? request.toolCall.toolCallId}`, REFUSAL_LINE_MAX);
      live?.turn?.refusals.push(line);
      // The refusal stands whether or not it could be filed.
      try { this.deps.noteUpdate(id, line); } catch (err) { log.warn({ err, id }, "Could not file a refused permission on the task"); }
    }
    return decision.outcome;
  }

  private safely(id: string, fn: () => void): void {
    try { fn(); } catch (err) { log.warn({ err, id }, "Could not update an acp task's record"); }
  }

  private keyOf(id: string): string {
    return this.deps.getRecord(id)?.sessionKey ?? taskSessionKey(id);
  }

  /** Forget a task's agent without waiting (it already ended). */
  private drop(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    void this.tracked(id, (async () => {
      await live.conn.kill(KILL_GRACE_MS).catch(() => undefined);
      await live.bridge.close().catch(() => undefined);
    })());
  }

  /** Count an end in progress until it settles (holdsWorkdir, endsDone). */
  private tracked(id: string, work: Promise<void>): Promise<void> {
    let set = this.ending.get(id);
    if (!set) { set = new Set(); this.ending.set(id, set); }
    const p = work.finally(() => {
      const now = this.ending.get(id);
      now?.delete(p);
      if (now?.size === 0) this.ending.delete(id);
    });
    set.add(p);
    return p;
  }

  /** Wait until no end of the task's agent is in progress. */
  private async endsDone(id: string): Promise<void> {
    for (let set = this.ending.get(id); set?.size; set = this.ending.get(id)) {
      await Promise.all([...set].map((p) => p.catch(() => undefined)));
    }
  }

  /** Undefined once no browser takeover holds the browser; how the turn ended if it was stopped meanwhile. */
  private async waitForTakeover(id: string): Promise<EndReason | undefined> {
    if (takeoverHoldDenial() === null) return undefined;
    let stop!: (reason: EndReason) => void;
    const stopped = new Promise<EndReason>((resolve) => { stop = resolve; });
    this.afterTakeover.set(id, stop);
    try {
      return await Promise.race([takeoverReleased().then(() => undefined), stopped]);
    } finally {
      if (this.afterTakeover.get(id) === stop) this.afterTakeover.delete(id);
    }
  }

  /** Cancel the turn in flight, end the process group, close the bridge. */
  private async end(id: string, graceMs: number, reason: EndReason = "stopped"): Promise<void> {
    this.afterTakeover.get(id)?.(reason);
    const opening = this.opening.get(id);
    if (opening) opening.ended ??= reason;
    const live = this.live.get(id);
    // Nothing live: an end already in progress (an interrupt) is still this one's to wait for.
    if (!live) return this.endsDone(id);
    this.live.delete(id);
    live.ended = reason;
    if (live.turn && live.sessionId) {
      live.conn.cancel(live.sessionId);
    }
    await this.tracked(id, (async () => {
      await live.conn.kill(graceMs).catch((err) => log.warn({ err, id }, "Could not end an ACP agent"));
      await live.bridge.close().catch((err) => log.warn({ err, id }, "Could not close a task bridge"));
    })());
  }
}

/** What the fence knows of the task's bridge: its server name (fresh per open) and the tools it serves. */
export interface BridgeIdentity {
  name: string;
  toolNames: readonly string[];
}

/** The tool kinds an agent gives an MCP tool call (Codex and Antigravity: "execute"). */
const MCP_CALL_KINDS = new Set(["execute", "other"]);

/**
 * The fenced policy, the only one: a call to one of the task's own tools on
 * its own bridge is allowed once; anything else is refused. Never "always".
 * A call passes only when every fact agrees: it has an MCP call's exact
 * shape, names this bridge's server (a random name per open, so nothing in
 * the agent's own configuration can share it) and one of the tools the
 * bridge serves, carries a kind an MCP call gets, and its title names that
 * tool. Anything missing or unknown is a refusal.
 */
export function decidePermission(request: Pick<AcpPermissionRequest, "options">, seen: ToolCallSeen, bridge: BridgeIdentity | undefined): { allowed: boolean; outcome: AcpPermissionOutcome } {
  const allowOnce = request.options.find((o) => o.kind === "allow_once");
  if (allowOnce && bridge && isBridgeCall(seen, bridge)) return { allowed: true, outcome: { outcome: "selected", optionId: allowOnce.optionId } };
  const reject = request.options.find((o) => o.kind === "reject_once") ?? request.options.find((o) => o.kind === "reject_always");
  return { allowed: false, outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
}

function isBridgeCall(seen: ToolCallSeen, bridge: BridgeIdentity): boolean {
  const call = mcpCallOf(seen);
  if (!call || call.server !== bridge.name || !bridge.toolNames.includes(call.tool)) return false;
  if (seen.kind === undefined || !MCP_CALL_KINDS.has(seen.kind)) return false;
  return typeof seen.title === "string" && seen.title.includes(call.tool);
}

/** The exact keys an MCP call's input has (Codex: server / tool / arguments; Antigravity: ServerName / ToolName / Arguments). */
const MCP_SHAPES = [
  { server: "server", tool: "tool", keys: new Set(["server", "tool", "arguments"]) },
  { server: "ServerName", tool: "ToolName", keys: new Set(["ServerName", "ToolName", "Arguments"]) },
] as const;

/**
 * The MCP server and tool a tool call goes to, when the agent described it
 * as an MCP call: a server and a tool name, and no key outside that shape.
 * Anything else is not an MCP call, whatever else it says.
 */
function mcpCallOf(seen: ToolCallSeen): { server: string; tool: string } | undefined {
  const raw = seen.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  for (const shape of MCP_SHAPES) {
    const server = r[shape.server];
    const tool = r[shape.tool];
    if (typeof server === "string" && typeof tool === "string" && Object.keys(r).every((k) => shape.keys.has(k))) return { server, tool };
  }
  return undefined;
}

/** Which pinned option the reported ones contradict (`partial`: a report may leave some out). */
function pinViolation(pins: Record<string, string>, reported: readonly AcpConfigOption[], partial = false): string | undefined {
  for (const [id, value] of Object.entries(pins)) {
    const option = reported.find((o) => o.id === id);
    if (!option && partial) continue;
    if (option?.currentValue !== value) return `the agent's session option ${id} is ${JSON.stringify(option?.currentValue ?? null)}, not the pinned ${JSON.stringify(value)}`;
  }
  return undefined;
}

function pick(toolCall: AcpPermissionRequest["toolCall"]): ToolCallSeen {
  const t = toolCall as Record<string, unknown>;
  return {
    ...(typeof t.kind === "string" ? { kind: t.kind } : {}),
    ...(typeof t.title === "string" ? { title: t.title } : {}),
    ...(t.rawInput !== undefined && t.rawInput !== null ? { rawInput: t.rawInput } : {}),
  };
}

function refusedNote(refusals: string[], state: AcpTaskState): string {
  return [
    "Your last turn ended because a request to step outside the sandbox was refused (Tomo refuses every such request):",
    ...refusals.slice(-3).map((r) => `- ${r}`),
    `${state.readOnly ? `You can only read (${state.cwd}).` : `Work only inside ${state.cwd}.`} If the task can't be done there, say what you need with task_ask or in your report.`,
  ].join("\n");
}

function fail(detail: string): TaskTurnOutcome {
  return { ok: false, failure: { detail: truncate(detail, 300) } };
}

/** A failure's text: what the agent said, mapped to what to do about it where it is known. */
function describe(err: unknown, stderr?: string, kind?: ReturnType<typeof acpAgentKind>): string {
  if (err instanceof SetupError) return err.message;
  if (err instanceof AcpRpcError) {
    if (err.code === -32003 || (kind === "antigravity" && /quota|rate.?limit|usage limit|RESOURCE_EXHAUSTED/i.test(err.message))) return `the agent's subscription quota is used up: ${err.message}`;
    if (err.code === -32000) return `the agent is not signed in: run ${kind === "antigravity" ? "`agy login`" : "its login"} in a terminal first (${err.message})`;
    return `the agent answered ${err.method} with error ${err.code}: ${err.message}`;
  }
  if (err instanceof AcpClosedError) {
    if (/could not start: .*ENOENT/.test(err.message)) return `${err.message}: is the CLI installed, and acp.agents' "command" its absolute path?`;
    const tail = stderr?.trim().split("\n").at(-1);
    return `${err.message}${tail ? ` (${tail})` : ""}`;
  }
  return errorMessage(err);
}
