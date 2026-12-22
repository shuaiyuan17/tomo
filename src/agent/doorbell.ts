/**
 * The doorbell (`proactiveDelivery`): where a message Tomo sends the owner
 * unasked goes. `"chat"` (default): the last active private chat, untouched by
 * this file. `"app"`: the text goes to the owner's conversation in the web UI
 * and iOS app, and the chat gets one fixed line that never carries the text.
 * `"app-only"`: the same without the line. Pictures and files still go to the
 * chat, and so do prompts that need an answer there (permission, credential,
 * MCP login). Who counts as proactive: `src/agent/AGENTS.md`.
 *
 * Routed only while the web UI serves the conversation (`appReady`), else in
 * full to the chat. The transcript record is the delivery: when it cannot be
 * written the text goes to the chat in full and the ring is taken back. A
 * burst rings once after a short gather, then at most once a minute.
 */
import type { Channel, OutgoingMessage, StopTyping } from "../channels/types.js";
import type { ProactiveDeliveryMode } from "../config/turns.js";
import { log } from "../logger.js";
import { rawSessionKey } from "../sessions/keys.js";

/** Wait this long after the first message before ringing, so a burst rings once. */
export const DOORBELL_GATHER_MS = 2_000;
/** At most one ring per chat in this window; a message inside it rings when it ends. */
export const DOORBELL_COOLDOWN_MS = 60_000;

/** How long a shutdown waits for the pings still waiting to ring. */
export const DOORBELL_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * A routed delivery's channel name and record label (the web UI shows "App").
 * Not "web": code keyed on "web" means the web channel's request-bound turns.
 * Never a channel Tomo can look up.
 */
export const DOORBELL_CHANNEL_NAME = "app";

export interface DoorbellDeps {
  mode(): ProactiveDeliveryMode;
  /** Is the owner's conversation in the web UI / app being served right now? */
  appReady(): boolean;
  /** The fixed line a ring sends, in the owner's language. */
  pingText(): string;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface DeliveryTarget { channel: Channel; chatId: string }

interface RingState {
  lastAt: number;
  pending?: { fire(): Promise<void>; timer: unknown };
  /** A ping is being sent right now: its quiet minute is not known to have started yet. */
  sending?: boolean;
  /** A ring came in while one was being sent: it is scheduled once that send settles. */
  rangWhileSending?: boolean;
}

export class Doorbell {
  private readonly rings = new Map<string, RingState>();

  constructor(private readonly deps: DoorbellDeps) {}

  /**
   * Where a proactive message to the owner goes: `target` itself unless the
   * mode routes and the app is served; else an outlet whose text the caller
   * records and whose attachments go to `target`. Only the owner's private chat.
   */
  route(target: DeliveryTarget): DeliveryTarget {
    if (this.deps.mode() === "chat" || target.channel.name === "web" || target.channel instanceof DoorbellOutlet) return target;
    if (!this.deps.appReady()) {
      log.info({ channel: target.channel.name }, "Doorbell: the web UI is not serving; proactive message goes to the chat in full");
      return target;
    }
    return { channel: new DoorbellOutlet(target.channel, this), chatId: target.chatId };
  }

  /** The chat behind a routed target (or the target itself). */
  static underlying(target: DeliveryTarget): DeliveryTarget {
    return target.channel instanceof DoorbellOutlet ? { channel: target.channel.chat, chatId: target.chatId } : target;
  }

  static isRouted(channel: Channel): boolean {
    return channel instanceof DoorbellOutlet;
  }

  /** Something new is in the conversation: ring the chat (`"app"`), coalesced. */
  ring(channel: Channel, chatId: string): void {
    if (this.deps.mode() !== "app") return;
    const key = rawSessionKey(channel.name, chatId);
    const state = this.rings.get(key) ?? { lastAt: Number.NEGATIVE_INFINITY };
    this.rings.set(key, state);
    if (state.pending) return;
    if (state.sending) { state.rangWhileSending = true; return; }
    const delay = Math.max(DOORBELL_GATHER_MS, state.lastAt + DOORBELL_COOLDOWN_MS - this.now());
    const pending = { fire: () => this.fire(state, channel, chatId), timer: undefined as unknown };
    pending.timer = (this.deps.setTimer ?? defaultSetTimer)(() => { void pending.fire(); }, delay);
    state.pending = pending;
  }

  /** Ring now what is waiting to ring (shutdown): a message already in the conversation keeps its ping. */
  async flush(): Promise<void> {
    const waiting = [...this.rings.values()].flatMap((state) => (state.pending ? [state.pending] : []));
    for (const pending of waiting) (this.deps.clearTimer ?? defaultClearTimer)(pending.timer);
    await Promise.all(waiting.map((pending) => pending.fire()));
  }

  /** Take back the waiting ring: the message went to the chat in full after all. */
  cancel(channel: Channel, chatId: string): void {
    const state = this.rings.get(rawSessionKey(channel.name, chatId));
    if (!state?.pending) return;
    (this.deps.clearTimer ?? defaultClearTimer)(state.pending.timer);
    state.pending = undefined;
  }

  /** Is this the fixed line a ring sends? (Kept out of edit/unsend without a match.) */
  isPing(text: string): boolean {
    if (this.deps.mode() === "chat") return false;
    return text.trim() === this.deps.pingText().trim();
  }

  private async fire(state: RingState, channel: Channel, chatId: string): Promise<void> {
    if (!state.pending) return;
    state.pending = undefined;
    state.sending = true;
    try {
      await channel.send({ chatId, text: this.deps.pingText(), plainText: true });
      // Only a ping that went out starts the quiet minute.
      state.lastAt = this.now();
    } catch (err) {
      log.warn({ err, channel: channel.name }, "Doorbell: the ping could not be sent (the message itself is in the conversation)");
    } finally {
      state.sending = false;
    }
    if (state.rangWhileSending) {
      state.rangWhileSending = false;
      this.ring(channel, chatId);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * A target routed to the app: text is delivered by the caller's transcript
 * write and rings the chat; a picture, sticker or file goes to the chat.
 */
class DoorbellOutlet implements Channel {
  readonly name = DOORBELL_CHANNEL_NAME;

  constructor(readonly chat: Channel, private readonly bell: Doorbell) {}

  async send(message: OutgoingMessage): Promise<void> {
      // Ring first: a caption is the app's whatever becomes of its picture.
      // The record still marks a failed picture as not known to have arrived:
      // claiming it provably unsent could resend it.
    if (message.text.trim()) this.bell.ring(this.chat, message.chatId);
    if (message.photo !== undefined || message.sticker !== undefined) {
      await this.chat.send({ chatId: message.chatId, text: "", ...(message.photo !== undefined ? { photo: message.photo } : {}), ...(message.sticker !== undefined ? { sticker: message.sticker } : {}) });
    }
  }

  startTyping(): StopTyping {
    return async () => {};
  }

  onMessage(): void {}
  onCommand(): void {}
  async start(): Promise<void> {}
  closeIngestion(): void {}
  async quiesce(): Promise<void> {}
  async teardown(): Promise<void> {}
  async stop(): Promise<void> {}
}
