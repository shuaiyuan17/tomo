/**
 * Claude Code's cross-session messaging, kept to the session's own subagents.
 * The CLI lets the model list and message other local sessions, a message to
 * an idle one starts a turn there, and bypass-mode sessions accept each other's
 * messages; none of Tomo's fences would see one. So on every session: inbound
 * refused ({@link CROSS_SESSION_SETTINGS}), `ListAgents` disallowed, and
 * `SendMessage` (how a subagent is resumed) may target only one of this
 * session's resumable subagents by id, or `main` from a subagent.
 *
 * Ids only: a name the CLI cannot place among its own subagents is looked up
 * among sessions. Known ids: those this process saw start (Explore and Plan
 * excluded: not resumable), or, after a restart, one with a transcript under
 * the current SDK conversation ({@link subagentTranscriptExists}).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isRecord } from "../is-record.js";
import { ALLOW, deny, type ToolGate } from "../runtime/tool-gate.js";
import { subagentMetaFile, subagentTranscriptFile } from "../web/sdk-transcript.js";
import { asPreToolUseHook } from "./claude-tool-call.js";
import { NOT_RESUMABLE_SUBAGENTS } from "./running-agents-ledger.js";
import { SUBAGENT_TOOLS } from "./spawn-gate.js";

/** The CLI tool that lists other sessions. Nothing in Tomo needs it. */
export const CROSS_SESSION_DISALLOWED_TOOLS = ["ListAgents"] as const;

/** Merged into every session's inline settings: drop every message from another session. */
export const CROSS_SESSION_SETTINGS = { crossSessionInbound: "refuse" } as const;

/** The same for a `claude -p` Tomo runs itself (`--settings` still applies under `--safe-mode`). */
export const CROSS_SESSION_CLI_ARGS = ["--settings", JSON.stringify(CROSS_SESSION_SETTINGS)] as const;

const SEND_MESSAGE = "SendMessage";
/** What a subagent calls its parent conversation. */
const PARENT = "main";

export const NOT_OWN_SUBAGENT =
  "Not sent: SendMessage here takes only the agentId of a subagent this session started (the `agentId` in its Agent result, format `a…`), not its name. "
  + "Other sessions are out of reach. If the work is still needed and you have no agentId for it, start a new subagent.";

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
/** No type given is the default agent; anything but a string naming a type the CLI can resume is not. */
const resumable = (agentType: unknown): boolean => agentType === undefined || (typeof agentType === "string" && !NOT_RESUMABLE_SUBAGENTS.has(agentType));

/** One session's resumable subagents, by id, as this process has seen the CLI start them. */
export class OwnSubagents {
  private readonly ids = new Set<string>();
  /** Agents seen to start that the CLI cannot resume (Explore, Plan): refused, whatever a record from before says. */
  private readonly notResumable = new Set<string>();

  noteId(agentId: string): void {
    if (!this.notResumable.has(agentId)) this.ids.add(agentId);
  }

  noteNotResumable(agentId: string): void {
    this.notResumable.add(agentId);
    this.ids.delete(agentId);
  }

  knows(agentId: string): boolean {
    return this.ids.has(agentId);
  }

  cannotResume(agentId: string): boolean {
    return this.notResumable.has(agentId);
  }
}

/**
 * The deny-only gate on `SendMessage`. `fromBefore` (an earlier process's ids)
 * is asked only for what this process does not know.
 */
function sendMessageTargetGate(own: OwnSubagents, fromBefore?: (agentId: string) => boolean): ToolGate {
  return (call) => {
    if (call.name !== SEND_MESSAGE) return ALLOW;
    const to = isRecord(call.input) ? text(call.input.to) : undefined;
    if (to === undefined) return deny(NOT_OWN_SUBAGENT);
    if (to === PARENT) return call.caller?.agentId !== undefined ? ALLOW : deny(NOT_OWN_SUBAGENT);
    if (own.cannotResume(to)) return deny(NOT_OWN_SUBAGENT);
    return own.knows(to) || knownFromBefore(fromBefore, to) ? ALLOW : deny(NOT_OWN_SUBAGENT);
  };
}

/** A record that cannot be read knows nobody. */
function knownFromBefore(fromBefore: ((agentId: string) => boolean) | undefined, agentId: string): boolean {
  try {
    return fromBefore?.(agentId) ?? false;
  } catch {
    return false;
  }
}

/** The gate as a PreToolUse hook on `SendMessage`. */
export function sendMessageTargetHooks(own: OwnSubagents, fromBefore?: (agentId: string) => boolean) {
  return asPreToolUseHook(sendMessageTargetGate(own, fromBefore), { matcher: SEND_MESSAGE });
}

/** The hooks that tell {@link OwnSubagents} which agents the CLI started. Not gates: they never refuse. */
export function ownSubagentHooks(own: OwnSubagents) {
  return {
    SubagentStart: [{
      hooks: [async (input: { agent_id?: unknown; agent_type?: unknown }) => {
        const id = text(input.agent_id);
        if (!id) return {};
        if (resumable(input.agent_type)) own.noteId(id);
        else own.noteNotResumable(id);
        return {};
      }],
    }],
    PostToolUse: [{
      matcher: [...SUBAGENT_TOOLS].join("|"),
      hooks: [async (input: { tool_input?: unknown; tool_response?: unknown }) => {
        const response = isRecord(input.tool_response) ? input.tool_response : undefined;
        const id = response ? text(response.agentId) : undefined;
        const request = isRecord(input.tool_input) ? input.tool_input : {};
        if (!id) return {};
        if (resumable(response?.agentType) && resumable(request.subagent_type)) own.noteId(id);
        else own.noteNotResumable(id);
        return {};
      }],
    }],
  };
}

/**
 * Is `agentId` a resumable subagent of `sdkSessionId`: `agent-<id>.jsonl` in its
 * `subagents/` folder by exact name (the disk may fold case), with a meta file
 * naming no unresumable type? No meta file: no.
 */
export function subagentTranscriptExists(sdkSessionsDir: string, sdkSessionId: string | undefined, agentId: string): boolean {
  const file = sdkSessionId ? subagentTranscriptFile(sdkSessionsDir, sdkSessionId, agentId) : undefined;
  if (!file) return false;
  let names: string[];
  try {
    names = readdirSync(dirname(file));
  } catch {
    return false;
  }
  if (!names.includes(`agent-${agentId}.jsonl`)) return false;
  try {
    const meta = JSON.parse(readFileSync(subagentMetaFile(file), "utf8")) as unknown;
    return isRecord(meta) && resumable(meta.agentType);
  } catch {
    return false;
  }
}
