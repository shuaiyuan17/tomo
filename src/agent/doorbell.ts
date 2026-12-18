/**
 * The doorbell (config `proactiveDelivery`, #1024): where a message Tomo sends
 * the owner on its own goes.
 *
 * - `"chat"` (the default): the owner's last active private chat, full text,
 *   exactly as before. Nothing in this file touches that path.
 * - `"app"`: the text goes to the owner's conversation in the web UI and the
 *   iOS app (the owner's transcript, which open pages read live), and the chat
 *   gets one fixed line saying there is something new. The line never carries
 *   the message text.
 * - `"app-only"`: the same without the line.
 *
 * PROACTIVE means a message no owner message asked for: a scheduled job's or
 * any other harness turn's reply on the owner's session, a background turn
 * the SDK started after a turn ended, a `send_message` to the owner from
 * anything but the owner's own turn or a group's (a heartbeat, a sub-session
 * report, a scheduled job), and an owner notice. A reply to the owner's own
 * message, on whatever channel, is never routed here, and while a routed turn
 * runs the owner's messages do not steer into it (they get a turn of their
 * own). Groups, and turns a group started, never are either. Interactive
 * prompts that need an answer in the chat (permission, credential and MCP
 * login prompts) have paths of their own and stay in the chat, and so does
 * the turn that answers a credential request (pinned to the chat it was
 * asked in).
 *
 * Pictures and files are not text: they still go to the chat as before, so
 * nothing the owner needs is held back, and are mirrored into the app as
 * every non-web delivery's are.
 *
 * FALLBACK. The route is taken only while the web UI is serving the owner's
 * conversation (`appReady`). With the web UI off or down, a proactive message
 * goes to the chat in full, as in `"chat"`, so it is never only somewhere the
 * owner cannot open. The transcript record IS the delivery of a routed text:
 * when it cannot be written, the text goes to the chat in full and the
 * waiting ping is taken back (`Agent.appendAssistantRecord`, the notice and
 * `send_message` paths). A routed turn's error text is recorded too.
 *
 * Several messages close together ring once: the first rings after a short
 * gather (so the conversation has the message before the phone does), and
 * then at most once a minute, with a trailing ring for anything that came in
 * the quiet minute.
 */
import type { Channel, OutgoingMessage, StopTyping } from "../channels/types.js";
import type { ProactiveDeliveryMode } from "../config.js";
import { log } from "../logger.js";

/** Wait this long after the first message before ringing, so a burst rings once. */
export const DOORBELL_GATHER_MS = 2_000;
/** At most one ring per chat in this window; a message inside it rings when it ends. */
export const DOORBELL_COOLDOWN_MS = 60_000;

/** How long a shutdown waits for the pings still waiting to ring. */
export const DOORBELL_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * The name a routed delivery carries, and the channel its transcript record
 * shows (the web UI labels it "App"). NOT "web": code keyed on "web" means
 * the web channel's own request-bound turns (attachment mirroring, steering,
 * reply context), which a routed delivery is not. Like "terminal" (watch
 * chat), it is a record label, never a channel Tomo can look up.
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
   * Where a proactive message to the owner goes. Returns `target` itself when
   * the mode is `"chat"`, the app is not being served, or the target is
   * already the web. Otherwise an outlet whose text goes to the conversation
   * (the caller writes the transcript, as for any delivery) and whose
   * attachments go to `target`.
   *
   * Callers pass only the owner's own private chat.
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
    const key = `${channel.name}:${chatId}`;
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

  /**
   * Take back the ring waiting for this chat: the message went to the chat in
   * full after all (its record in the conversation failed), so the phone
   * rings for that, and a ping after it would point at nothing new.
   */
  cancel(channel: Channel, chatId: string): void {
    const state = this.rings.get(`${channel.name}:${chatId}`);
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
      // Only a ping that went out starts the quiet minute: after a failed one
      // the next message rings again as soon as it can.
      state.lastAt = this.now();
    } catch (err) {
      log.warn({ err, channel: channel.name }, "Doorbell: the ping could not be sent (the message itself is in the conversation)");
    } finally {
      state.sending = false;
    }
    // A message that came in during the send rings by the rule above, now
    // that the send's outcome (and so the quiet minute) is known.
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
 * A delivery target routed to the app. Text is "delivered" by being recorded
 * (the caller's transcript write is what the app reads) and rings the chat;
 * a picture, sticker or file goes to the chat as before. Nothing else of the
 * chat's (typing, threading, effects, grouped sends) is offered.
 */
class DoorbellOutlet implements Channel {
  readonly name = DOORBELL_CHANNEL_NAME;

  constructor(readonly chat: Channel, private readonly bell: Doorbell) {}

  async send(message: OutgoingMessage): Promise<void> {
    // KNOWN LIMIT: when the picture's send fails ambiguously (a timeout), the
    // delivery pipeline cannot tell that its caption went elsewhere, and the
    // record marks the caption as not known to have arrived although the app
    // shows it. Freeing the caption would mean claiming the picture provably
    // unsent, which could resend it.
    // The ring first: a caption is the app's whatever becomes of its picture,
    // so a picture that fails (or times out) in the chat does not take the
    // ping with it. The caller still hears of the failure, and its record
    // marks the piece as not known to have arrived.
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
