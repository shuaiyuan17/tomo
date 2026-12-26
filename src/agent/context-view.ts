import { readFileSync } from "node:fs";
import { isEnoent } from "../fs-utils.js";
import { parseJsonl } from "../jsonl.js";
import { log } from "../logger.js";
import { textOfContent, type TranscriptEvent } from "../sessions/transcript-event.js";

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

type Line = TranscriptEvent & { subtype?: string; isSidechain?: boolean };

/**
 * The view of the transcript at `path`; undefined when it cannot be read.
 *
 * Only the record counts, never how a turn failed. With the real CLI
 * (tests/claude-cli-context-contract.test.ts) a prompt on this chain is in the
 * next model request, in the same process and in one that resumes, and one
 * that is not there is in neither: a CLI killed just after it sent a request
 * had not written the prompt down.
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
  for (const line of lines) {
    if (!line.uuid) continue;
    byUuid.set(line.uuid, line);
    if (line.isCompactSummary || line.subtype === "compact_boundary") compactions.push(line.uuid);
    if ((line.type === "user" || line.type === "assistant") && line.isSidechain !== true) leaf = line;
  }
  const chain = new Map<string, Line>();
  for (let at = leaf; at?.uuid && !chain.has(at.uuid) && at.subtype !== "compact_boundary";) {
    chain.set(at.uuid, at);
    at = at.parentUuid ? byUuid.get(at.parentUuid) : undefined;
  }
  return {
    compactions: compactions.join(" "),
    promptText: (uuid) => {
      const line = chain.get(uuid);
      return line?.type === "user" ? textOfContent(line.message?.content, "\n") : undefined;
    },
  };
}
