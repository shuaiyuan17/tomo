/**
 * task_transcript: a local Claude task's last turns, read from its SDK session
 * file, so the owning session can check what a task did instead of taking its
 * report on trust. Read-only, bounded: the tail of the file, a few turns, each
 * part cut short. Other backends keep their conversation elsewhere (OpenCode's
 * store, the cloud session, the agent CLI) and are not read.
 */
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { parseEntry, sessionTranscriptFile, turnStart, type Block, type ResultPart } from "../../web/sdk-transcript.js";
import { scrubDeep, scrubKnownSecrets } from "../../credentials/redactor.js";

export const TRANSCRIPT_TURNS_DEFAULT = 3;
export const TRANSCRIPT_TURNS_MAX = 10;
/** Only the end of the file is read: a long task's file runs to many MB. */
const TAIL_BYTES = 2 * 1024 * 1024;
/** The whole answer; past it the oldest lines go. */
const TOTAL_MAX = 24_000;
const INPUT_MAX = 1_500;
const TEXT_MAX = 1_500;
const TOOL_INPUT_MAX = 300;
const TOOL_RESULT_MAX = 300;

export type TaskTranscript =
  /** `turns`: whole turns shown; `cut`: the oldest lines did not fit; `partial`: the end of a turn begun before the part read. */
  | { ok: true; text: string; turns: number; cut: boolean; partial: boolean }
  /** `nothing_recent`: the end of the file holds no record that can be shown (its last one is larger than what is read). */
  | { ok: false; reason: "no_session" | "unreadable" | "nothing_recent" };

/** `sdkSessionId` undefined: the task has no Claude conversation yet. */
export async function readTaskTranscript(sdkSessionsDir: string, sdkSessionId: string | undefined, turns: number): Promise<TaskTranscript> {
  const path = sdkSessionId ? sessionTranscriptFile(sdkSessionsDir, sdkSessionId) : undefined;
  if (!path) return { ok: false, reason: "no_session" };
  let tail: string;
  try {
    tail = await readTail(path, TAIL_BYTES);
  } catch (err) {
    // Unreadable is not empty: only a missing file means there is no conversation.
    return { ok: false, reason: (err as NodeJS.ErrnoException).code === "ENOENT" ? "no_session" : "unreadable" };
  }
  const { before, turns: all } = splitTurns(tail);
  const want = Math.max(1, Math.min(turns, TRANSCRIPT_TURNS_MAX));
  const picked = all.slice(-want);
  const partial = picked.length < want && before.length > 0;
  const lines = [...(partial ? ["--- (the end of an earlier turn) ---", ...before] : []), ...picked.flat()];
  if (lines.length === 0) return { ok: false, reason: "nothing_recent" };
  const { text, cut } = fit(lines);
  return { ok: true, text, turns: picked.length, cut, partial };
}

/** The last `bytes` of the file, starting at a whole line (a newline byte never falls inside a UTF-8 character). */
async function readTail(path: string, bytes: number): Promise<string> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size } = await fd.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fd.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    if (start === 0) return text;
    const nl = text.indexOf("\n");
    return nl < 0 ? "" : text.slice(nl + 1);
  } finally {
    await fd.close();
  }
}

/** Lines per turn, a turn starting at its prompt (turnStart); `before`: what comes ahead of the first one read. */
function splitTurns(tail: string): { before: string[]; turns: string[][] } {
  const before: string[] = [];
  const turns: string[][] = [];
  const current = () => turns.at(-1) ?? before;
  for (const line of tail.split("\n")) {
    if (!line.trim()) continue;
    const joined = midTurnInput(line);
    if (joined) { current().push(`[input, joined mid-turn] ${clip(joined, INPUT_MAX)}`); continue; }
    // A /compact of Tomo's own leaves its command and its output as prompts nobody wrote: no turns, or the last one asked for is a receipt.
    if (isCommandRecord(line)) continue;
    const start = turnStart(line);
    if (start) turns.push([`--- turn at ${new Date(start.at).toISOString()} ---`]);
    const { entry } = parseEntry(line);
    if (entry.kind === "queued") {
      current().push(`[input, joined mid-turn] ${clip(entry.prompt, INPUT_MAX)}`);
      continue;
    }
    // Subagents' records are theirs; the task's own turns are what is asked about.
    if (entry.kind !== "message" || entry.sidechain) continue;
    // What the CLI slipped in (a skill's text, an image's size) is not the task's input; a compaction summary is the task's own past, retold.
    const flags = recordFlags(line);
    if (flags.compactSummary) { current().push("[compacted: its earlier conversation was summarized here]"); continue; }
    if (flags.meta) continue;
    current().push(...entryLines(entry.role, entry.content));
  }
  return { before, turns };
}

/** A CLI command's record or what it printed (`/compact`), kept by the CLI as a user message without `isMeta`. */
function isCommandRecord(line: string): boolean {
  const { entry } = parseEntry(line);
  return entry.kind === "message" && entry.role === "user" && typeof entry.content === "string"
    && /^\s*<(?:command-name|command-message|local-command-(?:stdout|stderr))>/.test(entry.content);
}

/** A message Tomo handed a running turn (mid-turn-hook.ts), without its opening note and the envelope nonce; undefined for any other record. */
function midTurnInput(line: string): string | undefined {
  if (!line.includes("subsession-mid-turn")) return undefined;
  let record: { type?: unknown; attachment?: { type?: unknown; content?: unknown } };
  try { record = JSON.parse(line) as typeof record; } catch { return undefined; }
  if (record.type !== "attachment" || record.attachment?.type !== "hook_additional_context") return undefined;
  const content = record.attachment.content;
  const text = (Array.isArray(content) ? content : [content]).filter((part): part is string => typeof part === "string").join("\n");
  const note = /^\s*<tomo-event type="subsession-mid-turn"[^>]*>[\s\S]*?<\/tomo-event>\s*/;
  if (!note.test(text)) return undefined;
  return text.replace(note, "").replace(/ nonce="[^"]*"/g, "") || undefined;
}

function recordFlags(line: string): { meta: boolean; compactSummary: boolean } {
  try {
    const r = JSON.parse(line) as { isMeta?: unknown; isCompactSummary?: unknown };
    return { meta: r.isMeta === true, compactSummary: r.isCompactSummary === true };
  } catch {
    return { meta: false, compactSummary: false };
  }
}

function entryLines(role: "user" | "assistant", content: string | Block[]): string[] {
  const said = role === "user" ? "input" : "task";
  const max = role === "user" ? INPUT_MAX : TEXT_MAX;
  if (typeof content === "string") return [`[${said}] ${clip(content, max)}`];
  return content.flatMap((b): string[] => {
    switch (b.type) {
      case "text": return b.text.trim() ? [`[${said}] ${clip(b.text, max)}`] : [];
      // Scrubbed before it is escaped: a secret JSON-escaped no longer matches.
      case "tool_use": return [`[tool] ${b.name} ${clip(JSON.stringify(scrubDeep(b.input)), TOOL_INPUT_MAX, false)}`];
      case "tool_result": return [`[result${b.isError ? ", error" : ""}] ${clip(resultText(b.parts), TOOL_RESULT_MAX)}`];
      case "image": return [`[${said}] (an image)`];
      default: return [];
    }
  });
}

function resultText(parts: readonly ResultPart[]): string {
  return parts.map((p) => (p.type === "text" ? p.text : p.type === "image" ? "(an image)" : `(${p.name})`)).join(" ") || "(empty)";
}

/** One line, at most `max` characters; known secrets go before the text is reshaped, or a multi-line or cut one would not match. */
function clip(text: string, max: number, scrub = true): string {
  const one = (scrub ? scrubKnownSecrets(text) : text).replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  // Not between the halves of a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(one.charAt(max - 2)) ? max - 2 : max - 1;
  return `${one.slice(0, end)}…`;
}

/** The newest lines that fit TOTAL_MAX, oldest dropped first. */
function fit(lines: string[]): { text: string; cut: boolean } {
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    size += lines[i]!.length + 1;
    if (size > TOTAL_MAX) return { text: ["(earlier lines left out)", ...kept.reverse()].join("\n"), cut: true };
    kept.push(lines[i]!);
  }
  return { text: kept.reverse().join("\n"), cut: false };
}
