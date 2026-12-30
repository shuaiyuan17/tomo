import { createHash } from "node:crypto";
import type { WatchEvent, WatchTask } from "../watch/protocol.js";
import { isDmSessionKey, isGroupSessionKey } from "../sessions/keys.js";
import { parseMcpToolName } from "../mcp/names.js";
import { HOME_SUBSESSION_TYPE, type HomeStatus, type HomeSubagent, type HomeToolKind, type HomeTurnSource } from "./status.js";

/**
 * The watch bus as HomeStatus. Pure: the clock and the privacy rule are passed in.
 *
 * - Turns: turn.start opens one; turn.end or turn.requeue closes the same
 *   requestId, else the session's oldest. Dropped after TURN_STALE_MS.
 * - `by`: user on a group key → group, on a dm: key → owner (a summoned
 *   group reads as the owner: the key is all the bus carries), cron,
 *   continuity → heartbeat, else other. The owner's turn wins, then the newest.
 * - Tool: calls carry no id, so tool.end closes the newest open call of that
 *   name; all close with the turn. Kind by toolKind().
 * - Tasks: a subagent is a running non-ambient `local_agent` task; `tasks`
 *   counts other running background ones. A subagent's `id` is a hash, its
 *   `task` text only when `mayShowTask` allows (the Tasks panel's rule).
 *   Visible running sub-sessions are visitors too, titled, never the brief.
 * - Trouble: rate_limit (account-wide), then error, then retry, each with its
 *   own clearing event and time cap.
 * - Compacting: the SDK's signal or a shell running `tomo lcm compact`, until
 *   its end, a boundary, the turn's end or COMPACT_STALE_MS. Only the owner's
 *   conversation counts (or an event that names none): the clients say "Tomo is
 *   compacting" over it, and a sub-session, space or group doing so is not that.
 */

export const TURN_STALE_MS = 2 * 60 * 60_000;
export const TROUBLE_ERROR_MS = 15 * 60_000;
export const RATE_LIMIT_MS = 60 * 60_000;
export const COMPACT_STALE_MS = 10 * 60_000;
/** Most subagents carried (a scene seats at most 12, the rest wait). */
export const MAX_HOME_SUBAGENTS = 32;
const HOME_TASK_CHARS = 120;

const SHELL = new Set(["Bash", "BashOutput", "KillBash", "KillShell", "Monitor", "PowerShell"]);
const FILES = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "NotebookRead", "LS"]);
const SEARCH = new Set(["Grep", "Glob", "ToolSearch", "LSP"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
const SUBAGENT = new Set(["Task", "Agent", "TaskOutput", "TaskStop", "SendMessage"]);

/** Built-ins by the sets above; other MCP tools by hints in their names; else other. */
export function toolKind(name: string): HomeToolKind {
  if (SHELL.has(name)) return "shell";
  if (FILES.has(name)) return "files";
  if (SEARCH.has(name)) return "search";
  if (WEB.has(name)) return "web";
  if (SUBAGENT.has(name)) return "subagent";
  const mcp = parseMcpToolName(name);
  if (!mcp) return "other";
  const { server, tool } = mcp;
  if (server === "tomo-internal") return tool === "recall_conversation" ? "search" : "other";
  const words = `${server} ${tool}`.toLowerCase();
  if (/browser|playwright|puppeteer|chrome|fetch|http|web|url|navigate/.test(words)) return "web";
  if (/search|find|query|grep|lookup/.test(words)) return "search";
  if (/shell|exec|terminal|command|bash|run_/.test(words)) return "shell";
  if (/file|(^|[^a-z])fs([^a-z]|$)|read|write|edit|directory|folder/.test(words)) return "files";
  return "other";
}

/** A turn source and session key, as the home says who is working. */
export function turnSource(source: string, sessionKey: string): HomeTurnSource {
  if (source === "cron") return "cron";
  if (source === "continuity") return "heartbeat";
  if (source === "user") {
    if (isGroupSessionKey(sessionKey)) return "group";
    if (isDmSessionKey(sessionKey)) return "owner";
  }
  return "other";
}

interface OpenTurn { source: HomeTurnSource; requestId?: string; startedAt: number }
interface OpenTool { name: string; kind: HomeToolKind; startedAt: number; compact: boolean }
type Trouble = { kind: "retry" | "error"; at: number };

/** A running sub-session, as the home seats it. */
export interface HomeSubsession {
  /** The task's id ("s12"); only its hash leaves the reducer. */
  id: string;
  /** Its title, for the visitor's sign. Never the brief. */
  title: string;
  /** When it was started (ms epoch): its place among the visitors. */
  startedAt: number;
  /** How full its context window is (0–1), when known. */
  fill?: number;
}

/** A context's fullness as the home shows it: 0–1 in steps of 0.05, so a status is not sent for every few tokens. */
function homeFill(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.round(Math.min(1, value) * 20) / 20 : undefined;
}

export interface ReducerContext {
  /** May the browser already read this session's task text (channels/web.ts taskRouter)? Asked only while building a status. */
  mayShowTask(sessionKey: string): boolean;
  /** The running sub-sessions the browser may already see (the Tasks rail's list). Asked only while building a status. */
  subsessions?(): readonly HomeSubsession[];
  /** How full the owner's conversation is (0–1), when known. Asked only while building a status. */
  fill?(): number | undefined;
}

export class HomeStatusReducer {
  private turns = new Map<string, OpenTurn[]>();
  private tools = new Map<string, OpenTool[]>();
  private tasks = new Map<string, WatchTask[]>();
  private compacting = new Map<string, number>();
  private trouble = new Map<string, Trouble>();
  private rateLimited: { at: number; until?: number } | undefined;
  private cronAt: number | undefined;
  private idleSince: number;
  private nextJobAt: number | undefined;
  private pet: string | undefined;

  constructor(now: number) { this.idleSince = now; }

  setNextJobAt(at: number | undefined): void { this.nextJobAt = at; }
  setPet(mood: string | undefined): void { this.pet = mood; }

  apply(event: WatchEvent): void {
    switch (event.type) {
      case "turn.start": this.startTurn(event.sessionKey, event.source, event.requestId, event.ts); return;
      case "turn.end": this.closeTurn(event.sessionKey, event.requestId, event.ts, false); return;
      // Only the declined steer's own turn; never some other open turn.
      case "turn.requeue": this.closeTurn(event.sessionKey, event.requestId, event.ts, true); return;
      case "tool.start": this.startTool(event.sessionKey ?? "", event.tool, event.detail, event.ts); return;
      case "tool.end": this.endTool(event.sessionKey ?? "", event.tool); return;
      case "tasks":
        if (event.tasks.length) this.tasks.set(event.sessionKey, event.tasks.slice(0, 256));
        else this.tasks.delete(event.sessionKey);
        return;
      case "cron.fired": this.cronAt = event.ts; return;
      case "compact": this.compacting.delete(event.sessionKey ?? ""); return;
      case "sdk": this.signal(event.sessionKey ?? "", event.signal, event.ts); return;
      default: return;
    }
  }

  private startTurn(key: string, source: string, requestId: string | undefined, at: number): void {
    const list = this.turns.get(key) ?? [];
    list.push({ source: turnSource(source, key), ...(requestId ? { requestId } : {}), startedAt: at });
    this.turns.set(key, list);
    // A new turn: the last one's error no longer applies.
    if (this.trouble.get(key)?.kind === "error") this.trouble.delete(key);
  }

  private startTool(key: string, name: string, detail: string | undefined, at: number): void {
    const list = this.tools.get(key) ?? [];
    const compact = SHELL.has(name) && /\btomo\s+lcm\s+compact\b/.test(detail ?? "");
    list.push({ name, kind: toolKind(name), startedAt: at, compact });
    if (list.length > 64) list.shift();
    this.tools.set(key, list);
    if (compact) this.compacting.set(key, at);
    if (this.trouble.get(key)?.kind === "retry") this.trouble.delete(key);
  }

  /** Closes the latest open call of that name ("?": of any name). */
  private endTool(key: string, name: string): void {
    const list = this.tools.get(key);
    if (!list?.length) return;
    let index = -1;
    for (const [i, tool] of list.entries()) if (name === "?" || tool.name === name) index = i;
    if (index < 0) return;
    const [closed] = list.splice(index, 1);
    if (closed?.compact && !list.some((t) => t.compact)) this.compacting.delete(key);
    if (!list.length) this.tools.delete(key);
  }

  private signal(key: string, signal: Extract<WatchEvent, { type: "sdk" }>["signal"], at: number): void {
    if (signal.kind === "retry") this.trouble.set(key, { kind: "retry", at });
    else if (signal.kind === "error") this.trouble.set(key, { kind: "error", at });
    else if (signal.kind === "rate_limit") {
      this.rateLimited = signal.status === "rejected"
        ? { at, ...(signal.resetsAt !== undefined ? { until: signal.resetsAt } : {}) } : undefined;
    } else if (signal.kind === "compacting") {
      if (signal.active) this.compacting.set(key, at); else this.compacting.delete(key);
    }
  }

  private closeTurn(key: string, requestId: string | undefined, at: number, exact: boolean): void {
    const list = this.turns.get(key);
    if (!list?.length) return;
    const index = requestId ? list.findIndex((t) => t.requestId === requestId) : -1;
    if (index < 0 && exact) return;
    list.splice(index >= 0 ? index : 0, 1);
    if (list.length) return;
    this.ended(key, at);
  }
  private ended(key: string, at: number): void {
    this.turns.delete(key);
    // The session's turn is over: its calls, its retry and its compaction with it.
    this.tools.delete(key);
    this.compacting.delete(key);
    if (this.trouble.get(key)?.kind === "retry") this.trouble.delete(key);
    if (this.turns.size === 0) this.idleSince = at;
  }

  /** Drops what outlived its bounds (a lost end event). */
  private expire(now: number): void {
    for (const [key, list] of this.turns) {
      const live = list.filter((t) => now - t.startedAt < TURN_STALE_MS);
      if (live.length === list.length) continue;
      if (live.length) this.turns.set(key, live);
      else this.ended(key, now);
    }
    for (const [key, since] of this.compacting) if (now - since >= COMPACT_STALE_MS) this.compacting.delete(key);
    for (const [key, trouble] of this.trouble) if (now - trouble.at >= TROUBLE_ERROR_MS) this.trouble.delete(key);
    if (this.rateLimited && ((this.rateLimited.until !== undefined && now >= this.rateLimited.until) || now - this.rateLimited.at >= RATE_LIMIT_MS)) this.rateLimited = undefined;
  }

  status(now: number, context: ReducerContext): HomeStatus {
    this.expire(now);
    const open: Array<OpenTurn & { key: string }> = [];
    for (const [key, list] of this.turns) for (const turn of list) open.push({ ...turn, key });
    open.sort((a, b) => b.startedAt - a.startedAt);
    const lead = open.find((t) => t.source === "owner") ?? open[0];
    const tool = lead ? this.toolNow(lead.key) : undefined;
    const { subagents, tasks } = this.visitors(context);
    const trouble = this.troubleNow();
    let fill: number | undefined;
    try { fill = homeFill(context.fill?.()); } catch { /* unknown */ }

    const working = open.length > 0;
    return {
      working,
      ...(lead ? { by: lead.source } : {}),
      ...(tool ? { tool } : {}),
      subagents,
      tasks,
      ...(this.cronAt !== undefined ? { cronAt: this.cronAt } : {}),
      ...(this.nextJobAt !== undefined ? { nextJobAt: this.nextJobAt } : {}),
      compacting: [...this.compacting.keys()].some((key) => key === "" || isDmSessionKey(key)),
      ...(fill !== undefined ? { fill } : {}),
      ...(trouble ? { trouble } : {}),
      ...(!working ? { idleSince: this.idleSince } : {}),
      ...(this.pet ? { pet: this.pet } : {}),
      at: now,
    };
  }

  /** The newest open call of the leading turn's session, else the newest of any session with a turn open. */
  private toolNow(leadKey: string): HomeToolKind | undefined {
    const newest = (list: OpenTool[] | undefined) => list?.length ? list.reduce((a, b) => (b.startedAt >= a.startedAt ? b : a)) : undefined;
    const own = newest(this.tools.get(leadKey))?.kind;
    if (own) return own;
    let best: OpenTool | undefined;
    for (const [key, list] of this.tools) if (this.turns.has(key)) { const n = newest(list); if (n && (!best || n.startedAt >= best.startedAt)) best = n; }
    return best?.kind;
  }

  /** The visitors (running subagents and sub-sessions, oldest first, cut to MAX_HOME_SUBAGENTS) and the count of other background tasks. */
  private visitors(context: ReducerContext): { subagents: HomeSubagent[]; tasks: number } {
    const subagents: Array<HomeSubagent & { startedAt: number }> = [];
    let tasks = 0;
    const allowed = new Map<string, boolean>();
    for (const [key, list] of this.tasks) {
      for (const task of list) {
        if (task.ambient || task.status) continue;
        if (task.taskType === "local_agent") {
          let show = allowed.get(key);
          if (show === undefined) { try { show = context.mayShowTask(key); } catch { show = false; } allowed.set(key, show); }
          const type = subagentTypeOf(task.subagentType);
          const text = show ? task.description.replace(/\s+/g, " ").trim().slice(0, HOME_TASK_CHARS) : "";
          subagents.push({ id: subagentId(key, task.taskId), ...(type ? { type } : {}), ...(text ? { task: text } : {}), startedAt: task.startedAt });
        } else if (task.background) tasks++;
      }
    }
    let running: readonly HomeSubsession[] = [];
    try { running = context.subsessions?.() ?? []; } catch { /* an unreadable table seats nobody */ }
    for (const s of running) {
      const text = s.title.replace(/\s+/g, " ").trim().slice(0, HOME_TASK_CHARS);
      const full = homeFill(s.fill);
      subagents.push({ id: subsessionVisitorId(s.id), type: HOME_SUBSESSION_TYPE, ...(text ? { task: text } : {}), ...(full !== undefined ? { fill: full } : {}), startedAt: s.startedAt });
    }
    subagents.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return { subagents: subagents.slice(0, MAX_HOME_SUBAGENTS).map(({ startedAt: _startedAt, ...rest }) => rest), tasks };
  }

  private troubleNow(): HomeStatus["trouble"] {
    if (this.rateLimited) return "rate_limit";
    if ([...this.trouble.values()].some((t) => t.kind === "error")) return "error";
    return this.trouble.size ? "retry" : undefined;
  }
}

/** Stable per subagent, and says nothing about which conversation it belongs to. */
export function subagentId(sessionKey: string, taskId: string): string {
  return createHash("sha256").update(`${sessionKey}\0${taskId}`).digest("hex").slice(0, 16);
}
/** Stable per sub-session; never the same as a subagent's id. */
export function subsessionVisitorId(id: string): string {
  return createHash("sha256").update(`subsession\0\0${id}`).digest("hex").slice(0, 16);
}
/** The SDK's subagent_type as a scene's visitors.kinds key can name it. */
function subagentTypeOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const type = value.toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40);
  return type || undefined;
}
