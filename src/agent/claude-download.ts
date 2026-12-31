/**
 * The daemon's side of a Claude Code it has to download (claude-install.ts):
 * until the program is there, a turn that needs it waits at the head of its
 * session's queue, where whatever waits is already kept: a message stays
 * `received` in the inbox, so a restart replays it. The owner is told; a group
 * is told nothing. With the SDK's own package installed, nothing here runs.
 */
import { rmSync } from "node:fs";
import type { OwnerText } from "../i18n/index.js";
import { ownerT } from "../i18n/index.js";
import { errorDetail } from "../i18n/error-detail.js";
import { log } from "../logger.js";
import { watchBus } from "../watch/bus.js";
import { ClaudeInstallError, claudeInstalledAt, installClaude, otherClaudeVersions } from "./claude-install.js";
import { downloadedClaude } from "./claude-login.js";
import type { SessionQueue } from "./session-queue.js";

const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 60 * 60_000;
/** How soon a waiting turn sees that its session was put on the other runtime. */
const RECHECK_MS = 1000;

export interface ClaudeDownloadDeps {
  sessionQueue: Pick<SessionQueue, "gate">;
  /** False for a session on the other runtime, whose turns do not wait. */
  needsClaude: (sessionKey: string) => boolean;
  /** The session the notices go to; they are left out while it does not need Claude. */
  ownerKey: () => string | undefined;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  /** The program's path when it is one Tomo downloads. */
  path?: () => string | undefined;
  install?: (signal: AbortSignal) => Promise<void>;
}

export class ClaudeDownload {
  private readonly stopped = new AbortController();
  private open?: Promise<void>;
  private opened?: () => void;
  private unsubscribe?: () => void;

  constructor(private readonly deps: ClaudeDownloadDeps) {}

  /** Before any channel ingests: from here on, turns wait if the program is missing. */
  hold(): void {
    const path = (this.deps.path ?? downloadedClaude)();
    if (path === undefined) return;
    this.dropOldVersionsOnceItWorks(path);
    if (claudeInstalledAt(path)) return;
    this.open = new Promise<void>((resolve) => { this.opened = resolve; });
    this.deps.sessionQueue.gate = (key) => (this.holds(key) ? this.wait(key) : undefined);
  }

  /** A turn on the key would wait now. */
  holds(key: string): boolean {
    return this.open !== undefined && this.deps.needsClaude(key);
  }

  /** Once a notice can reach the owner: download it, trying again until it is there. Resolves when it is, or on `stop()`. */
  async run(): Promise<void> {
    if (!this.opened) return;
    const { signal } = this.stopped;
    const install = this.deps.install ?? ((stop: AbortSignal) => installClaude({ signal: stop }));
    const t = ownerT("notices");
    const announced = this.tell(t("claudeDownload.started"));
    let toldKind: string | undefined;
    for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, LAST_RETRY_MS)) {
      try {
        await install(signal);
        break;
      } catch (err) {
        if (signal.aborted) return;
        log.error({ err, retryInMs: wait }, "Claude Code could not be downloaded; turns wait");
        const reason = errorDetail(err);
        // By kind: the same trouble may name another address each time.
        const kind = err instanceof ClaudeInstallError ? err.failure.kind : reason;
        await announced;
        // Offline, the notice may not go out either: said again until it does.
        if (kind !== toldKind && await this.tell(t("claudeDownload.failed", { reason }))) toldKind = kind;
      }
      await this.pause(wait);
      if (signal.aborted) return;
    }
    // Stopped as it finished: a turn let go now would start, and be cut short.
    if (signal.aborted) return;
    log.info("Claude Code downloaded and checked; turns go on");
    this.release();
  }

  /** Ends the download; what waits keeps waiting until `release`. */
  stop(): void {
    this.stopped.abort();
    this.unsubscribe?.();
  }

  /**
   * Let every waiting turn go. At shutdown only once the live sessions refuse
   * new turns: a scheduled job is then given back as refused and runs after
   * the restart; let go earlier it starts, never let go it reads as interrupted.
   */
  release(): void {
    this.deps.sessionQueue.gate = undefined;
    this.open = undefined;
    this.opened?.();
  }

  private async wait(key: string): Promise<void> {
    const { open } = this;
    while (this.holds(key)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([open, new Promise<void>((resolve) => { timer = setTimeout(resolve, RECHECK_MS); timer.unref(); })]);
      clearTimeout(timer);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.stopped.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  private async tell(text: OwnerText): Promise<boolean> {
    const owner = this.deps.ownerKey();
    if (owner !== undefined && !this.deps.needsClaude(owner)) return false;
    try {
      return await this.deps.notifyOwner(text);
    } catch (err) {
      log.warn({ err }, "Could not tell the owner about the Claude Code download");
      return false;
    }
  }

  /** Those there now, not one an update fetches meanwhile. Until a turn has worked, going back needs no download. */
  private dropOldVersionsOnceItWorks(path: string): void {
    let old: string[];
    try { old = otherClaudeVersions(path); } catch (err) { log.warn({ err }, "Could not look for old Claude Code versions"); return; }
    if (old.length === 0) return;
    this.unsubscribe = watchBus.subscribe((event) => {
      if (event.type !== "turn.end" || !event.ok || !this.deps.needsClaude(event.sessionKey)) return;
      this.unsubscribe?.();
      for (const dir of old) {
        try { rmSync(dir, { recursive: true, force: true }); } catch (err) { log.warn({ err, dir }, "Could not delete an old Claude Code"); }
      }
    });
  }
}
