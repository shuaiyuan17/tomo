import { existsSync } from "node:fs";
import { join } from "node:path";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";

/** How soon a notice that could not be sent is tried again. */
export const PENDING_NOTES_NOTICE_RETRY_MS = 60_000;
export const PENDING_NOTES_NOTICE_MAX_TRIES = 30;

/** What the notice needs from the Agent (and, through it, the session store). */
export interface PendingNotesNoticeHost {
  /** The store's marker: files moved aside and not yet announced (undefined: none). */
  quarantined(): string[] | undefined;
  /** Take these off the marker. */
  clear(asides: string[]): void;
  /** Resolves true once the owner was told. */
  notifyOwner(text: OwnerText): Promise<boolean>;
  /** Whether there is an owner session to tell at all. */
  hasOwner(): boolean;
  /** The Agent is shutting down. */
  stopping(): boolean;
  /** Where moved-aside files live (named in a notice whose marker will not read). */
  sessionsDir(): string;
}

/**
 * Tells the owner which pending notes files were moved aside (their notes
 * were not delivered; the file is kept for the owner session to read and
 * resend what matters). The store's marker names them until the notice is
 * sent, so a restart in between sends it then; a send that fails is tried
 * again for a while, unless there is no owner to tell.
 *
 * Lifecycle: nothing is sent before `start()` (the channels are up); `tell()`
 * is the store's quarantine hook; `stop()` drops a pending retry.
 */
export class PendingNotesNotice {
  private ready = false;
  private sending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tries = 0;

  constructor(private readonly host: PendingNotesNoticeHost) {}

  /** The channels are up: send what is marked (this start's, or a run's that went away before telling). */
  start(): void {
    this.ready = true;
    this.tell();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  tell(): void {
    const host = this.host;
    if (!this.ready || host.stopping() || this.sending || this.timer) return;
    const marked = host.quarantined();
    if (!marked) return;
    // A name whose move never happened (a crash between marker and move) is
    // dropped, not announced: the file it names does not exist.
    const asides = marked.filter((a) => existsSync(a));
    if (asides.length < marked.length) {
      host.clear(marked.filter((a) => !asides.includes(a)));
      if (asides.length === 0) return;
    }
    // A marker that will not read names no file.
    const files = asides.length > 0 ? asides : [join(host.sessionsDir(), "_pending_notes.json.corrupt-*")];
    const text = ownerT("notices")("pendingNotesQuarantined", { files: files.join(", "), count: files.length });
    this.sending = true;
    const failed = (err?: unknown): void => {
      log.warn({ err, files }, "Could not tell the owner the pending notes file was moved aside");
      // No owner, or none reachable after a while: the marker keeps it for the next start.
      if (host.stopping() || !host.hasOwner() || ++this.tries >= PENDING_NOTES_NOTICE_MAX_TRIES) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.tell();
      }, PENDING_NOTES_NOTICE_RETRY_MS);
      this.timer.unref();
    };
    void host.notifyOwner(text)
      .then((sent) => {
        if (!sent) return failed();
        this.tries = 0;
        host.clear(asides);
      })
      .catch((err) => failed(err))
      .finally(() => {
        this.sending = false;
        // Another file moved aside while this one was being sent.
        if (!this.timer && (host.quarantined() ?? []).some((a) => !asides.includes(a))) {
          this.tell();
        }
      });
  }
}
