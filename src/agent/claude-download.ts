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
import { claudeInstalledAt, installClaude, otherClaudeVersions } from "./claude-install.js";
import { downloadedClaude } from "./claude-login.js";
import type { SessionQueue } from "./session-queue.js";

const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 60 * 60_000;

export interface ClaudeDownloadDeps {
  sessionQueue: Pick<SessionQueue, "gate">;
  /** False for a session on the other runtime, whose turns do not wait. */
  needsClaude: (sessionKey: string) => boolean;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  /** The program's path when it is one Tomo downloads. */
  path?: () => string | undefined;
  install?: (signal: AbortSignal) => Promise<void>;
}

export class ClaudeDownload {
  private readonly stopped = new AbortController();
  private opened?: () => void;
  private unsubscribe?: () => void;

  constructor(private readonly deps: ClaudeDownloadDeps) {}

  /** Before any channel ingests: from here on, turns wait if the program is missing. */
  hold(): void {
    const path = (this.deps.path ?? downloadedClaude)();
    if (path === undefined) return;
    this.dropOldVersionsOnceItWorks(path);
    if (claudeInstalledAt(path)) return;
    const open = new Promise<void>((resolve) => { this.opened = resolve; });
    this.deps.sessionQueue.gate = (key) => (this.deps.needsClaude(key) ? open : undefined);
  }

  /** Once a notice can reach the owner: download it, trying again until it is there. Resolves when it is, or on `stop()`. */
  async run(): Promise<void> {
    if (!this.opened) return;
    const { signal } = this.stopped;
    const install = this.deps.install ?? ((stop: AbortSignal) => installClaude({ signal: stop }));
    const t = ownerT("notices");
    const announced = this.tell(t("claudeDownload.started"));
    let toldReason: string | undefined;
    for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, LAST_RETRY_MS)) {
      try {
        await install(signal);
        break;
      } catch (err) {
        if (signal.aborted) return;
        log.error({ err, retryInMs: wait }, "Claude Code could not be downloaded; turns wait");
        const reason = errorDetail(err);
        await announced;
        // Offline, the notice may not go out either: said again until it does.
        if (reason !== toldReason && await this.tell(t("claudeDownload.failed", { reason }))) toldReason = reason;
      }
      await this.pause(wait);
      if (signal.aborted) return;
    }
    log.info("Claude Code downloaded and checked; turns go on");
    this.deps.sessionQueue.gate = undefined;
    this.opened();
  }

  stop(): void {
    this.stopped.abort();
    this.unsubscribe?.();
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.stopped.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  private async tell(text: OwnerText): Promise<boolean> {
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
