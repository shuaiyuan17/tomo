/**
 * A line the owner's main conversation left a project, as the project's own
 * record has it: written by Tomo there, not by the owner and not by the
 * project's coordinator. The record says so in a field (`fromMain`); one
 * written before that field existed is known by the sentence it began with.
 * Every reader of a project's conversation asks here, so the line is never
 * taken for the coordinator's words or the owner's.
 */
import { isSpaceSessionKey } from "./keys.js";
import type { SessionMessage } from "./types.js";

/** How such a record began before `fromMain` was written. Never changed: it is matched, not shown. */
const LEGACY_HEAD = "[proactive] From the main conversation, written by Tomo there for this project's coordinator:\n\n";

/** The text the main conversation left, when `record` of the conversation `key` is such a line; undefined for any other record. */
/**
 * Records in the old shape were written only before this moment. A later one
 * that begins with the same sentence is somebody quoting it (a coordinator's
 * `post` writes "[proactive] " and then its own words): only the field marks
 * a line from then on.
 */
export const LEGACY_MAIN_LINES_BEFORE = Date.UTC(2026, 11, 31);

export function mainConversationLine(key: string, record: Pick<SessionMessage, "role" | "content" | "fromMain" | "timestamp">): string | undefined {
  if (record.role !== "assistant" || !isSpaceSessionKey(key)) return undefined;
  if (record.fromMain === true) return record.content;
  return record.fromMain === undefined && record.timestamp < LEGACY_MAIN_LINES_BEFORE && record.content.startsWith(LEGACY_HEAD) ? record.content.slice(LEGACY_HEAD.length) : undefined;
}
