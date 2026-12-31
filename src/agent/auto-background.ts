/**
 * An owner's message sent into a running turn reaches the model at the next
 * tool boundary, so a long foreground command or subagent keeps it waiting.
 * Once it has waited a moment, what the turn is waiting on is moved to the
 * background, as the web view's button does, and the model is told so at that
 * same boundary. What cannot be moved (an MCP call, a web search, the model's
 * own answer) is waited for.
 */
import { config } from "../config.js";
import { log } from "../logger.js";
import type { RuntimeSession } from "../runtime/session.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { clip, type WatchTask } from "../watch/protocol.js";
import { redactCommand } from "../web/redact-command.js";

/** How long a message waits before anything is moved: what is about to end, ends. */
export const AUTO_BACKGROUND_AFTER_MS = 2_500;
/** How often it looks again: the CLI names a foreground command only about 3 s into it, and calls in one answer run one after another. */
export const AUTO_BACKGROUND_RECHECK_MS = 500;
/** How long the CLI's answer to a move is waited for: a tool boundary held longer would hold the message this is for. */
export const AUTO_BACKGROUND_ANSWER_MS = 1_000;
const NAME_LIMIT = 200;

interface AutoBackgroundDeps {
  session: (key: string) => RuntimeSession | undefined;
  /** Move one call's task (LiveSessionManager.backgroundTask); false when it had ended or may not be moved now. */
  move: (key: string, toolUseId: string) => Promise<boolean>;
}

/** What was moved on a session and the model has not been told, by tool call: two messages can each ask for one. `moving`: the moves asked for so far. */
interface Moved { session: RuntimeSession; tasks: Map<string, { taskId: string; name: string }>; moving: Promise<void> }

/** A call of the batch that ended, as the PostToolBatch hook gives it. */
export interface EndedCall { tool_use_id?: string; tool_response?: unknown }

export class AutoBackground {
  /** Per key, one timer for each message still waiting. */
  private readonly waits = new Map<string, Set<{ timer?: NodeJS.Timeout }>>();
  private readonly moved = new Map<string, Moved>();

  constructor(private readonly deps: AutoBackgroundDeps) {}

  /** A message of the owner's (or, for a task, its owning session's) was sent into the key's running turn. `stillWaiting`: the model has not read it and the turn goes on. */
  messageWaits(key: string, stillWaiting: () => boolean): void {
    const session = this.deps.session(key);
    if (!config.steering || !session?.tasks) return;
    const waits = this.waits.get(key) ?? new Set();
    this.waits.set(key, waits);
    const wait: { timer?: NodeJS.Timeout } = {};
    waits.add(wait);
    /** One try per call: a refused one stays as it is. */
    const tried = new Set<string>();
    const waiting = () => waits.has(wait) && session.isAlive() && this.deps.session(key) === session && stillWaiting();
    const look = async (): Promise<void> => {
      for (const task of waiting() ? session.tasks!.foregroundTasks() : []) {
        if (!waiting()) break;
        if (tried.has(task.toolUseId)) continue;
        tried.add(task.toolUseId);
        await this.move(key, session, task);
      }
      if (waiting()) arm(AUTO_BACKGROUND_RECHECK_MS);
      else this.drop(key, waits, wait);
    };
    const arm = (ms: number) => {
      wait.timer = setTimeout(() => {
        void look().catch((err: unknown) => {
          log.warn({ err, key }, "Could not move what a message waits for to the background");
          this.drop(key, waits, wait);
        });
      }, ms);
      wait.timer.unref();
    };
    arm(AUTO_BACKGROUND_AFTER_MS);
  }

  /** The turn is being stopped: nothing more is moved for the messages sent so far. */
  cancel(key: string): void {
    for (const { timer } of this.waits.get(key) ?? []) clearTimeout(timer);
    this.waits.get(key)?.clear();
    this.waits.delete(key);
    this.moved.delete(key);
  }

  /**
   * Read-and-clear, at a tool boundary of the key's main thread: the note on
   * what was moved. A call that ended as it was moved is left out, whatever the
   * CLI answered to the move: it gave its real result, and no report follows.
   */
  async takeNote(key: string, calls: readonly EndedCall[]): Promise<string | undefined> {
    const moved = this.moved.get(key);
    if (!moved) return undefined;
    // The boundary can come before the CLI's answer to the move that caused it is read.
    const answered = await settledWithin(moved.moving, AUTO_BACKGROUND_ANSWER_MS);
    if (this.moved.get(key) !== moved) return undefined;
    if (!answered) log.warn({ key }, "The CLI did not answer a move to the background in time; the model is not told of it");
    this.moved.delete(key);
    if (moved.session !== this.deps.session(key)) return undefined;
    const names = [...moved.tasks].filter(([id, task]) => calls.some((call) => call.tool_use_id === id && wentOn(call, task.taskId))).map(([, task]) => task.name);
    return names.length > 0 ? movedNote(names) : undefined;
  }

  private async move(key: string, session: RuntimeSession, task: WatchTask & { toolUseId: string }): Promise<void> {
    const known = this.moved.get(key);
    const moved: Moved = known?.session === session ? known : { session, tasks: new Map(), moving: Promise.resolve() };
    this.moved.set(key, moved);
    const name = nameOf(task, session.tasks?.getToolCommand(task.toolUseId));
    const asked = this.deps.move(key, task.toolUseId).then((done) => {
      if (!done) return;
      moved.tasks.set(task.toolUseId, { taskId: task.taskId, name });
      log.info({ key, toolUseId: task.toolUseId }, "Moved to the background: a message was waiting for it");
    });
    moved.moving = Promise.allSettled([moved.moving, asked]).then(() => {});
    await settledWithin(asked, AUTO_BACKGROUND_ANSWER_MS);
  }

  private drop(key: string, waits: Set<{ timer?: NodeJS.Timeout }>, wait: { timer?: NodeJS.Timeout }): void {
    waits.delete(wait);
    if (waits.size === 0 && this.waits.get(key) === waits) this.waits.delete(key);
  }
}

/** False when `work` is still open after `ms`; it is left to end by itself, however it ends. */
async function settledWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([work.then(() => true), late]); }
  finally { clearTimeout(timer); }
}

/** Did this call return because its task went to the background? Its result then names the file the task goes on writing to. */
function wentOn(call: EndedCall, taskId: string): boolean {
  return (JSON.stringify(call.tool_response) ?? "").includes(`${taskId}.output`);
}

/** Redacted as written, then folded to one line, then clipped: a folded line reads differently (`--token \` and its value on the next), and a cut can leave half a secret. */
function nameOf(task: WatchTask, command: string | undefined): string {
  const shell = task.taskType === "local_bash";
  const text = shell && command !== undefined ? redactCommand(command) : task.description;
  const kind = shell ? "command" : `subagent${task.subagentType ? ` (${task.subagentType})` : ""}`;
  return neutralizeTomoEventTags(`${kind}: ${clip(text.replace(/\s+/g, " ").trim(), NAME_LIMIT)}`);
}

function movedNote(names: readonly string[]): string {
  return formatTomoEvent("moved-to-background", [
    "A message came in while this turn was waiting, so the harness, not a person, moved what it was waiting for to the background:",
    ...names.map((name) => `- ${name}`),
    "Moved is not finished: each was still running then, and its result comes in a report of its own when it ends. Until you have that report, don't treat it as done or start it again; a step that needs its result waits for the report.",
  ].join("\n"));
}

/** Tells the model at the next tool boundary what was moved. `sign`: a task's envelopes carry its session's nonce. */
export function movedToBackgroundHooks(take: (calls: readonly EndedCall[]) => Promise<string | undefined>, sign: (note: string) => string = (note) => note) {
  return {
    PostToolBatch: [{
      hooks: [async (input: { agent_id?: string; tool_calls?: readonly EndedCall[] }) => {
        // A subagent's batch: the turn that waited is the main thread's.
        if (input.agent_id) return {};
        const note = await take(input.tool_calls ?? []);
        return note ? { hookSpecificOutput: { hookEventName: "PostToolBatch" as const, additionalContext: sign(note) } } : {};
      }],
    }],
  };
}
