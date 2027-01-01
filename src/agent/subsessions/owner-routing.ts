import { ownerT, type OwnerText } from "../../i18n/index.js";
import type { Channel, IncomingMessage } from "../../channels/types.js";
import { log } from "../../logger.js";
import type { OwnerRouter, SessionResolution } from "../../router.js";
import { taskIdFromSessionKey, taskSessionKey } from "../../sessions/keys.js";
import { OPENS } from "../../sessions/leading-markers.js";
import type { DurableInbox } from "../durable-inbox.js";
import { parseTaskAddress, type TaskAddress } from "./address.js";
import { taskCommandReply } from "./commands.js";
import type { SubsessionService } from "./service.js";
import type { OwnerMessageResult } from "./service-types.js";

/** The dedup id an owner message to a sub-session is recorded under (`ownerMessageIds`). */
export function taskMessageId(channelName: string, message: Pick<IncomingMessage, "id" | "inboxKey">): string {
  return `${channelName}:${message.id}${message.inboxKey ? `:${message.inboxKey}` : ""}`;
}

/** What the owner's messages to sub-sessions need from the agent. The functions are read at call time. */
export interface TaskOwnerRoutingDeps {
  subsessions(): SubsessionService | undefined;
  router: Pick<OwnerRouter, "ownerSessionKey" | "resolve">;
  inbox(): DurableInbox | undefined;
}

/** The owner's messages to sub-sessions on the way in: addressing (`/s <id>`), `/s` commands, delivery with the inbox record. Stateless. */
export class TaskOwnerRouting {
  constructor(private readonly deps: TaskOwnerRoutingDeps) {}

  private get subsessions(): SubsessionService | undefined { return this.deps.subsessions(); }
  private get router(): Pick<OwnerRouter, "ownerSessionKey" | "resolve"> { return this.deps.router; }
  private get inbox(): DurableInbox | undefined { return this.deps.inbox(); }

  /** Are sub-sessions on? Synchronous, so the front door adds no await before the inbox write. */
  enabled(): boolean {
    return this.deps.subsessions() !== undefined;
  }

  /** Is this owner DM for a sub-session? `"consumed"`: a `/s` command answered here; else the task key and the message without `/s <id>`. */
  async routeOwnerToTask(channel: Channel, message: IncomingMessage): Promise<"consumed" | { taskKey: string; message: IncomingMessage } | undefined> {
    const service = this.subsessions;
    const scope = this.router.ownerSessionKey();
    if (!service || !scope) return undefined;
    const typed = message.rawText ?? message.text;
    const address = typed ? parseTaskAddress(typed) : undefined;
    if (address && address.kind !== "message") {
      const answering = this.answerTaskCommand(channel, message.chatId, scope, address);
      // A stop waits for the task's turn to end (up to half a minute), and
      // this runs on the channel's own handler, which every other message
      // waits behind. The task is cancelled before the wait begins.
      if (address.kind === "stop") void answering;
      else await answering;
      return "consumed";
    }
    if (address) {
      // Channels put markers in front of what was typed (`[replying to …]`,
      // an attachment's path): keep them, replace only the typed part.
      const text = message.text.endsWith(typed) ? `${message.text.slice(0, message.text.length - typed.length)}${address.body}` : address.body;
      return { taskKey: taskSessionKey(address.id), message: { ...message, text, rawText: address.body } };
    }
    return undefined;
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

  /** `/s`, `/s <id>`, `/s <id> stop|start|model <name>`: answered in the chat it came from. Never rejects. */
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
   * Hand the owner's message to its task (inbox record done). A gone or ended
   * task or unreadable table: `redirect`, the message with a line saying so
   * and the owner's session it goes to instead, under the same inbox record.
   */
  deliverToTask(channel: Channel, message: IncomingMessage, resolution: SessionResolution, inboxId: string | undefined): true | { redirect: { message: IncomingMessage; resolution: SessionResolution } } {
    const id = taskIdFromSessionKey(resolution.sessionKey);
    const inbox = this.inbox;
    const scope = this.router.ownerSessionKey();
    const files = [...(message.images ?? []), ...(message.documents ?? [])]
      .map((a) => a.savedPath).filter((p): p is string => typeof p === "string");
    const service = this.subsessions;
    const hand = (also?: () => void): OwnerMessageResult => (service && scope && id
      // A project's task takes it as its project's, whose coordinator then sees it in the task's conversation.
      ? service.ownerMessage(service.ownerScopeFor(id, scope), id, message.text, { messageId: taskMessageId(channel.name, message), files, saidAt: message.timestamp, ...(also ? { also } : {}) })
      : { ok: false, reason: "unknown" });
    // One transaction: the task holds the message exactly when its inbox
    // record is closed, so no crash leaves the one without the other.
    const closeRecord = inbox && inboxId ? () => inbox.markDoneOrThrow([inboxId]) : undefined;
    let result = hand(closeRecord);
    const closed = result.ok && !result.duplicate && closeRecord !== undefined;
    if (!result.ok && result.reason === "unreadable" && closeRecord) {
      // The write failed as a whole: hand it to the task alone. An inbox that
      // cannot be written must not keep the message from its task (a replay
      // finds it there, by its id, and stops).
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
    const note = `${OPENS.toTask} ${where}, which ${why}; it reached you instead.]`;
    return { redirect: { message: { ...message, text: `${note}\n${message.text}` }, resolution: owner } };
  }
}
