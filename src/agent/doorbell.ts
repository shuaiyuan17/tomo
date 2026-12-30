/**
 * The doorbell (`proactiveDelivery`): where a message Tomo sends the owner
 * unasked goes. `"chat"` (default): the last active private chat, untouched by
 * this file. `"app"`: the text goes to the owner's conversation in the web UI
 * and iOS app, and the chat gets one fixed line that never carries the text.
 * `"app-only"`: the same without the line. Pictures and files still go to the
 * chat, and so do prompts that need an answer there (permission, credential,
 * MCP login). Who counts as proactive: `src/agent/AGENTS.md`.
 *
 * With a phone registered for notifications (`push-bell.ts`) the ring is a
 * push instead, one per message, and `"chat"` routes too while the owner last
 * wrote from the app or web UI. A push waits until the text is recorded
 * (`recorded`). One that misses a phone falls back (`push-bell.ts` says when)
 * to what the mode did without it: the text to the chat, the line, or nothing.
 *
 * Routed only while the web UI serves the conversation (`appReady`), else in
 * full to the chat. The transcript record is the delivery: when it cannot be
 * written the text goes to the chat in full and the ring is taken back. A
 * burst rings once after a short gather, then at most once a minute.
 */
import type { Channel, OutgoingMessage, StopTyping } from "../channels/types.js";
import type { ProactiveDeliveryMode } from "../config/turns.js";
import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import { rawSessionKey } from "../sessions/keys.js";
import type { ChatFallback, PushBell, WaitingTask } from "./push-bell.js";

/** Wait this long after the first message before ringing, so a burst rings once. */
export const DOORBELL_GATHER_MS = 2_000;
/** At most one ring per chat in this window; a message inside it rings when it ends. */
export const DOORBELL_COOLDOWN_MS = 60_000;

/** How long a shutdown waits for the pings still waiting to ring. */
export const DOORBELL_SHUTDOWN_TIMEOUT_MS = 3_000;
/** Of that, how long for pushes; what is left is for the chat they fall back to. */
const PUSH_SHUTDOWN_MS = 1_500;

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
  push?: PushBell;
  /** The owner's session key: the conversation every routed message is said in (PushBell.waitingTask). */
  ownerKey?(): string | undefined;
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

/** A message on its way to the phone: held until it is in the conversation. */
interface HeldPush {
  outlet: DoorbellOutlet;
  chatId: string;
  texts: Array<Pick<OutgoingMessage, "text" | "onFallback">>;
  waiting: WaitingTask | undefined;
}

export class Doorbell {
  private readonly rings = new Map<string, RingState>();
  private held: HeldPush[] = [];
  /** One at a time, so notifications (and texts falling back to the chat) keep their order. */
  private pushes: Promise<void> = Promise.resolve();
  private readonly shutdown = new AbortController();

  constructor(private readonly deps: DoorbellDeps) {}

  /**
   * Where a proactive message to the owner goes: `target` itself unless the
   * mode routes and the app is served; else an outlet whose text the caller
   * records and whose attachments go to `target`. Only the owner's private chat.
   * `alone`: a send_message or a notice, which can overlap a turn or each
   * other, so it names its outlet in `recorded` and `cancel`.
   */
  route(target: DeliveryTarget, alone = false): DeliveryTarget {
    if (!this.routes() || target.channel.name === "web" || target.channel instanceof DoorbellOutlet) return target;
    if (!this.deps.appReady()) {
      log.info({ channel: target.channel.name }, "Doorbell: the web UI is not serving; proactive message goes to the chat in full");
      return target;
    }
    return { channel: new DoorbellOutlet(target.channel, this, this.deps.push?.ready() === true, alone), chatId: target.chatId };
  }

  /** Would a proactive message go to the app now, were it served? */
  routes(): boolean {
    return this.deps.mode() !== "chat" || this.deps.push?.followsOwner() === true;
  }

  /** The chat behind a routed target (or the target itself). */
  static underlying(target: DeliveryTarget): DeliveryTarget {
    return target.channel instanceof DoorbellOutlet ? { channel: target.channel.chat, chatId: target.chatId } : target;
  }

  /** Is the caller's transcript record this target's delivery (the app conversation, or a space's feed)? */
  static isRouted(channel: Channel): boolean {
    return channel instanceof RecordedOutlet;
  }

  static pushes(channel: Channel): boolean {
    return channel instanceof DoorbellOutlet && channel.pushes;
  }

  /** `text` was handed to the app: ring, or push once it is recorded. */
  arrived(outlet: DoorbellOutlet, { chatId, text, onFallback }: OutgoingMessage): void {
    if (!outlet.pushes) {
      this.ring(outlet.chat, chatId);
      return;
    }
    const same = this.held.find((held) => held.outlet === outlet);
    if (same) same.texts.push({ text, onFallback });
    else this.held.push({ outlet, chatId, texts: [{ text, onFallback }], waiting: this.waitingTask() });
  }

  /** What `outlet` (without it, the owner's turn) handed to the app is in the conversation now: push it. */
  recorded(outlet?: Channel): void {
    this.release(this.takeHeld(outlet));
  }

  private waitingTask(): WaitingTask | undefined {
    const key = this.deps.ownerKey?.();
    return key === undefined ? undefined : this.deps.push?.waitingTask(key);
  }

  private takeHeld(outlet: Channel | undefined): HeldPush[] {
    const mine = (held: HeldPush) => (outlet ? held.outlet === outlet : !held.outlet.alone);
    const taken = this.held.filter(mine);
    this.held = this.held.filter((held) => !mine(held));
    return taken;
  }

  private release(pushes: HeldPush[]): void {
    for (const held of pushes) {
      this.push({ text: held.texts.map((t) => t.text).join("\n\n"), ...(held.waiting ? { waiting: held.waiting } : {}) }, this.fallback(held));
    }
  }

  /** The answer to a message from the app is written: push it. `chat`: where the line goes when a phone missed it. `space`: the space it was asked in. */
  pushReply(text: string, chat: DeliveryTarget | undefined, space?: string): void {
    if (!this.deps.push?.ready()) return;
    this.push({ text, reply: true, ...(space ? { space } : {}) }, chat && this.deps.mode() !== "app-only"
      ? { with: "line", send: () => this.schedule(chat.channel, chat.chatId) }
      : { with: "nothing", send: () => {} });
  }

  /** Something recorded in a conversation with no chat (a space): pushed to a registered phone, never sent to a chat. */
  pushAlone(text: string, space: string, waiting?: WaitingTask): void {
    if (!this.deps.push?.ready()) return;
    this.push({ text, space, ...(waiting ? { waiting } : {}) }, { with: "nothing", send: () => {} });
  }

  private push(message: Parameters<PushBell["ring"]>[0], fallback: ChatFallback): void {
    this.pushes = this.pushes
      .then(() => this.deps.push?.ring(message, fallback, this.shutdown.signal))
      .catch((err: unknown) => { log.error({ error: errorMessage(err) }, "Push failed"); });
  }

  /** What the mode does with a message that missed a phone. */
  private fallback({ outlet: { chat }, chatId, texts }: HeldPush): ChatFallback {
    const mode = this.deps.mode();
    if (mode === "app") return { with: "line", send: () => this.schedule(chat, chatId) };
    if (mode === "app-only") return { with: "nothing", send: () => {} };
    return { with: "text", send: async () => { for (const { text, onFallback } of texts) if (onFallback?.(chat.name, chatId) !== false) await chat.send({ chatId, text }); } };
  }

  /** Something new is in the conversation: ring the chat (`"app"`), coalesced. */
  ring(channel: Channel, chatId: string): void {
    if (this.deps.mode() === "app") this.schedule(channel, chatId);
  }

  private schedule(channel: Channel, chatId: string): void {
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
    this.release(this.held.splice(0));
    const timer = setTimeout(() => this.shutdown.abort(), PUSH_SHUTDOWN_MS);
    await this.pushes;
    clearTimeout(timer);
    const waiting = [...this.rings.values()].flatMap((state) => (state.pending ? [state.pending] : []));
    for (const pending of waiting) (this.deps.clearTimer ?? defaultClearTimer)(pending.timer);
    await Promise.all(waiting.map((pending) => pending.fire()));
  }

  /** Take back the waiting ring or push: the message went to the chat in full after all. */
  cancel(channel: Channel, chatId: string, outlet?: Channel): void {
    this.takeHeld(outlet);
    const state = this.rings.get(rawSessionKey(channel.name, chatId));
    if (!state?.pending) return;
    (this.deps.clearTimer ?? defaultClearTimer)(state.pending.timer);
    state.pending = undefined;
  }

  /** Is this the fixed line a ring sends? (Kept out of edit/unsend without a match.) */
  isPing(text: string): boolean {
    if (this.deps.mode() === "chat" && !this.deps.push?.available()) return false;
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
      this.schedule(channel, chatId);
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
 * A target whose text no channel carries: the caller's transcript record is
 * the delivery, and the record's label is `DOORBELL_CHANNEL_NAME`.
 */
export abstract class RecordedOutlet implements Channel {
  readonly name = DOORBELL_CHANNEL_NAME;

  abstract send(message: OutgoingMessage): Promise<void>;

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

/**
 * A target routed to the app: text is delivered by the caller's transcript
 * write and rings the chat, or the phone (`pushes`); a picture, sticker or file goes to the chat.
 */
class DoorbellOutlet extends RecordedOutlet {
  constructor(readonly chat: Channel, private readonly bell: Doorbell, readonly pushes: boolean, readonly alone: boolean) { super(); }

  async send(message: OutgoingMessage): Promise<void> {
      // Ring first: a caption is the app's whatever becomes of its picture.
      // The record still marks a failed picture as not known to have arrived:
      // claiming it provably unsent could resend it.
    if (message.text.trim()) this.bell.arrived(this, message);
    if (message.photo !== undefined || message.sticker !== undefined) {
      await this.chat.send({ chatId: message.chatId, text: "", ...(message.photo !== undefined ? { photo: message.photo } : {}), ...(message.sticker !== undefined ? { sticker: message.sticker } : {}) });
    }
  }
}
