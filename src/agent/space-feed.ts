/**
 * A space's feed as an outlet: where Tomo says something in a space that no
 * message of the owner's asked for (a notice, a scheduled job, a background
 * agent's report). A space has no chat, so the transcript record is the
 * delivery: its page shows it, after a reload too, and it waits there while
 * the page is closed. A registered phone is told once the text is recorded,
 * never a chat. A picture or file is the web view's copy of it, filed under
 * the space by whoever records the message (Channel.mirrorMedia).
 */
import type { Channel, OutgoingMessage } from "../channels/types.js";
import type { OwnerText } from "../i18n/index.js";
import type { SessionStore } from "../sessions/index.js";
import { leftFromElsewhere } from "../sessions/main-conversation-line.js";
import type { LeftByProject } from "../sessions/types.js";
import { SEND_MARKER } from "../sessions/send-marker.js";
import { webSessionId } from "../web/owner.js";
import { DOORBELL_CHANNEL_NAME, RecordedOutlet, type DeliveryTarget, type Doorbell } from "./doorbell.js";
import type { PushBell, WaitingTask } from "./push-bell.js";

export interface SpaceFeedDeps {
  /** The space's conversation. An append that throws wrote nothing. */
  sessions: Pick<SessionStore, "append" | "get">;
  /** The space's page has a new record no turn's own events announce: an open page reads it now. */
  changed?: (spaceKey: string) => void;
  /** Tells a registered phone of text now in the space's conversation. */
  doorbell: Pick<Doorbell, "pushAlone">;
  /** The task a relay turn on the space is passing on now. */
  pushBell: Pick<PushBell, "waitingTask">;
}

interface Held { texts: string[]; waiting: WaitingTask | undefined; quiet: boolean }

export class SpaceFeed {
  /** Spaces whose turn in flight is recorded without a push (`quietly`). */
  private readonly quiet = new Set<string>();
  /** Text a turn handed over and has not recorded yet, per space. */
  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: SpaceFeedDeps) {}

  /** Where a turn on `spaceKey` that answers no message delivers: its caller records each text, then calls `recorded`. */
  target(spaceKey: string): DeliveryTarget {
    return { channel: new SpaceFeedOutlet(this, spaceKey), chatId: spaceKey };
  }

  /**
   * What is said in `spaceKey` while `run` runs is recorded on its page and
   * rings no phone: the news is told elsewhere (a task's end, by the owner's
   * main conversation).
   */
  async quietly<T>(spaceKey: string, run: () => Promise<T>): Promise<T> {
    this.quiet.add(spaceKey);
    try { return await run(); } finally { this.quiet.delete(spaceKey); }
  }

  /**
   * Say `text` in the space with no turn behind it (a harness notice). Throws,
   * with nothing pushed, when it could not be recorded. It rings during a
   * quiet turn too: that something went wrong is news nobody else tells.
   */
  post(spaceKey: string, text: string): void {
    this.deps.sessions.append(spaceKey, { role: "assistant", content: `[proactive] ${text}`, channel: DOORBELL_CHANNEL_NAME, timestamp: Date.now() });
    this.deps.changed?.(spaceKey);
    this.push(spaceKey, text, this.deps.pushBell.waitingTask(spaceKey));
  }

  /**
   * Put what the owner's main conversation left the space on its page, marked
   * as that (`fromMain`), and ring no phone: the owner who opens the page sees
   * what its coordinator was asked. Throws when it could not be recorded.
   */
  fromMain(spaceKey: string, text: string): void {
    this.deps.sessions.append(spaceKey, { role: "assistant", content: text, channel: DOORBELL_CHANNEL_NAME, timestamp: Date.now(), fromMain: true });
    this.deps.changed?.(spaceKey);
  }

  /** Put what another project's coordinator left the space on its page, marked as that (`fromProject`); as {@link fromMain} otherwise. */
  fromProject(spaceKey: string, text: string, from: LeftByProject): void {
    this.deps.sessions.append(spaceKey, { role: "assistant", content: text, channel: DOORBELL_CHANNEL_NAME, timestamp: Date.now(), fromProject: from });
    this.deps.changed?.(spaceKey);
  }

  /** A line of the harness's on the space's page that rings no phone. Throws when it could not be recorded. */
  tell(spaceKey: string, text: OwnerText): void {
    this.deps.sessions.append(spaceKey, { role: "assistant", content: `[proactive] ${text}`, channel: DOORBELL_CHANNEL_NAME, timestamp: Date.now() });
    this.deps.changed?.(spaceKey);
  }

  /** Did a tool put `text` (white space aside) on the space's page at or after `since` (a record with the send marker)? A turn's closing words that repeat its own `post` are not said twice; the turn's own reply, recorded block by block, is not what is asked about. */
  saidSince(spaceKey: string, text: string, since: number): boolean {
    const plain = (words: string): string => words.replace(SEND_MARKER, "").replace(/\s+/g, " ").trim();
    const wanted = plain(text);
    if (!wanted) return false;
    try {
      return this.deps.sessions.get(spaceKey).messages.some((m) => m.role === "assistant" && !leftFromElsewhere(m) && m.timestamp >= since && SEND_MARKER.test(m.content) && plain(m.content) === wanted);
    } catch { return false; }
  }

  said(spaceKey: string, text: string): void {
    const held = this.held.get(spaceKey);
    if (held) held.texts.push(text);
    else this.held.set(spaceKey, { texts: [text], waiting: this.deps.pushBell.waitingTask(spaceKey), quiet: this.quiet.has(spaceKey) });
  }

  /** What a turn handed over is in the space's conversation now: push it. */
  recorded(spaceKey: string): void {
    const held = this.take(spaceKey);
    if (held && !held.quiet) this.push(spaceKey, held.texts.join("\n\n"), held.waiting);
  }

  /** The record could not be written: nothing is in the conversation to be told of. */
  unrecorded(spaceKey: string): void {
    this.take(spaceKey);
  }

  private push(spaceKey: string, text: string, waiting: WaitingTask | undefined): void {
    this.deps.doorbell.pushAlone(text, webSessionId(spaceKey), waiting);
  }

  private take(spaceKey: string): Held | undefined {
    const held = this.held.get(spaceKey);
    this.held.delete(spaceKey);
    return held;
  }
}

class SpaceFeedOutlet extends RecordedOutlet {
  constructor(private readonly feed: SpaceFeed, private readonly spaceKey: string) { super(); }

  async send(message: OutgoingMessage): Promise<void> {
    if (message.text.trim()) this.feed.said(this.spaceKey, message.text);
  }
}

/** Tell the web channel, when there is one, that `sessionKey`'s history has a new record (WebChannel.historyChanged). */
export function tellOpenPage(web: Channel | undefined, sessionKey: string): void {
  (web as (Channel & { historyChanged?(key: string): void }) | undefined)?.historyChanged?.(sessionKey);
}
