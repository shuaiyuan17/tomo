/**
 * Claude Code's cross-session messaging, kept to the session's own subagents.
 *
 * WHAT IT IS. The CLI binds an inbox socket for every session (`claude -p`
 * included) and gives the model `ListAgents` and `SendMessage`: other local
 * Claude sessions can be listed and messaged, and a message to an idle
 * session starts a turn there. By default a session that bypasses permission
 * prompts takes a message from another that does too, and every Tomo session
 * runs with `bypassPermissions`. Tomo never uses any of it, and none of its
 * own fences (who a turn is for, what a group may read) would see such a
 * message.
 *
 * WHAT IS TURNED OFF, on every session (sdk-options.ts):
 * - inbound: `crossSessionInbound: "refuse"` in the inline settings, so the
 *   CLI drops every message from another session ({@link CROSS_SESSION_SETTINGS});
 * - listing: `ListAgents` is a disallowed tool ({@link CROSS_SESSION_DISALLOWED_TOOLS});
 * - outbound: `SendMessage` stays, because it is how a subagent is resumed
 *   (after an interrupt, or a restart: running-agents-ledger.ts), but this
 *   gate lets it name only a subagent of this session. Anything else in
 *   `to` (another session's name, a `name [ref]`, a session id, a link) is
 *   refused, and `main` only from a subagent, where it means its own parent.
 *
 * WHO IS THIS SESSION'S. The tool's `to` takes an agent's id or the name it
 * was started with. Known, for this process: every id the `SubagentStart`
 * hook reported, every id a subagent's own call carried, and the id and name
 * of every `Agent` call that returned. Known from before (a restart, a new
 * process): whatever `knownBefore` says, which is the session's record of
 * its subagents (subagent-audiences.ts) and their transcripts under the
 * session's own SDK folder. Unknown is refused: a resume Tomo cannot place
 * is lost, never sent somewhere else.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../is-record.js";
import { ALLOW, deny, type ToolGate } from "../runtime/tool-gate.js";
import { asPreToolUseHook } from "./claude-tool-call.js";
import { SUBAGENT_TOOLS } from "./spawn-gate.js";

/** The CLI tool that lists other sessions. Nothing in Tomo needs it. */
export const CROSS_SESSION_DISALLOWED_TOOLS = ["ListAgents"] as const;

/** Merged into every session's inline settings: drop every message from another session. */
export const CROSS_SESSION_SETTINGS = { crossSessionInbound: "refuse" } as const;

const SEND_MESSAGE = "SendMessage";
/** What a subagent calls its parent conversation. */
const PARENT = "main";

export const NOT_OWN_SUBAGENT =
  "Not sent: SendMessage here reaches only a subagent this session started (by its agentId or the name it was started with). "
  + "Other sessions are out of reach. If the work is still needed, start a new subagent for it.";

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** One session's subagents, as this process has seen them. */
export class OwnSubagents {
  private readonly ids = new Set<string>();
  private readonly names = new Set<string>();

  noteId(agentId: string): void {
    this.ids.add(agentId);
  }

  noteName(name: string): void {
    this.names.add(name);
  }

  knows(to: string): boolean {
    return this.ids.has(to) || this.names.has(to);
  }
}

/**
 * The gate on `SendMessage`. `knownBefore` answers for agents of earlier
 * processes; it is not asked for `main` or for what this process knows.
 */
export function sendMessageTargetGate(own: OwnSubagents, knownBefore?: (to: string) => boolean): ToolGate {
  return (call) => {
    if (call.caller?.agentId !== undefined) own.noteId(call.caller.agentId);
    if (call.name !== SEND_MESSAGE) return ALLOW;
    const to = isRecord(call.input) ? text(call.input.to) : undefined;
    if (to === undefined) return deny(NOT_OWN_SUBAGENT);
    if (to === PARENT) return call.caller?.agentId !== undefined ? ALLOW : deny(NOT_OWN_SUBAGENT);
    if (own.knows(to)) return ALLOW;
    return knownFromBefore(knownBefore, to) ? ALLOW : deny(NOT_OWN_SUBAGENT);
  };
}

/** A record that cannot be read knows nobody. */
function knownFromBefore(knownBefore: ((to: string) => boolean) | undefined, to: string): boolean {
  try {
    return knownBefore?.(to) ?? false;
  } catch {
    return false;
  }
}

/** The gate as a PreToolUse hook on `SendMessage`. */
export function sendMessageTargetHooks(own: OwnSubagents, knownBefore?: (to: string) => boolean) {
  return asPreToolUseHook(sendMessageTargetGate(own, knownBefore), { matcher: SEND_MESSAGE });
}

/** The hooks that tell {@link OwnSubagents} who the session's subagents are. Not gates: they never refuse. */
export function ownSubagentHooks(own: OwnSubagents) {
  return {
    SubagentStart: [{
      hooks: [async (input: { agent_id?: unknown }) => {
        const id = text(input.agent_id);
        if (id) own.noteId(id);
        return {};
      }],
    }],
    PostToolUse: [{
      matcher: [...SUBAGENT_TOOLS].join("|"),
      hooks: [async (input: { tool_input?: unknown; tool_response?: unknown }) => {
        const name = isRecord(input.tool_input) ? text(input.tool_input.name) : undefined;
        if (name) own.noteName(name);
        const id = isRecord(input.tool_response) ? text(input.tool_response.agentId) : undefined;
        if (id) own.noteId(id);
        return {};
      }],
    }],
  };
}

/** Only a bare id names a transcript: anything else could name a path out of the folder. */
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Is `to` the id of a subagent whose transcript is in this SDK session's folder (`<id>/subagents/agent-<to>.jsonl`)? */
export function subagentTranscriptExists(sdkSessionsDir: string, sdkSessionId: string | undefined, to: string): boolean {
  if (!sdkSessionId || !AGENT_ID.test(to)) return false;
  return existsSync(join(sdkSessionsDir, sdkSessionId, "subagents", `agent-${to}.jsonl`));
}
