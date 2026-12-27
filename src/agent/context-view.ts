import { readFileSync } from "node:fs";
import { isEnoent } from "../fs-utils.js";
import { parseJsonl } from "../jsonl.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { getSdkSessionPath } from "../sessions/store.js";
import { textOfContent, type TranscriptEvent } from "../sessions/transcript-event.js";
import type { SessionLink } from "../sessions/types.js";

/** A prompt the SDK took: the uuid its transcript record carries, and the Claude session it went to (null until that session's first result). */
export interface SentPrompt {
  uuid: string;
  sessionId(): string | null;
}

/** What a Claude conversation's transcript says its next turn will be shown. */
export interface ContextView {
  /** The text of the user message `uuid`, when it is on the active chain after the newest compact boundary. */
  promptText(uuid: string): string | undefined;
  /** Names every compaction the file has had: another value means one ran in between. */
  compactions: string;
}

type Line = Omit<TranscriptEvent, "message"> & { subtype?: string; isSidechain?: boolean; message?: TranscriptEvent["message"] & { id?: string } };

function isToolResults(line: Line): boolean {
  const content = line.message?.content;
  return Array.isArray(content) && content.length > 0 && content.every((block) => isRecord(block) && block.type === "tool_result");
}

/**
 * The view of the transcript at `path`; undefined when it cannot be read.
 *
 * Only the record counts, never how a turn failed. With the real CLI
 * (tests/cli-probe-context.test.ts) a prompt on this chain is in the
 * next model request, in the same process and in one that resumes, and one
 * that is not there is in neither: a CLI killed just after it sent a request,
 * without eager flush, had not written the prompt down.
 *
 * With a branch the conversation left in the file, which end the CLI resumes
 * is its own choice, not simply the last record: then no prompt is said to be
 * shown.
 */
export function readContextView(path: string): ContextView | undefined {
  let lines: Line[];
  try {
    lines = parseJsonl<Line>(readFileSync(path, "utf8"));
  } catch (err) {
    if (!isEnoent(err)) log.warn({ err, path }, "Could not read the CLI's transcript to see what the next turn is shown");
    return undefined;
  }
  const byUuid = new Map<string, Line>();
  const compactions: string[] = [];
  let leaf: Line | undefined;
  /** The main thread's records after the newest compact boundary. */
  const talk: Line[] = [];
  for (const line of lines) {
    if (!line.uuid) continue;
    byUuid.set(line.uuid, line);
    if (line.subtype === "compact_boundary") talk.length = 0;
    if (line.isCompactSummary || line.subtype === "compact_boundary") compactions.push(line.uuid);
    if ((line.type === "user" || line.type === "assistant") && line.isSidechain !== true) {
      leaf = line;
      talk.push(line);
    }
  }
  const chain = new Map<string, Line>();
  for (let at = leaf; at?.uuid && !chain.has(at.uuid) && at.subtype !== "compact_boundary";) {
    chain.set(at.uuid, at);
    at = at.parentUuid ? byUuid.get(at.parentUuid) : undefined;
  }
  const messageIds = new Set<string | undefined>([...chain.values()].map((line) => line.message?.id).filter((id) => id !== undefined));
  // Calls made side by side leave records beside the chain: a result each, and blocks of the message that made them.
  const beside = (line: Line) => (line.type === "user" ? isToolResults(line) : messageIds.has(line.message?.id));
  const branched = talk.some((line) => !chain.has(line.uuid!) && !beside(line));
  return {
    compactions: compactions.join(" "),
    promptText: (uuid) => {
      const line = branched ? undefined : chain.get(uuid);
      return line?.type === "user" ? textOfContent(line.message?.content, "\n") : undefined;
    },
  };
}

/**
 * What the notes queue asks of a key's conversation (pending-notes-queue.ts
 * NotesContext): the Claude session its next turn resumes, none on another
 * runtime, and that session's transcript under `sdkSessionsDir`.
 */
export function claudeNotesContext(links: { getSessionLink(key: string): SessionLink | undefined }, sdkSessionsDir: string) {
  return {
    sessionId: (key: string): string | undefined => {
      const link = links.getSessionLink(key);
      return link?.runtime === "claude" ? link.id : undefined;
    },
    view: (sdkSessionId: string): ContextView | undefined => readContextView(getSdkSessionPath(sdkSessionId, sdkSessionsDir)),
  };
}
