/**
 * Browser takeover, the daemon's half: an agent asks the owner to operate one
 * tab of one of its ego task spaces (a CAPTCHA, a second factor), the web UI
 * shows a card, and the owner drives that tab from the browser until they hand
 * it back. The web process runs the bridge and the picture (src/web/takeover.ts);
 * this side keeps the record, the one-at-a-time rule, the deadlines, and tells
 * the asking session how it ended.
 *
 * The task space stays the agent's throughout (ego's own handOff would pause
 * every browser command, the bridge's included). Nothing here ever sees a frame.
 */
import { randomUUID } from "node:crypto";
import { log } from "../logger.js";
import type { TakeoverLog } from "./log.js";
import { setTakeoverHold } from "./hold.js";

/** A request nobody accepted ends this long after it was made. */
export const TAKEOVER_PENDING_MS = 10 * 60_000;
/** An accepted takeover ends after this long whatever the web side does (it ends its own sooner: TAKEOVER_ACTIVE_MAX_MS). */
export const TAKEOVER_ACTIVE_BACKSTOP_MS = 16 * 60_000;
/**
 * Closed from this side (the backstop), a takeover ends once the web process
 * says its bridge is gone, or after this long whatever it says (that process
 * died: the bridge ends itself when its socket closes).
 */
export const TAKEOVER_STOP_WAIT_MS = 30_000;
export const MAX_TAKEOVER_REASON = 300;

export type TakeoverResult = "done" | "failed" | "expired";
/** Who asked: the owner's own conversation, or one of the owner's tasks. */
export type TakeoverRequester = { kind: "owner" } | { kind: "task"; taskId: string; title?: string };

export interface TakeoverRecord {
  id: string;
  sessionKey: string;
  requester: TakeoverRequester;
  space: string;
  tab: string;
  /** Which space and tab the owner agreed to: the bridge refuses any other (a name or label can be reused meanwhile). */
  spaceId: string;
  targetId: string;
  reason: string;
  /** The tab's address when asked, and the host shown on the card. */
  url: string;
  site: string;
  requestedAt: number;
  expiresAt: number;
  /** `stopping`: closed here, waiting for the web process to say the bridge is gone (`ending`: how it is then told). */
  state: "pending" | "active" | "stopping";
  acceptedAt?: number;
  ending?: TakeoverResult;
  /** An accept is checking for running browser commands. */
  accepting?: boolean;
}

/** What the card shows: never the full address. */
export interface TakeoverView {
  id: string;
  site: string;
  /** The task space's name, so the owner sees which one they are asked into. */
  space: string;
  reason: string;
  state: "pending" | "active";
  expiresAt: number;
  requester: TakeoverRequester;
}

/** Finding the tab before asking (its address, or why it cannot be used). */
export type TabLookup = { ok: true; url: string; targetId: string; spaceId: string } | { ok: false; reason: string };

export interface TakeoverDeps {
  /** Looks the tab up in ego (src/browser-takeover/ego.ts). */
  lookup(space: string, tab: string): Promise<TabLookup>;
  /** How many ego-browser commands are running (an agent's, a task's, whatever the backend). */
  commandsRunning(): Promise<number>;
  /** Whether the web UI is serving the owner's conversation now (the card's only home). */
  surfaceReady(): boolean;
  /** Replaces the cards' list in the web UI. */
  publish(views: TakeoverView[]): void;
  /** Rings the owner (their chat, by the doorbell rule). */
  ring(record: TakeoverRecord): void;
  /** Tells the asking session how it ended (a harness event; a task gets it as input). */
  deliver(sessionKey: string, result: TakeoverResult, body: string): void;
  log: TakeoverLog;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type TakeoverRequestResult =
  | { status: "pending"; id: string; site: string; expiresAt: number }
  | { status: "refused"; reason: string };

export type TakeoverAcceptResult = { ok: true; space: string; tab: string; spaceId: string; targetId: string; origin: string; site: string } | { ok: false; status: number; code: string };
export type TakeoverFinishResult = { ok: true } | { ok: false; status: number; code: string };

/** Host only: the path and query can carry tokens. */
export function siteOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.protocol.replace(/:$/, "");
  } catch { return ""; }
}

/** Origin only: what the asking session is told of an address (it goes into a transcript). */
export function shownOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin !== "null" ? parsed.origin : parsed.protocol;
  } catch { return ""; }
}

/** Origin and path only: a query or fragment can carry a one-time code (a sign-in callback). */
export function shownUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin !== "null" ? `${parsed.origin}${parsed.pathname}` : `${parsed.protocol}${parsed.pathname}`;
  } catch { return ""; }
}

export class TakeoverService {
  private record: TakeoverRecord | undefined;
  private timer: unknown;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: TakeoverDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /** The cards: a takeover being stopped has none (the web process stops its bridge when its card goes). */
  views(): TakeoverView[] {
    const r = this.record;
    return r && r.state !== "stopping" ? [{ id: r.id, site: r.site, space: r.space, reason: r.reason, state: r.state, expiresAt: r.expiresAt, requester: r.requester }] : [];
  }

  /** The open takeover, for the web process (which space and tab its bridge binds). */
  current(): TakeoverRecord | undefined { return this.record ? { ...this.record } : undefined; }

  async request(input: { sessionKey: string; requester: TakeoverRequester; space: string; tab: string; reason: string }): Promise<TakeoverRequestResult> {
    if (this.record) {
      return { status: "refused", reason: this.record.sessionKey === input.sessionKey
        ? "You already have a browser takeover open; wait for its <tomo-event type=\"browser-takeover\">."
        : "Another conversation has a browser takeover open, and only one can be open at a time. Try again later, or ask the owner in words." };
    }
    if (!this.deps.surfaceReady()) {
      return { status: "refused", reason: "The web UI is not running, so the owner has nowhere to take over the browser. Ask the owner in words to do this step at the computer." };
    }
    const found = await this.deps.lookup(input.space, input.tab);
    if (!found.ok) return { status: "refused", reason: found.reason };
    // Checked again: another request may have been made while ego was asked.
    if (this.record) return { status: "refused", reason: "Another browser takeover was opened meanwhile; only one can be open at a time. Try again later." };
    const at = this.now();
    const record: TakeoverRecord = {
      id: randomUUID(), sessionKey: input.sessionKey, requester: input.requester, space: input.space, tab: input.tab, spaceId: found.spaceId, targetId: found.targetId,
      reason: input.reason.slice(0, MAX_TAKEOVER_REASON), url: found.url, site: siteOf(found.url) || "?",
      requestedAt: at, expiresAt: at + TAKEOVER_PENDING_MS, state: "pending",
    };
    this.record = record;
    this.arm(TAKEOVER_PENDING_MS, record.id);
    this.deps.log.write({ event: "requested", id: record.id, session: record.sessionKey, site: record.site, at });
    log.info({ id: record.id, sessionKey: record.sessionKey, site: record.site }, "Browser takeover requested");
    this.publish();
    try { this.deps.ring(record); } catch (err) { log.warn({ err }, "Could not ring the owner about a browser takeover"); }
    return { status: "pending", id: record.id, site: record.site, expiresAt: record.expiresAt };
  }

  /**
   * The owner pressed Take over: the web process may start its bridge. While
   * other ego-browser commands run (an agent mid-script) it is refused with
   * `takeover_browser_busy`, unless the owner chose to start anyway (`force`).
   */
  async accept(id: string, force = false): Promise<TakeoverAcceptResult> {
    const r = this.record;
    if (!r || r.id !== id) return { ok: false, status: 404, code: "takeover_closed" };
    if (r.state !== "pending" || r.accepting) return { ok: false, status: 409, code: "takeover_active" };
    // From here no conversation's shell reaches ego (src/agent/browser-takeover-guard.ts), so none starts while the running ones are counted.
    setTakeoverHold(r.space);
    r.accepting = true;
    const running = force ? 0 : await this.deps.commandsRunning().catch(() => 0);
    r.accepting = false;
    if (this.record !== r || r.state !== "pending") return { ok: false, status: 404, code: "takeover_closed" };
    if (running > 0) {
      setTakeoverHold(undefined);
      return { ok: false, status: 409, code: "takeover_browser_busy" };
    }
    r.state = "active";
    r.acceptedAt = this.now();
    this.arm(TAKEOVER_ACTIVE_BACKSTOP_MS, id);
    this.deps.log.write({ event: "accepted", id, at: r.acceptedAt, ...(force ? { note: "forced" } : {}) });
    this.publish();
    return { ok: true, space: r.space, tab: r.tab, spaceId: r.spaceId, targetId: r.targetId, origin: shownOrigin(r.url), site: r.site };
  }

  /**
   * The takeover ended: the owner gave it back (`done`), gave up (`failed`, also
   * from the card without taking over), or the web side's time ran out
   * (`expired`), or the web side could not reach the tab (`unreachable`, told
   * as failed) or found another tab or space under the names (`changed`, told
   * as failed). The web process says so only once its bridge is gone; for a
   * takeover closed here, whatever it says (`stopped`) confirms that, and the
   * session is told what closed it. `url`: the tab's address at the end, when known.
   */
  finish(id: string, result: TakeoverResult | "unreachable" | "changed" | "stopped", url?: string, label?: string): TakeoverFinishResult {
    const r = this.record;
    if (!r || r.id !== id) return { ok: false, status: 404, code: "takeover_closed" };
    if (r.state === "stopping") this.end(r, r.ending ?? "expired", url, label);
    else if (result === "stopped") this.end(r, "expired", url, label);
    else if (result === "changed") this.end(r, "failed", undefined, undefined, `The browser takeover did not start: task space "${r.space}", tab ${r.tab} is no longer the tab you asked about (it was closed or replaced, or the space was recreated). The owner saw that the page had changed. Look at the space; if the step still needs the owner, ask again.`);
    else if (result === "unreachable") this.end(r, "failed", undefined, undefined, `The browser takeover could not start (task space "${r.space}", tab ${r.tab}): the web UI could not reach that tab in ego (ego not running, or the tab or space is gone). Check the space; if the step still needs the owner, ask in words.`);
    else this.end(r, result, url, label);
    return { ok: true };
  }

  /** Stops the timer (the daemon is stopping); an open takeover ends as expired at the next start. */
  shutdown(): void {
    this.clearTimer(this.timer);
    this.timer = undefined;
    setTakeoverHold(undefined);
  }

  /** A takeover a stop or crash left open: its session is told it ended. */
  recoverAtStartup(): void {
    for (const open of this.deps.log.unfinished()) {
      this.deps.log.write({ event: "ended", id: open.id, result: "expired", at: this.now(), note: "restart" });
      this.deps.deliver(open.session, "expired", "The browser takeover you asked for ended when Tomo restarted, before the owner finished it. The space is still yours; look at the tab before going on, and if the step still needs the owner, ask in words.");
    }
  }

  private arm(ms: number, id: string): void {
    this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      const r = this.record;
      if (!r || r.id !== id) return;
      if (r.state === "active") this.stop(r, "expired");
      else {
        if (r.state === "stopping") log.warn({ id }, "Browser takeover: the web process never said its bridge stopped; ending it anyway");
        this.end(r, r.ending ?? "expired");
      }
    }, ms);
  }

  /** Closed from this side while the bridge may run: the card goes (the web process stops the bridge), and it ends when that is confirmed or TAKEOVER_STOP_WAIT_MS passes. */
  private stop(r: TakeoverRecord, result: TakeoverResult): void {
    r.state = "stopping";
    r.ending = result;
    this.arm(TAKEOVER_STOP_WAIT_MS, r.id);
    this.publish();
  }

  private end(r: TakeoverRecord, result: TakeoverResult, url?: string, label?: string, text?: string): void {
    this.clearTimer(this.timer);
    this.timer = undefined;
    this.record = undefined;
    setTakeoverHold(undefined);
    const at = this.now();
    const wasActive = r.acceptedAt !== undefined;
    const endUrl = url ?? r.url;
    this.deps.log.write({
      event: "ended", id: r.id, result, at, site: siteOf(endUrl) || r.site,
      waitedMs: (r.acceptedAt ?? at) - r.requestedAt, ...(r.acceptedAt ? { heldMs: at - r.acceptedAt } : {}),
    });
    log.info({ id: r.id, result, accepted: wasActive }, "Browser takeover ended");
    this.publish();
    this.deps.deliver(r.sessionKey, result, text ?? outcomeText(r, result, wasActive, shownOrigin(endUrl) || "unknown", label));
  }

  private publish(): void {
    try { this.deps.publish(this.views()); } catch (err) { log.warn({ err }, "Could not publish browser takeover cards"); }
  }
}

/** What the asking session is told (model-facing, not translated). */
function outcomeText(r: TakeoverRecord, result: TakeoverResult, wasActive: boolean, url: string, label: string | undefined): string {
  const where = `task space "${r.space}", tab ${r.tab}`;
  const tabNote = label && label !== r.tab ? ` The owner ended on tab ${label} (opened during the takeover, in the same space).` : "";
  const resume = ` The space stayed yours the whole time: continue with useTaskSpace("${r.space}"), not takeOverTaskSpace(). Look at the page before acting; it may have moved on.`;
  if (result === "done") return `The owner finished the browser takeover you asked for (${where}) and handed it back. The tab is now on ${url}.${tabNote}${resume}`;
  if (result === "failed") {
    return wasActive
      ? `The owner took over the browser (${where}) but could not get past it and gave up. The tab is now on ${url}.${tabNote}${resume} Do not ask for another takeover for the same step; tell the owner what is blocked and let them decide.`
      : `The owner declined the browser takeover you asked for (${where}). Do not ask again for the same step; tell the owner what is blocked and let them decide.`;
  }
  return wasActive
    ? `The browser takeover (${where}) ran out of time before the owner handed it back. The tab is now on ${url}.${tabNote}${resume}`
    : `Nobody took over the browser within ${TAKEOVER_PENDING_MS / 60_000} minutes (${where}). Tell the owner this step needs them at the computer (or a takeover later), and stop there.`;
}
