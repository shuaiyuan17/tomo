import { existsSync, readFileSync } from "node:fs";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { RuntimeSession } from "../runtime/session.js";
import { getSdkSessionPath } from "../sessions/store.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";

/**
 * The record kinds the CLI writes for its own bookkeeping. A file holding only
 * these is one the CLI refuses to resume ("No conversation found"); one record
 * of any other kind, an `attachment` alone included, and it resumes the file
 * (tests/cli-probe-session.test.ts, each kind tried on its own).
 */
const BOOKKEEPING_RECORDS = new Set(["api-request-route", "api-request", "api-request-shape", "api-request-blob", "queue-operation", "atis-latch", "last-prompt"]);

/**
 * Whether the CLI's transcript at `path` holds a conversation it can resume: a
 * record of any kind but its bookkeeping (`BOOKKEEPING_RECORDS`), so a kind
 * Tomo does not know counts as one. "no" only on evidence: the file is missing
 * (ENOENT), or it was read whole and every line parsed as bookkeeping (a CLI
 * killed before its first flush leaves an `api-request-route`). An unreadable
 * file or a line that does not parse is "unknown", never "no". The whole file
 * is read because a "no" needs every line, a torn last one included; a "yes"
 * stops parsing at its first record, and the file this is asked of has at
 * most one turn in it (`SessionLinkStore.noteRetryOfNew`).
 *
 * It and `transcriptHoldsMessage` (folded-steer.ts) read the same file and
 * cannot disagree on a folded steer: the CLI writes the steer's `queued_command`
 * attachment after the turn's own records, in order, so a file holding it
 * holds a conversation here too.
 */
export function transcriptHoldsConversation(path: string): "yes" | "no" | "unknown" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "no";
    log.warn({ err, path }, "Could not read the CLI's transcript");
    return "unknown";
  }
  let unparsed = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: { type?: unknown };
    try { record = JSON.parse(line) as typeof record; } catch { unparsed = true; continue; }
    if (typeof record.type !== "string" || !BOOKKEEPING_RECORDS.has(record.type)) return "yes";
  }
  return unparsed ? "unknown" : "no";
}

/** What the link store reads of the manager's sessions, and the OpenCode write it shares with SessionLinks. */
export interface SessionLinkStoreHost {
  /** Store an OpenCode session's link (`SessionLinks.setOpencodeLink`). Throws when the write fails. */
  setOpencodeLink(key: string, sessionId: string): void;
  /** The runtime a published session runs on. */
  runtimeOf(session: RuntimeSession): RuntimeId | undefined;
  /** Is `session` still the key's entry in the manager's map? */
  isCurrent(key: string, session: RuntimeSession): boolean;
}

/**
 * Getting a live session's id into the registry: at its first turn's start,
 * after a turn, and before a close whose next step reads the registry. Owns
 * the id each new conversation was planned with and the keys whose id the
 * registry refused (retried after the next turn). What a refused write means
 * is each caller's (`storeLink`'s `onFailure`).
 */
export class SessionLinkStore {
  /** Keys whose current SDK session id could not be written to the registry; retried on the next turn completion. */
  private unpersistedLinks = new Set<string>();
  /** The id each session started as a NEW conversation was given (sdkOptions newSdkSessionId). */
  private readonly plannedIds = new WeakMap<RuntimeSession, string>();
  /** Keys whose next build is the R1 retry of a new conversation's first turn, with the id it was planned with (`noteRetryOfNew`). */
  private readonly retriesOfNew = new Map<string, string>();

  constructor(private readonly deps: Pick<LiveSessionManagerDeps, "getSdkSessionId" | "setSdkSessionId" | "opencode">, private readonly host: SessionLinkStoreHost) {}

  /** `session` starts a new conversation under `id`, given by the manager. */
  plan(session: RuntimeSession, id: string): void {
    this.plannedIds.set(session, id);
  }

  /** The id `session` was planned with, when it started a new conversation. */
  plannedId(session: RuntimeSession): string | undefined {
    return this.plannedIds.get(session);
  }

  /**
   * The R1 retry of `session`'s turn is about to resume the key's link: when
   * that turn is the first of a new conversation (`session` was planned with
   * the linked id, stored at `init`, and has no result yet), the next build
   * asks `nothingToResume` whether the CLI ever wrote that conversation down.
   * Only the first turn: it has no history a fresh start could lose, and its
   * link proves Tomo saw the file where it looks (`linkAtInit`). A session with
   * a result always resumes, as the CLI finds its own file by id wherever it is.
   */
  noteRetryOfNew(key: string, session: RuntimeSession): void {
    const planned = this.plannedIds.get(session);
    if (planned !== undefined && session.lastResult === null && this.deps.getSdkSessionId(key) === planned) this.retriesOfNew.set(key, planned);
    else this.retriesOfNew.delete(key);
  }

  /**
   * Whether the key's build is a retry noted by `noteRetryOfNew` whose link,
   * `linkedId`, names a conversation the CLI never wrote down: a CLI killed
   * before its first flush leaves a file with no conversation in it, and the
   * CLI refuses to resume it ("No conversation found") or to start a new one
   * under its id. Read when the build has waited for the dead CLI to exit, so a
   * SIGTERM's last flush is in; that wait is bounded (IDLE_REAP_CLOSE_WAIT_MS)
   * and the build goes on after it. A CLI still writing then can only add the
   * turn's records to a file the retry no longer uses: a stray file under the
   * old id, no history lost (the turn is the conversation's first). Consumes
   * the note.
   */
  nothingToResume(key: string, linkedId: string | undefined): boolean {
    const noted = this.retriesOfNew.get(key);
    this.retriesOfNew.delete(key);
    if (linkedId === undefined || noted !== linkedId) return false;
    const path = getSdkSessionPath(linkedId, config.sdkSessionsDir);
    const holds = transcriptHoldsConversation(path);
    if (holds === "unknown") log.warn({ key, sessionId: linkedId }, "Could not tell whether the CLI wrote the new conversation down; the retry resumes it");
    return holds === "no";
  }

  /** Does the registry still lack the key's current id after a refused write? */
  isUnpersisted(key: string): boolean {
    return this.unpersistedLinks.has(key);
  }

  /** A write of the key's id was refused (true) or went through (false). */
  setUnpersisted(key: string, unpersisted: boolean): void {
    if (unpersisted) this.unpersistedLinks.add(key);
    else this.unpersistedLinks.delete(key);
  }

  /**
   * Store a new conversation's link at its first turn's `init` (the id is ours,
   * `plan`): from the result only, a daemon dying mid-turn would start blank
   * and could redo work; before `init` the transcript may not exist. An
   * unwritable registry does not fail the turn.
   */
  linkAtInit(key: string, session: RuntimeSession): void {
    const planned = this.plannedIds.get(session);
    if (!planned || !this.host.isCurrent(key, session)) return;
    try {
      if (this.deps.getSdkSessionId(key)) return;
      if (!existsSync(getSdkSessionPath(planned, config.sdkSessionsDir))) return;
      this.deps.setSdkSessionId(key, planned);
      log.info({ sessionId: planned, key }, "Session ID stored at the first turn's start");
    } catch (err) {
      log.warn({ err, sessionId: planned, key }, "Could not store the SDK session link at the first turn's start; the turn's result stores it");
    }
  }

  /**
   * Store the session's id. When the registry holds the id this conversation
   * was given (stored at its first turn's start) and the SDK ran it under
   * another, that entry is corrected in place.
   */
  private setLink(key: string, session: RuntimeSession, sid: string): void {
    const planned = this.plannedIds.get(session);
    if (planned !== undefined && planned !== sid && this.deps.getSdkSessionId(key) === planned) {
      log.warn({ key, planned, sessionId: sid }, "The SDK ran a new conversation under another id than the one it was given; storing the SDK's");
      this.deps.setSdkSessionId(key, sid, planned);
    } else {
      this.deps.setSdkSessionId(key, sid);
    }
  }

  /**
   * Whether the registry still has to learn this session's id: it has none,
   * an earlier write failed, or it holds the id stored at the first turn's
   * start and the SDK ran the conversation under another (the SDK's is the
   * one that can be resumed).
   */
  private linkOwed(key: string, session: RuntimeSession, sid: string): boolean {
    if (this.unpersistedLinks.has(key)) return true;
    const linked = this.deps.getSdkSessionId(key);
    if (!linked) return true;
    const planned = this.plannedIds.get(session);
    return planned !== undefined && linked === planned && sid !== planned;
  }

  /**
   * Store the SDK id when `due` says the registry still lacks it, for a
   * session about to close or after a turn; `onFailure` decides what a refused
   * write means. Success clears `unpersistedLinks`. "owed" (`linkOwed`): no id,
   * a failed write, or the planned id the SDK replaced (another id is left
   * alone). "differs": anything but this id, for a path whose next step reads it.
   */
  storeLink(key: string, session: RuntimeSession, due: "owed" | "differs", onFailure: (err: unknown) => void): "not-due" | "stored" | "failed" {
    const sid = session.getSessionId();
    if (!sid) return "not-due";
    // An OpenCode session's link is stored when it is published; this is the retry of a write that failed.
    const opencode = this.host.runtimeOf(session) === "opencode";
    const owed = opencode
      ? this.unpersistedLinks.has(key) || this.deps.opencode?.resumeId(key) !== sid
      : due === "owed"
        ? this.linkOwed(key, session, sid)
        : this.unpersistedLinks.has(key) || this.deps.getSdkSessionId(key) !== sid;
    if (!owed) return "not-due";
    try {
      if (opencode) this.host.setOpencodeLink(key, sid);
      else this.setLink(key, session, sid);
    } catch (err) {
      onFailure(err);
      return "failed";
    }
    this.unpersistedLinks.delete(key);
    return "stored";
  }
}
