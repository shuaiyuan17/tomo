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
 *   gate lets `to` be only the id of one of this session's resumable
 *   subagents, or `main` from a subagent (its parent). Nothing else.
 *
 * WHY IDS ONLY, NO NAMES. A name is the model's own words: `Agent({ name })`
 * takes any text, another session's name or a `name [ref]` included, and when
 * the CLI finds no subagent of its own by a name it looks for a session of
 * that name. An id is the CLI's own, and the interrupted-agents notice names
 * agents by id. So a name is refused, with a reason that asks for the id.
 *
 * WHICH IDS. For this process: an id the `SubagentStart` hook reported, and
 * the id in the result of an `Agent` call. Explore and Plan agents are left
 * out: the CLI cannot resume them, and a send to an id it cannot place would
 * go looking elsewhere. From an earlier process (a restart):
 * {@link subagentTranscriptExists}, an id whose transcript is in the folder of
 * the session's CURRENT SDK conversation (nothing from before a `/new` or a
 * rewind). Anything else is refused: a resume Tomo cannot place is lost, never
 * sent somewhere else.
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
 * The gate on `SendMessage`. Deny-only. `fromBefore` says whether an id is
 * one of an earlier process's; it is asked only for what this process does
 * not know.
 */
export function sendMessageTargetGate(own: OwnSubagents, fromBefore?: (agentId: string) => boolean): ToolGate {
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
        // Only an agent the CLI says it started: its id is in the result.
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
 * Is `agentId` a resumable subagent of the SDK conversation `sdkSessionId`:
 * is `agent-<id>.jsonl` in its `subagents/` folder, by its exact name (the
 * disk may not tell case apart), and is its meta file there, an object that
 * names no agent type the CLI cannot resume? No meta file: not known to be
 * resumable, so no.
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
    // Only a meta file that is an object and names a type that can be resumed.
    return isRecord(meta) && resumable(meta.agentType);
  } catch {
    // Missing or unreadable: nothing says it can be resumed.
    return false;
  }
}
