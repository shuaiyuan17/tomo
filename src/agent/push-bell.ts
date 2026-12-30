import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import type { PushService } from "../push/service.js";
import type { LastSource } from "../sessions/types.js";

/** A task whose report asks something of the owner. */
export interface WaitingTask { id: string; title: string }

export interface PushBellDeps {
  service: Pick<PushService, "available" | "ready" | "push" | "presence">;
  /** Where the owner's last message on their own conversation came from; undefined: a chat. */
  lastSource(): LastSource | undefined;
}

interface PushedMessage {
  text: string;
  /** The answer to what the owner asked in the app, not something sent unasked. */
  reply?: boolean;
  waiting?: WaitingTask;
  /** The space it was said in (its web session id), so the app opens that space. */
  space?: string;
}

/** What the chat gets when a phone could not be reached: the text, the doorbell's line, or nothing. */
export interface ChatFallback { with: "text" | "line" | "nothing"; send(): Promise<void> | void }

/**
 * The doorbell's ring as a notification in Tomo for iOS (src/push/). Decides
 * push, nothing, or the chat after all, so the owner hears of a message once.
 * The exception: a phone that starts to miss pushes sends that message to the
 * chat too, though another phone rang, or nothing would tell the owner. While
 * it goes on missing them, one phone that rings is enough. Knows no mode and
 * no chat: `doorbell.ts` does.
 */
export class PushBell {
  /** Per session: relay turns of several sessions run side by side. */
  private readonly about = new Map<string, WaitingTask>();
  /** The phones that missed the last push, and the chat was told of it. */
  private missing: ReadonlySet<string> = new Set();

  constructor(private readonly deps: PushBellDeps) {}

  /** A push may have happened, or may yet (a relay is set). */
  available(): boolean {
    return this.deps.service.available();
  }

  /** There is a phone to push to. */
  ready(): boolean {
    return this.deps.service.ready();
  }

  /** The owner last wrote from the app or the web UI, and has a phone to push to. */
  followsOwner(): boolean {
    return this.deps.lastSource() !== undefined && this.ready();
  }

  /** What is said in `sessionKey`'s conversation while `run` runs is about this task. */
  async during<T>(sessionKey: string, task: WaitingTask | undefined, run: () => Promise<T>): Promise<T> {
    if (task) this.about.set(sessionKey, task);
    else this.about.delete(sessionKey);
    try {
      return await run();
    } finally {
      this.about.delete(sessionKey);
    }
  }

  waitingTask(sessionKey: string): WaitingTask | undefined {
    return this.about.get(sessionKey);
  }

  /** `giveUp`: aborted at a shutdown, which cannot wait for a slow relay. Never throws. */
  async ring(message: PushedMessage, fallback: ChatFallback, giveUp: AbortSignal): Promise<void> {
    if (!message.reply && this.deps.lastSource() === "web" && this.deps.service.presence.active()) {
      log.info("Push: not sent, the owner is at the web UI");
      return;
    }
    const kind = message.waiting ? "waiting" : "message";
    const phones = await this.deps.service.push({
      kind, body: message.text,
      ...(message.waiting ? { title: message.waiting.title, task: message.waiting.id } : {}),
      ...(message.space ? { space: message.space } : {}),
    }, giveUp);
    const sent = phones.some((phone) => phone.outcome === "sent");
    const missed = phones.filter((phone) => phone.outcome === "failed" || phone.outcome === "refused").map((phone) => phone.device);
    const told = missed.filter((device) => this.missing.has(device));
    const enough = sent && told.length === missed.length;
    this.missing = new Set(told);
    // One line per push, so they can be counted afterwards.
    log.info({ kind, reply: message.reply === true, sent, phones, chat: enough ? "nothing" : fallback.with }, "Push");
    if (enough) return;
    try {
      await fallback.send();
      // Only a chat that was told: a push with no chat behind it (a space's) says nothing there,
      // so the phone's next miss is still news to the chat.
      if (fallback.with !== "nothing") this.missing = new Set(missed);
    } catch (err) {
      log.warn({ error: errorMessage(err) }, "Push: the chat could not be reached either (the message itself is in the conversation)");
    }
  }
}
