import type { ShellCall } from "../runtime/session.js";
import type { ReplyContext } from "./turn-request.js";

/** A `tool_use` block as the stream carries it. */
export interface ToolUse { id?: string; name: string; input?: Record<string, unknown> }

/** A call the stream has shown and not yet answered. */
interface OpenCall {
  name: string;
  startedAt: number;
  /** The reply context of the main-thread turn that issued it. */
  issuer?: ReplyContext;
  /** An Agent or Task call's `subagent_type`: the name its subagent's own calls are logged under. */
  subagentType?: string;
}

/** What is known of a call as its result arrives. `shell`: a Bash call's command, while it is still kept. */
export interface AnsweredCall { name: string; startedAt: number; issuer?: ReplyContext; shell?: ShellCall }

const COMMANDS_KEPT = 256;
const COMMAND_LIMIT = 64 * 1024;

/**
 * One CLI's tool calls by `tool_use` id, main thread and subagents alike: open
 * from the block that makes the call to its result, which carries only the id.
 * A Bash call's command outlives its result, for the web task view.
 */
export class ToolCallLog {
  private readonly open = new Map<string, OpenCall>();
  private readonly commands = new Map<string, string>();

  /** A call was made (a block with no id is not tracked). `issuer`: the running turn's context, for a main-thread call. */
  started(call: ToolUse, issuer?: ReplyContext): void {
    if (!call.id) return;
    // The same id shown again keeps what its first block alone said.
    const before = this.open.get(call.id);
    const subagentType = this.subagentTypeOf(call) ?? before?.subagentType;
    const from = issuer ?? before?.issuer;
    this.open.set(call.id, { name: call.name, startedAt: Date.now(), ...(from ? { issuer: from } : {}), ...(subagentType ? { subagentType } : {}) });
    const command = call.input?.command;
    if (call.name !== "Bash" || typeof command !== "string") return;
    this.commands.set(call.id, command.slice(0, COMMAND_LIMIT));
    if (this.commands.size > COMMANDS_KEPT) this.commands.delete(this.commands.keys().next().value!);
  }

  /** The result of call `id` arrived: the call, no longer open. Undefined for a call never seen, or answered already. */
  answered(id: string): AnsweredCall | undefined {
    const call = this.open.get(id);
    if (!call) return undefined;
    this.open.delete(id);
    const command = call.name === "Bash" ? this.commands.get(id) : undefined;
    return { name: call.name, startedAt: call.startedAt, ...(call.issuer ? { issuer: call.issuer } : {}), ...(command !== undefined ? { shell: { command, startedAt: call.startedAt } } : {}) };
  }

  /** The name a subagent's calls are logged under: the type its open Agent or Task call `callId` named. */
  agentOf(callId: string): string {
    return this.open.get(callId)?.subagentType ?? "subagent";
  }

  /** The full command of a Bash call seen here, if still kept. */
  command(id: string): string | undefined {
    return this.commands.get(id);
  }

  private subagentTypeOf(call: ToolUse): string | undefined {
    if (call.name !== "Agent" && call.name !== "Task") return undefined;
    const type = (call.input as { subagent_type?: string } | undefined)?.subagent_type;
    return type || undefined;
  }
}
