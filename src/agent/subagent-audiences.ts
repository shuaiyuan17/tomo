/**
 * Whose a subagent is: the audiences of the turn that started it, kept for
 * as long as the agent can run (#1028).
 *
 * WHY. Tomo judges a tool call by the turns live on its session
 * (audience.ts). A background subagent outlives its turn: started on a
 * summoned group's turn, its later calls found no turn live on the owner's
 * `dm:` session and were judged as the owner's.
 *
 * HOW AN AGENT IS RECOGNISED (checked on CLI 2.1.346, held by
 * tests/e2e/subagent-audience.e2e.ts). Each tool call of a subagent carries
 * its `agent_id`, the same one for its whole life: moved to the background,
 * resumed with SendMessage (by id; a name the CLI would also take is refused
 * before it, cross-session-guard.ts), resumed by a new process after a restart.
 * The order of events at a start is
 *   1. PreToolUse of the launching call (`Agent`, a `Skill` that forks, `SendMessage`);
 *   2. `task_started` on the stream: that call's id and the agent's;
 *   3. the `SubagentStart` hook: the agent's id, not the call's. The CLI waits
 *      for it before the agent's first request.
 * So 1 notes the launch with its caller's audiences, 3 gives the agent an
 * entry from the launches still open (of several, all their audiences
 * together, which is never more than any of them allows), and 2, which is
 * exact but may be handled late (the stream can be held up by delivery),
 * settles it, as well as any other agent that was held to the same launch. A
 * launch whose call has its result with no 2 before it started nothing. A subagent's own launches are its audiences', so a whole tree
 * keeps those of its root. A settled entry is never widened: whoever
 * resumes the agent, it stays what it was.
 *
 * WHAT IS NOT KNOWN. An agent that is resumed, or makes a call, with no entry
 * was started before this file existed, or the file was lost. On a `dm:` session that has had a group's
 * turn it may be the group's, and is judged as a turn nobody can be named
 * for; on any other it is judged as before, by the turns live. An agent
 * that STARTS with no launch noted came of a tool no group's turn has (a
 * workflow), and is the owner's if they ran one, else the live turns'.
 */
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { ALLOW, deny, type ToolCall, type ToolGate } from "../runtime/tool-gate.js";
import { isDmSessionKey } from "../sessions/keys.js";
import { MIXED_AUDIENCE_KEY, TurnAudienceRegistry } from "./audience.js";
import { asPreToolUseHook } from "./claude-tool-call.js";

interface AgentEntry {
  sessionKey: string;
  agentId: string;
  audiences: string[];
  /** The name it was started with. The CLI takes it in place of the id; Tomo's SendMessage gate does not (cross-session-guard.ts), so this only says which agent a name meant. */
  name?: string;
  at: number;
}

interface Launch {
  callId: string | undefined;
  audiences: string[];
  name?: string;
  /** An `Agent` call: an answer that is not an error means an agent did come of it. */
  always?: boolean;
  /** Set on a message to an agent, which may resume it: who it is for (an id, or a name). */
  to?: string;
  at: number;
}

/** Entries kept; the oldest go first. One that is gone is "not known" again. */
const MAX_AGENTS = 1000;
/** A launch no agent came of (refused by another gate, a skill that did not fork) is dropped after this. */
const LAUNCH_TTL_MS = 5 * 60_000;

/** The tools a subagent comes of. */
const SEND_MESSAGE = "SendMessage";
const startsAgents = (call: ToolCall): boolean => call.kind === "subagent" || call.name === "Skill" || call.name === SEND_MESSAGE;

/** Stands for "from before", beside the launches an agent that was not seen to start may have come of. */
const UNSEEN: Launch = { callId: undefined, audiences: [], at: 0 };
const union = (lists: Iterable<string[]>): string[] => [...new Set([...lists].flat())];

const idOf = (sessionKey: string, agentId: string) => `${sessionKey}\0${agentId}`;
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

export interface SubagentAudiencesOptions {
  /** Where the entries are kept, in Tomo's own state (no group reads it). */
  path: string;
  /** The audiences of the turns live on a session, undefined when none is. */
  liveAudiences(sessionKey: string): string[] | undefined;
  /** A group the owner made their equal: its turns have no limits to keep. */
  ownerEquivalent(groupKey: string): boolean;
  now?: () => number;
}

export class SubagentAudiences {
  private agents = new Map<string, AgentEntry>();
  /** `dm:` sessions that have had a group's turn. */
  private hadGroup = new Set<string>();
  /** Entries that are still a guess: the launches each may have come of, and whose it is if it came of none. */
  private unsettled = new Map<string, { candidates: Map<Launch, string[]>; otherwise: string[] }>();
  /** Sessions where the owner has run a workflow: its agents start with no launch, at any time. */
  private ownerWorkflows = new Set<string>();
  private launches = new Map<string, Launch[]>();
  /** Calls to Tomo's own tools let through for an agent that is a group's, by session, until they run. */
  private ownToolCalls = new Map<string, Map<string, string[]>>();
  /** What is on disk cannot be read: no agent is known, and none may be taken for the owner's. */
  private lost = false;
  private readonly now: () => number;

  constructor(private readonly opts: SubagentAudiencesOptions) {
    this.now = opts.now ?? Date.now;
    this.load();
  }

  /** The groups in `audiences` whose limits the session would not apply by itself: not its own, not the owner's equal. */
  private foreignTo(sessionKey: string, audiences: readonly string[]): string[] {
    return audiences.filter((a) => a !== "dm" && a !== sessionKey && !this.opts.ownerEquivalent(a));
  }

  /** A group has a turn on this session (or is summoned into it). */
  noteGroupTurn(sessionKey: string, audiences: readonly string[] | undefined): void {
    if (!isDmSessionKey(sessionKey) || this.hadGroup.has(sessionKey) || this.foreignTo(sessionKey, audiences ?? []).length === 0) return;
    this.hadGroup.add(sessionKey);
    this.persist();
  }

  /**
   * What a subagent's call is judged by in place of the turns live on its
   * session, or undefined when those are to decide: an agent nobody is known
   * for where no group has been, or a group's on its own session.
   */
  audiencesOf(sessionKey: string, agentId: string): readonly string[] | undefined {
    const entry = this.agents.get(idOf(sessionKey, agentId)) ?? this.started(sessionKey, agentId, false);
    if (!entry) return undefined;
    if (this.foreignTo(sessionKey, entry.audiences).length > 0) return entry.audiences;
    // The owner's own (or their equal's), and no guess: a group that has the turn now did not start it.
    const owners = isDmSessionKey(sessionKey) && !this.unsettled.has(idOf(sessionKey, agentId));
    if (!owners) return undefined;
    return entry.audiences.length === 1 ? entry.audiences : ["dm"];
  }

  /** {@link audiencesOf} as a registry in which that is the one live turn, so it is read by the rules of every other. */
  registryFor(sessionKey: string, agentId: string): TurnAudienceRegistry | undefined {
    const audiences = this.audiencesOf(sessionKey, agentId);
    if (!audiences) return undefined;
    const registry = new TurnAudienceRegistry();
    registry.begin(sessionKey, audiences);
    return registry;
  }

  /** Whose a call is: an agent's own turn's, or the turns' live now. */
  private callerOf(sessionKey: string, call: ToolCall): string[] {
    const agentId = call.caller?.agentId;
    const entry = agentId === undefined ? undefined : this.agents.get(idOf(sessionKey, agentId)) ?? this.started(sessionKey, agentId, false);
    return [...(entry?.audiences ?? this.opts.liveAudiences(sessionKey) ?? ["dm"])];
  }

  /** `SubagentStart`; with `seen` false, the first call of an agent it was not seen for. */
  started(sessionKey: string, agentId: string, seen = true): AgentEntry | undefined {
    const known = this.agents.get(idOf(sessionKey, agentId));
    if (known) return known;
    const strict = this.mayBeAGroups(sessionKey);
    // Seen to start, it came of a launch still open or of a tool no group has. Else it is one from before.
    const otherwise = seen
      ? this.ownerWorkflows.has(sessionKey) ? ["dm"] : this.opts.liveAudiences(sessionKey) ?? ["dm"]
      : strict ? [MIXED_AUDIENCE_KEY] : undefined;
    const candidates = new Map<Launch, string[]>();
    for (const launch of this.openLaunches(sessionKey)) {
      if (launch.to === undefined) candidates.set(launch, launch.audiences);
      // A message to a known agent resumes that one. To any other: one from before.
      else if (strict && launch.to !== "main" && (launch.to === agentId || this.addressed(sessionKey, launch.to).length === 0)) candidates.set(launch, [MIXED_AUDIENCE_KEY]);
    }
    if (candidates.size === 0) return otherwise && this.add({ sessionKey, agentId, audiences: otherwise, at: this.now() });
    if (!seen && strict) candidates.set(UNSEEN, [MIXED_AUDIENCE_KEY]);
    const id = idOf(sessionKey, agentId);
    this.unsettled.set(id, { candidates, otherwise: otherwise ?? ["dm"] });
    return this.add({ sessionKey, agentId, audiences: union(candidates.values()), at: this.now() });
  }

  /** `task_started`: the agent the call `callId` started or resumed. */
  matched(sessionKey: string, callId: string | undefined, agentId: string): void {
    const launch = callId === undefined ? undefined : this.openLaunches(sessionKey).find((l) => l.callId === callId);
    if (!launch) return;
    const id = idOf(sessionKey, agentId);
    const known = this.agents.get(id);
    if (!known || this.unsettled.delete(id)) {
      const audiences = launch.to === undefined ? launch.audiences : this.mayBeAGroups(sessionKey) ? [MIXED_AUDIENCE_KEY] : undefined;
      if (audiences) this.add({ sessionKey, agentId, audiences, ...(launch.name ? { name: launch.name } : {}), at: known?.at ?? this.now() });
      else this.agents.delete(id);
    }
    this.close(sessionKey, launch);
  }

  /** The call `callId` has its result. The stream tells of the agents of a call before that, so any it has not told of are none. */
  answered(sessionKey: string, callId: string, failed: boolean): void {
    const launch = (this.launches.get(sessionKey) ?? []).find((l) => l.callId === callId);
    if (!launch) return;
    // It started one, and the stream never said which: whoever may be that one stays held to it.
    if (launch.always && !failed) this.launches.set(sessionKey, this.openLaunches(sessionKey).filter((l) => l !== launch));
    else this.close(sessionKey, launch);
  }

  /** `launch` is accounted for: no other agent came of it. */
  private close(sessionKey: string, launch: Launch): void {
    this.launches.set(sessionKey, this.openLaunches(sessionKey).filter((l) => l !== launch));
    for (const [id, guess] of this.unsettled) {
      if (!guess.candidates.delete(launch)) continue;
      const entry = this.agents.get(id);
      if (entry) this.add({ ...entry, audiences: guess.candidates.size > 0 ? union(guess.candidates.values()) : guess.otherwise });
      if (guess.candidates.size === 0 || !entry) this.unsettled.delete(id);
    }
  }

  /**
   * Notes a launch, and refuses two things an agent's own gates cannot see:
   * - a group's turn (or agent) that messages an agent which is not the
   *   group's: it would steer the owner's agent, or another group's, and the
   *   answer holds what that one was told. The conversation itself (`main`)
   *   is one of those: a message starts a turn there that is the owner's;
   * - a call to one of Tomo's own tools by a group's agent when its turn is no
   *   longer live. Those tools judge by the turns live on the session, so they
   *   would answer it as the owner.
   */
  gate(sessionKey: string, isOwnTool: (call: ToolCall) => boolean): ToolGate {
    return (call) => {
      const caller = this.callerOf(sessionKey, call);
      const groups = this.foreignTo(sessionKey, caller);
      if (call.name === "Workflow" && groups.length === 0) this.ownerWorkflows.add(sessionKey);
      const callId = call.callId;
      if (groups.length > 0 && call.name === SEND_MESSAGE && !this.mayMessage(sessionKey, caller, groups, call)) return deny(NOT_YOUR_AGENT);
      if (groups.length > 0 && call.caller?.agentId !== undefined && isOwnTool(call)) {
        if (!this.turnIsLive(sessionKey, caller)) return deny(TURN_IS_OVER);
        this.rememberOwnToolCall(sessionKey, callId, caller);
      }
      if (startsAgents(call)) {
        const input = isRecord(call.input) ? call.input : {};
        const name = call.kind === "subagent" ? text(input.name) : undefined;
        const launch: Launch = { callId, audiences: caller, ...(name ? { name } : {}), ...(call.kind === "subagent" ? { always: true } : {}), ...(call.name === SEND_MESSAGE ? { to: text(input.to) ?? "" } : {}), at: this.now() };
        this.launches.set(sessionKey, [...this.openLaunches(sessionKey), launch]);
      }
      return ALLOW;
    };
  }

  /**
   * Asked when one of Tomo's own tools is about to run: why it must not, or
   * null. The turn may have ended between the gate's answer and this.
   * `callId` undefined (the runtime named none): every call still out is asked.
   */
  ownToolRefusal(sessionKey: string, callId: string | undefined): string | null {
    const out = this.ownToolCalls.get(sessionKey);
    if (!out) return null;
    const audiences = callId === undefined ? [...out.values()].flat() : out.get(callId);
    if (callId !== undefined) out.delete(callId);
    if (out.size === 0) this.ownToolCalls.delete(sessionKey);
    return !audiences || audiences.length === 0 || this.turnIsLive(sessionKey, audiences) ? null : TURN_IS_OVER;
  }

  private rememberOwnToolCall(sessionKey: string, callId: string | undefined, audiences: string[]): void {
    const out = this.ownToolCalls.get(sessionKey) ?? new Map<string, string[]>();
    out.set(callId ?? "", audiences);
    // One another gate refused never runs: not kept for ever.
    if (out.size > 100) out.delete(out.keys().next().value!);
    this.ownToolCalls.set(sessionKey, out);
  }

  /** Do the turns live on the session hold it to what these audiences allow? */
  private turnIsLive(sessionKey: string, audiences: readonly string[]): boolean {
    const live = this.opts.liveAudiences(sessionKey) ?? [];
    return this.foreignTo(sessionKey, audiences).every((group) => live.includes(group));
  }

  private mayMessage(sessionKey: string, caller: readonly string[], groups: readonly string[], call: ToolCall): boolean {
    const to = isRecord(call.input) ? text(call.input.to) : undefined;
    // The conversation itself: a message starts a turn there that is the owner's (see gate()).
    if (to === "main") return false;
    const named = to === undefined ? [] : this.addressed(sessionKey, to);
    // A name may have been used twice: each of them has to be the group's, and nobody's who is not asking.
    return named.length > 0 && named.every((e) => e.audiences.every((a) => caller.includes(a)) && groups.every((g) => g !== MIXED_AUDIENCE_KEY && e.audiences.includes(g)));
  }

  /** The known agents `to` can mean: the one of that id, else those of that name. */
  private addressed(sessionKey: string, to: string): AgentEntry[] {
    const exact = this.agents.get(idOf(sessionKey, to));
    return exact ? [exact] : [...this.agents.values()].filter((e) => e.sessionKey === sessionKey && e.name === to);
  }

  private openLaunches(sessionKey: string): Launch[] {
    const oldest = this.now() - LAUNCH_TTL_MS;
    const open = (this.launches.get(sessionKey) ?? []).filter((l) => l.at >= oldest);
    if (open.length > 0) this.launches.set(sessionKey, open);
    else this.launches.delete(sessionKey);
    return open;
  }

  private mayBeAGroups(sessionKey: string): boolean {
    return isDmSessionKey(sessionKey) && (this.lost || this.hadGroup.has(sessionKey));
  }

  private add(entry: AgentEntry): AgentEntry {
    const id = idOf(entry.sessionKey, entry.agentId);
    this.agents.delete(id);
    this.agents.set(id, entry);
    for (const oldest of this.agents.keys()) {
      if (this.agents.size <= MAX_AGENTS) break;
      this.agents.delete(oldest);
      this.unsettled.delete(oldest);
    }
    this.persist();
    return entry;
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.opts.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      log.warn({ err, path: this.opts.path }, "Cannot read whose the subagents are; those from before count as nobody's");
      this.lost = true;
      return;
    }
    try {
      const file = JSON.parse(raw) as { hadGroup?: unknown; agents?: unknown; lost?: unknown };
      if (!isRecord(file) || !Array.isArray(file.hadGroup) || !Array.isArray(file.agents)) throw new Error("not the expected shape");
      this.lost = file.lost === true;
      for (const key of file.hadGroup) if (typeof key === "string") this.hadGroup.add(key);
      for (const e of file.agents as unknown[]) {
        if (!isRecord(e) || typeof e.sessionKey !== "string" || typeof e.agentId !== "string" || !Array.isArray(e.audiences)) throw new Error("an entry is malformed");
        const audiences = e.audiences.filter((a): a is string => typeof a === "string");
        this.agents.set(idOf(e.sessionKey, e.agentId), {
          sessionKey: e.sessionKey, agentId: e.agentId, audiences: audiences.length === e.audiences.length ? audiences : [MIXED_AUDIENCE_KEY],
          ...(typeof e.name === "string" ? { name: e.name } : {}), at: typeof e.at === "number" ? e.at : 0,
        });
      }
    } catch (err) {
      this.lost = true;
      this.agents.clear();
      const aside = `${this.opts.path}.broken-${this.now()}`;
      try { renameSync(this.opts.path, aside); } catch { /* the next write replaces it */ }
      log.warn({ err, aside }, "Cannot tell whose the subagents are: the record is damaged; those from before count as nobody's");
      // Said on disk at once: the next start finds a good file, and must not take their absence for an answer.
      this.persist();
    }
  }

  /** Before the agent runs. A failure is logged: this run still knows, the next one would not and counts the agent as nobody's. */
  private persist(): void {
    try {
      mkdirSync(dirname(this.opts.path), { recursive: true });
      writeJsonAtomicSync(this.opts.path, { version: 1, ...(this.lost ? { lost: true } : {}), hadGroup: [...this.hadGroup], agents: [...this.agents.values()] }, { mode: 0o600 });
    } catch (err) {
      log.warn({ err, path: this.opts.path }, "Could not record whose a subagent is");
    }
  }
}

const NOT_YOUR_AGENT =
  "Not sent: on a group's turn you can only message a subagent that this group's turns started. The owner's agents, another group's, other sessions and the main conversation are out of reach here. As a subagent, put it in your final report; else start a new subagent for the group.";

const TURN_IS_OVER =
  "Not available: you were started on a group's turn, and that turn is over, so Tomo's own tools no longer answer you. Finish with the tools you have and put what should be said or saved in your final report.";

/** One session's side of {@link SubagentAudiences}, as its hooks are handed it. */
export interface SubagentScope {
  gate: ToolGate;
  started(agentId: string): void;
}

/** The gate, and the `SubagentStart` hook that gives an agent its entry before it runs. */
export function subagentAudienceHooks(scope: SubagentScope) {
  return asPreToolUseHook(scope.gate);
}

export function subagentStartHooks(scope: SubagentScope) {
  return {
    SubagentStart: [{
      hooks: [async (input: { agent_id?: unknown }) => {
        if (typeof input.agent_id === "string" && input.agent_id !== "") scope.started(input.agent_id);
        return {};
      }],
    }],
  };
}
