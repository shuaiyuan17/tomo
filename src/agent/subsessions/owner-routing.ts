import { ownerT, type OwnerText } from "../../i18n/index.js";
import type { Channel, IncomingMessage } from "../../channels/types.js";
import { log } from "../../logger.js";
import type { OwnerRouter, SessionResolution } from "../../router.js";
import { isTaskSessionKey, taskIdFromSessionKey, taskSessionKey } from "../../sessions/keys.js";
import { formatTomoEvent, markOwnerAudience } from "../../tomo-event.js";
import type { DurableInbox } from "../durable-inbox.js";
import { parseTaskAddress, type TaskAddress } from "./address.js";
import { taskCommandReply } from "./commands.js";
import type { OwnerMessageResult, SubsessionService } from "./service.js";

/**
 * How long a reply that matches no task waits for task sends still in flight
 * (see enqueueMessage). The wait runs after the inbox has the message, so a
 * crash during it loses nothing: the replay matches the reply again.
 */
const TASK_SEND_SETTLE_MS = 30_000;

/** How much of a stale unmatched reply its warning note quotes. */
const STALE_REPLY_EXCERPT = 2000;

/** The dedup id an owner message to a sub-session is recorded under (`ownerMessageIds`). */
export function taskMessageId(channelName: string, message: Pick<IncomingMessage, "id" | "inboxKey">): string {
  return `${channelName}:${message.id}${message.inboxKey ? `:${message.inboxKey}` : ""}`;
}

/** What the owner's messages to sub-sessions need from the agent. All read at call time. */
export interface TaskOwnerRoutingDeps {
  subsessions(): SubsessionService | undefined;
  router(): Pick<OwnerRouter, "ownerSessionKey" | "resolve">;
  inbox(): DurableInbox | undefined;
  /** Queue a note for a session's next turn; false when it could not be kept. */
  queuePendingNote(sessionKey: string, note: string): boolean;
  /** Hand a message on to the session it resolves to (Agent.dispatchInbound). */
  dispatchInbound(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined): boolean;
}

/**
 * The owner's messages to sub-sessions, on their way in: which task an owner
 * DM is for (`/s <id>`, a reply or tapback on a task's message), the `/s`
 * commands, handing the message to the task together with its inbox record,
 * and matching a reply again after a restart. Holds no state of its own.
 */
export class TaskOwnerRouting {
  constructor(private readonly deps: TaskOwnerRoutingDeps) {}

  // The agent's own members, by the names the methods below were written with.
  private get subsessions(): SubsessionService | undefined { return this.deps.subsessions(); }
  private get router(): Pick<OwnerRouter, "ownerSessionKey" | "resolve"> { return this.deps.router(); }
  private get inbox(): DurableInbox | undefined { return this.deps.inbox(); }
  private queuePendingNote(sessionKey: string, note: string): boolean { return this.deps.queuePendingNote(sessionKey, note); }
  private dispatchInbound(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined): boolean {
    return this.deps.dispatchInbound(channel, message, resolution, inboxId);
  }

  /**
   * Is this owner DM addressed to a sub-session? `"consumed"`: a `/s`
   * command, answered here. A message: the task's key and the message with
   * the `/s <id>` prefix taken off. A reply or tapback on one of a task's
   * messages routes to that task as it is.
   */
  async routeOwnerToTask(channel: Channel, message: IncomingMessage): Promise<"consumed" | { sending: string[] } | { taskKey: string; message: IncomingMessage } | undefined> {
    const service = this.subsessions;
    const scope = this.router.ownerSessionKey();
    if (!service || !scope) return undefined;
    const typed = message.rawText ?? message.text;
    const address = typed ? parseTaskAddress(typed) : undefined;
    if (address && address.kind !== "message") {
      await this.answerTaskCommand(channel, message.chatId, scope, address);
      return "consumed";
    }
    if (address) {
      // Channels put markers in front of what was typed (`[replying to …]`,
      // an attachment's path): keep them, replace only the typed part.
      const text = message.text.endsWith(typed) ? `${message.text.slice(0, message.text.length - typed.length)}${address.body}` : address.body;
      return { taskKey: taskSessionKey(address.id), message: { ...message, text, rawText: address.body } };
    }
    const ref = message.replyToId ?? message.reactedToId;
    const task = ref ? service.taskForReply(scope, channel.name, ref) : undefined;
    if (task) return { taskKey: task.sessionKey, message };
    // The owner can see (and answer) a task's message before its send
    // resolves with the ids that map replies to it. Decided after custody.
    if (!ref || !service.sendsInFlight(scope)) return undefined;
    const sending = service.sendingTasks(scope).map((t) => t.id);
    return sending.length > 0 ? { sending } : undefined;
  }

  /**
   * An owner reply that matched no task while task sends were in flight
   * (already in the inbox): wait for those sends, then match it again. Still
   * unmatched with a send pending, it stays with the owner's session, which
   * is told the owner may be answering that task: only the owner's own words
   * reach a task as theirs, so it asks them to send it again with /s.
   */
  async settleUnmatchedReply(channelName: string, message: IncomingMessage, resolution: SessionResolution): Promise<SessionResolution> {
    const service = this.subsessions;
    const scope = this.router.ownerSessionKey();
    const ref = message.replyToId ?? message.reactedToId;
    if (!service || !scope || !ref) return resolution;
    await service.whenSendsSettle(scope, TASK_SEND_SETTLE_MS);
    const task = service.taskForReply(scope, channelName, ref);
    if (task) return { ...resolution, sessionKey: task.sessionKey };
    this.warnUnmatchedReply(scope, ref, message.taskSendsInFlight ?? []);
    return resolution;
  }

  /**
   * An owner reply that still matches no task, sent while these tasks were
   * sending (their send settled with no id we could record, or never
   * settled): the owner's session is told the owner may be answering one.
   */
  warnUnmatchedReply(scope: string, ref: string, taskIds: string[], stale?: string): boolean {
    if (!this.subsessions || taskIds.length === 0) return true;
    // Named by id alone when the task table cannot be read (or the task is gone).
    const names = taskIds.map((id) => {
      let title: string | undefined;
      try { title = this.subsessions?.available() ? this.subsessions.get(id)?.title : undefined; } catch { /* unreadable */ }
      return title ? `${id} ("${title}")` : id;
    }).join(", ");
    const resend = taskIds.map((id) => `/s ${id} <message>`).join(" or ");
    log.warn({ ref, tasks: taskIds }, "Owner reply matched no task while a task send was in flight; it stays with the owner's session");
    if (stale !== undefined) {
      // Too old to replay: no "next message" follows, so the note quotes the
      // reply, and is pinned (an inbox note): the record closes once it is
      // written, and the cap must not drop the only word of it.
      const quoted = stale.length > STALE_REPLY_EXCERPT ? `${stale.slice(0, STALE_REPLY_EXCERPT)}…` : stale;
      return this.queuePendingNote(scope, markOwnerAudience(formatTomoEvent("inbox",
        `Before Tomo restarted the owner replied to a message Tomo could not match, and it was too old to answer after the restart. Sub-session ${names} was sending a message to the owner at the time, so the owner may have been answering it; the task never got it. Tell the owner, and ask them to send it again as ${resend} if it was meant for the task. Their reply:\n\n${quoted}`,
        { name: "stale-unmatched-reply" })));
    }
    return this.queuePendingNote(scope, markOwnerAudience(formatTomoEvent("subsession-activity",
      `The owner's next message replies to a message Tomo could not match. Sub-session ${names} was sending a message to the owner at the time, so the owner may be answering it. If so, tell them it reached you instead, and ask them to send it again as ${resend}: only then does it reach the task as their own words.`)));
  }

  /** Did this owner message reach the task? Undefined when the table can't tell. */
  taskHasOwnerMessage(id: string, messageId: string): boolean | undefined {
    if (!this.subsessions?.available()) return undefined;
    try {
      const record = this.subsessions.get(id);
      if (record?.ownerMessageIds.includes(messageId)) return true;
      // Read from an older backup: an id it lacks may still have been handed over.
      if (record?.restored) return undefined;
      return record ? false : undefined;
    } catch {
      return undefined;
    }
  }

  /** The task an inbox record is for: its own key, or an owner reply that matches a task's message now. */
  replayTaskKey(channelName: string, message: IncomingMessage, resolution: SessionResolution): string | undefined {
    if (isTaskSessionKey(resolution.sessionKey)) return resolution.sessionKey;
    const scope = this.router.ownerSessionKey();
    const ref = message.replyToId ?? message.reactedToId;
    if (!this.subsessions?.available() || !scope || !ref || resolution.sessionKey !== scope || message.isGroup) return undefined;
    try {
      return this.subsessions.taskForReply(scope, channelName, ref)?.sessionKey;
    } catch {
      return undefined;
    }
  }

  /** A replayed owner reply addressed by reference: match it to a task again (its ids may be known now). */
  replayResolution(channelName: string, message: IncomingMessage, resolution: SessionResolution): SessionResolution {
    const scope = this.router.ownerSessionKey();
    const ref = message.replyToId ?? message.reactedToId;
    if (!this.subsessions || !scope || !ref || resolution.sessionKey !== scope || message.isGroup) return resolution;
    const taskKey = this.replayTaskKey(channelName, message, resolution);
    if (taskKey) return { ...resolution, sessionKey: taskKey };
    // Sent while a task's send was in flight, and the restart came before it matched.
    this.warnUnmatchedReply(scope, ref, message.taskSendsInFlight ?? []);
    return resolution;
  }

  /** `/s`, `/s <id>`, `/s <id> stop|start|model <name>`: answered in the chat it came from. */
  private async answerTaskCommand(channel: Channel, chatId: string, scope: string, address: Exclude<TaskAddress, { kind: "message" }>): Promise<void> {
    const t = ownerT("subsessions");
    const service = this.subsessions!;
    let text: OwnerText;
    try {
      text = await taskCommandReply(t, service, scope, address);
    } catch (err) {
      log.warn({ err, command: address.kind }, "Sub-session command failed");
      text = t("cmd.unavailable");
    }
    log.info({ channel: channel.name, command: address.kind, ...("id" in address ? { id: address.id } : {}) }, "Sub-session command (/s)");
    await channel.send({ chatId, text }).catch((err) => log.warn({ err }, "Could not answer a /s command"));
  }

  /**
   * Hand the owner's message to its task. On success the inbox record is
   * done (the task's table holds it now). A task that is gone or ended — or
   * a table that cannot be read — sends the message on to the owner's own
   * session instead, with a line saying where it was meant to go.
   */
  deliverToTask(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined): boolean {
    const id = taskIdFromSessionKey(resolution.sessionKey);
    const inbox = this.inbox;
    const scope = this.router.ownerSessionKey();
    const files = [...(message.images ?? []), ...(message.documents ?? [])]
      .map((a) => a.savedPath).filter((p): p is string => typeof p === "string");
    const service = this.subsessions;
    const hand = (also?: () => void): OwnerMessageResult => (service && scope && id
      ? service.ownerMessage(scope, id, message.text, { messageId: taskMessageId(channel.name, message), files, saidAt: message.timestamp, ...(also ? { also } : {}) })
      : { ok: false, reason: "unknown" });
    // One transaction: the task holds the message exactly when its inbox
    // record is closed, so no crash leaves the one without the other.
    const closeRecord = inbox && inboxId ? () => inbox.markDoneOrThrow([inboxId]) : undefined;
    let result = hand(closeRecord);
    const closed = result.ok && !result.duplicate && closeRecord !== undefined;
    if (!result.ok && result.reason === "unreadable" && closeRecord) {
      // The write failed as a whole. The task alone, as before the database
      // held both: an inbox that cannot be written must not keep the message
      // from its task (a replay finds it there, by its id, and stops).
      result = hand();
    }
    if (result.ok) {
      if (!closed) inbox?.markDone(inboxId ? [inboxId] : []);
      if (!result.duplicate) {
        // The owning session learns of it through the mirror (the task's
        // conversation log), with what the task said back.
        log.info({ channel: channel.name, task: result.record.id, status: result.record.status }, "Owner message handed to a sub-session");
        if (result.record.status === "queued") {
          void channel.send({ chatId: message.chatId, text: ownerT("subsessions")("cmd.queuedMessage", { id: result.record.id }) })
            .catch((err) => log.warn({ err }, "Could not acknowledge a message to a queued sub-session"));
        }
      }
      return true;
    }
    const where = id ?? resolution.sessionKey;
    const why = result.reason === "ended" ? "has ended"
      : result.reason === "unknown" ? "does not exist"
        : result.reason === "full" ? "already has too many messages waiting"
          : result.reason === "unchecked" ? "runs in the cloud and is given no messages until Tomo can check them for the credentials it holds (the credential broker is off or still loading)"
          : result.reason === "secret" ? "runs in the cloud and is not given secrets (the message holds one)"
          : "could not be reached (its task list is unreadable)";
    log.info({ task: where, reason: result.reason }, "Message for a sub-session goes to the owner's session instead");
    const owner = this.router.resolve(channel.name, message.chatId, false);
    const note = `[The owner sent this to sub-session ${where}, which ${why}; it reached you instead.]`;
    return this.dispatchInbound(channel, { ...message, text: `${note}\n${message.text}` }, owner, inboxId);
  }
}
