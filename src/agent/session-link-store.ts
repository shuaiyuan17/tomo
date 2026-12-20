import { existsSync } from "node:fs";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { RuntimeSession } from "../runtime/session.js";
import { getSdkSessionPath } from "../sessions/store.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";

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

  constructor(private readonly deps: Pick<LiveSessionManagerDeps, "getSdkSessionId" | "setSdkSessionId" | "opencode">, private readonly host: SessionLinkStoreHost) {}

  /** `session` starts a new conversation under `id`, given by the manager. */
  plan(session: RuntimeSession, id: string): void {
    this.plannedIds.set(session, id);
  }

  /** The id `session` was planned with, when it started a new conversation. */
  plannedId(session: RuntimeSession): string | undefined {
    return this.plannedIds.get(session);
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
