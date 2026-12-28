import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { type SubsessionConfig } from "../../src/config/subsessions.js";
import { spawnTask, subsessionHarness, type SubsessionHarness, type Turn, type TurnHandler } from "./subsession-harness.js";
import { MESSAGE_NOTE_MARKER } from "../../src/agent/subsessions/notes.js";
import { type SubsessionServiceDeps } from "../../src/agent/subsessions/service-types.js";

/** Shared by the `subsessions-service*.test.ts` files. */
export type Harness = SubsessionHarness;

/** The current test's temp dir and table file: set by `useTempTable` before each test. */
export let dir = "";
export let path = "";

export function useTempTable(): void {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tomo-subsvc-"));
    path = join(dir, "subsessions.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
}

export function harness(cfg: Partial<SubsessionConfig> = {}, onTurn: TurnHandler = () => ({ ok: true }), deps?: Partial<SubsessionServiceDeps>): Harness {
  return subsessionHarness({ path, cfg, onTurn, deps });
}

/** A turn that makes progress (a tool call) and then does `then`. */
export function working(then?: (turn: Turn, h: Harness) => void): TurnHandler {
  return (turn, h) => {
    h.service.noteToolUse(turn.key);
    then?.(turn, h);
    return { ok: true };
  };
}

// A quote is the owner's words: a group (not the owner's equal) cannot give one (spawn refuses it).
export const spawn = (h: Harness, title = "Fix the bug", parentKey = "dm:owner") => spawnTask(h, { parentKey, title, brief: "Do the thing.", ...(parentKey.startsWith("dm:") ? { quote: ["please fix it"] } : {}) });

/** A harness notice about a task, handed to the owning session as a pinned note. */
export const isNoticeNote = (n: string) => n.includes(MESSAGE_NOTE_MARKER) && /name="[^"]*:notice:/.test(n);
/** The notices `key`'s session was handed (via-main: pinned notes there, never the chat). */
export const noticeNotes = (h: Harness, key = "dm:owner") => (h.notes.get(key) ?? []).filter(isNoticeNote);
/** A task's own words handed to `key`'s session (task_reply, task_ask). */
export const messageNotes = (h: Harness, key = "dm:owner") => (h.notes.get(key) ?? []).filter((n) => n.includes(MESSAGE_NOTE_MARKER) && !isNoticeNote(n));
