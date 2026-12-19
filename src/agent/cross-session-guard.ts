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
 *   (after an interrupt, or a restart: running-agents-ledger.ts), but what
 *   reaches the CLI in `to` is ALWAYS an agent id the CLI itself gave one of
 *   this session's resumable subagents, or `main` from a subagent.
 *
 * WHY IDS ONLY. A name is the model's own words: `Agent({ name })` takes any
 * text, another session's name or a `name [ref]` included, and when the CLI
 * finds no subagent of its own by a name it looks for a session of that
 * name. So a name is never passed on. It is looked up and the call is
 * rewritten to the id it stands for (`updatedInput`); a name with no id is
 * refused. The private-memory gate, which goes last, rewrites shell calls
 * only, so this rewrite is the one the CLI keeps.
 *
 * WHICH IDS. For this process: an id the `SubagentStart` hook reported, and
 * the id (with the name it was started with) in the result of an `Agent` call.
 * Explore and Plan agents are left out: the CLI cannot resume them, and a
 * send to an id it cannot place would go looking elsewhere. From an earlier
 * process (a restart): {@link subagentFromBefore}, an id whose transcript is
 * in the folder of the session's CURRENT SDK conversation (so nothing from
 * before a `/new` or a rewind), named by the id itself or by the session's
 * record of names (subagent-audiences.ts). Anything else is refused: a resume
 * Tomo cannot place is lost, never sent somewhere else.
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
  "Not sent: SendMessage here reaches only a subagent this session started (by its agentId or the name it was started with). "
  + "Other sessions are out of reach. If the work is still needed, start a new subagent for it.";

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const resumable = (agentType: unknown): boolean => typeof agentType !== "string" || !NOT_RESUMABLE_SUBAGENTS.has(agentType);

/** One session's resumable subagents, as this process has seen the CLI start them. */
export class OwnSubagents {
  private readonly ids = new Set<string>();
  /** Name → the id of the latest agent started with it. */
  private readonly names = new Map<string, string>();

  noteId(agentId: string): void {
    this.ids.add(agentId);
  }

  noteNamed(name: string, agentId: string): void {
    this.ids.add(agentId);
    this.names.delete(name);
    this.names.set(name, agentId);
  }

  /** The id `to` stands for: itself when it is one, else the id of the agent of that name. */
  resolve(to: string): string | undefined {
    return this.ids.has(to) ? to : this.names.get(to);
  }
}

/**
 * The gate on `SendMessage`. `fromBefore` gives the id of an agent of an
 * earlier process that `to` stands for; it is asked only for what this
 * process does not know. A call naming an agent by name goes on with its id.
 */
export function sendMessageTargetGate(own: OwnSubagents, fromBefore?: (to: string) => string | undefined): ToolGate {
  return (call) => {
    if (call.name !== SEND_MESSAGE) return ALLOW;
    const input = isRecord(call.input) ? call.input : undefined;
    const to = input ? text(input.to) : undefined;
    if (!input || to === undefined) return deny(NOT_OWN_SUBAGENT);
    if (to === PARENT) return call.caller?.agentId !== undefined ? ALLOW : deny(NOT_OWN_SUBAGENT);
    const id = own.resolve(to) ?? idFromBefore(fromBefore, to);
    if (id === undefined) return deny(NOT_OWN_SUBAGENT);
    return id === to ? ALLOW : { allow: true, rewrite: { ...input, to: id } };
  };
}

/** A record that cannot be read knows nobody. */
function idFromBefore(fromBefore: ((to: string) => string | undefined) | undefined, to: string): string | undefined {
  try {
    return fromBefore?.(to);
  } catch {
    return undefined;
  }
}

/** The gate as a PreToolUse hook on `SendMessage`. */
export function sendMessageTargetHooks(own: OwnSubagents, fromBefore?: (to: string) => string | undefined) {
  return asPreToolUseHook(sendMessageTargetGate(own, fromBefore), { matcher: SEND_MESSAGE });
}

/** The hooks that tell {@link OwnSubagents} which agents the CLI started. Not gates: they never refuse. */
export function ownSubagentHooks(own: OwnSubagents) {
  return {
    SubagentStart: [{
      hooks: [async (input: { agent_id?: unknown; agent_type?: unknown }) => {
        const id = text(input.agent_id);
        if (id && resumable(input.agent_type)) own.noteId(id);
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
        if (!id || !resumable(response?.agentType) || !resumable(request.subagent_type)) return {};
        const name = text(request.name);
        if (name) own.noteNamed(name, id);
        else own.noteId(id);
        return {};
      }],
    }],
  };
}

/**
 * Is `agentId` a resumable subagent of the SDK conversation `sdkSessionId`:
 * is `agent-<id>.jsonl` in its `subagents/` folder, by its exact name (the
 * disk may not tell case apart), and does its meta file, when there is one,
 * name no agent type the CLI cannot resume?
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
    return !isRecord(meta) || resumable(meta.agentType);
  } catch (err) {
    // No meta file: nothing says it cannot be resumed. One that cannot be read: refused.
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * The id of the agent of an earlier process that `to` stands for: `to`
 * itself, or the latest agent on record with that name (`idsNamed`, oldest
 * first), whichever first has its transcript in the current conversation.
 */
export function subagentFromBefore(sdkSessionsDir: string, sdkSessionId: string | undefined, to: string, idsNamed: (name: string) => readonly string[]): string | undefined {
  for (const id of [to, ...[...idsNamed(to)].reverse()]) {
    if (subagentTranscriptExists(sdkSessionsDir, sdkSessionId, id)) return id;
  }
  return undefined;
}
