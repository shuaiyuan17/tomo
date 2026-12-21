import { readFileSync } from "node:fs";
import type { Channel, IncomingMessage } from "../channels/types.js";
import { config, CONFIG_PATH } from "../config.js";
import { withConfigLockSync } from "../config-file.js";
import type { CredentialBroker } from "../credentials/broker.js";
import { rewriteTargetSync, writeJsonAtomicSync } from "../fs-utils.js";
import { errorDetail, mcpOAuthNextStep } from "../i18n/error-detail.js";
import { formatDateTime, joinText, ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import type { McpOAuthManager } from "../mcp/oauth.js";
import { createPeopleSnapshot } from "../people.js";
import type { PermissionBroker } from "../permissions/broker.js";
import type { OwnerRouter, SessionResolution } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import type { SessionMessage, SummonedGroupOrigin } from "../sessions/types.js";
import { formatTomoEvent, markOwnerAudience, neutralizeTomoEventTags } from "../tomo-event.js";
import type { InboxTurnHooks, QueuedInboundWork } from "./agent-turn-types.js";
import { turnOutcome, type BackgroundTurns } from "./background-turns.js";
import type { BlockedInboundLog } from "./blocked-inbound-log.js";
import { SHUTDOWN_NOT_PROCESSED } from "./block-transcript.js";
import { backupConfigFile } from "./commands.js";
import type { DeferredGroupTurns, DeferredTurn, WaitingTurn } from "./deferred-group-turns.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import type { DurableInbox } from "./durable-inbox.js";
import { InboundBatcher, type InboundItem } from "./inbound-batcher.js";
import type { InboundTurns } from "./inbound-turns.js";
import { SteerDeclinedError } from "./sdk-result.js";
import type { LiveSessionManager } from "./live-session-manager.js";
import type { TaskOwnerRouting } from "./subsessions/owner-routing.js";
import type { TurnScope } from "./turn-scope.js";

/** Owner DMs about inbox faults: at most one per this window. */
const INBOX_FAULT_NOTICE_MS = 10 * 60_000;

/**
 * The durable inbox could not persist an inbound message from a channel that
 * redelivers what it was not told it handed off. Thrown out of the message
 * handler so the channel treats the row as not handled.
 */
export class InboxPersistError extends Error {
  constructor(channelName: string, messageId: string) {
    super(`Durable inbox could not persist ${channelName} message ${messageId}; not taking custody so the channel redelivers it`);
    this.name = "InboxPersistError";
  }
}

function inboxIdsOf(items: ReadonlyArray<{ inboxId?: string }>): string[] {
  return items.flatMap((item) => (item.inboxId ? [item.inboxId] : []));
}

export interface InboundDispatcherDeps {
  router: Pick<OwnerRouter, "isAllowed" | "isOwnerSender" | "resolve" | "addToAllowlist">;
  sessions: Pick<SessionStore, "append" | "getEntry">;
  pauses: PauseStore;
  blockedInbound: BlockedInboundLog;
  deferredTurns: DeferredGroupTurns;
  turnScope: TurnScope;
  deliveryRouting: DeliveryRouting;
  liveSessionManager: Pick<LiveSessionManager, "isBusy" | "isInteractiveTurn" | "hasSharedPrompt">;
  mcpOAuthManager: Pick<McpOAuthManager, "completeAuthorizationFromChat">;
  taskRouting: TaskOwnerRouting;
  inboundTurns: () => InboundTurns;
  backgroundTurns: () => BackgroundTurns;
  credentialBroker: () => CredentialBroker | null;
  permissionBroker: () => PermissionBroker;
  inbox: () => DurableInbox | undefined;
  hasSubsessions: () => boolean;
  isOwnAudienceTurn: (sessionKey: string) => boolean;
  isStopping: () => boolean;
  isRestoring: () => boolean;
  enqueueForSession: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
}

/**
 * Owns the full inbound message lifecycle from channel receipt to turn
 * dispatch: admission/pause/broker gates, durable inbox custody, batching,
 * steering eligibility, summon re-routing, deferred group turns, and
 * shutdown/crash unprocessed-inbound recording.
 */
export class InboundDispatcher {
  /** Inbound work accepted by a channel whose per-session task has not started yet. */
  readonly queuedInbound = new Map<symbol, QueuedInboundWork>();
  /** Set once `recordUnprocessedInbound` has swept `queuedInbound`. */
  private inboundDrained = false;
  /** Throttle for reportInboxFault's owner DM. */
  private lastInboxFaultNoticeAt = 0;
  readonly batcher: InboundBatcher;

  constructor(private readonly deps: InboundDispatcherDeps) {
    this.batcher = new InboundBatcher({
      enqueueForSession: (key, task) => this.deps.enqueueForSession(key, task),
      processInboundItems: (items, steer) => this.processInboundItems(items, steer),
      hasBusyLiveSession: (key) => this.deps.liveSessionManager.isBusy(key),
      canSteerIntoSession: (key, items) => !this.deps.turnScope.hasWebRequests(key) && !this.steerNeedsSharedPrompt(key, items)
        && !this.deps.deliveryRouting.hasRoutedTurn(key)
        && !(this.deps.deferredTurns.holdsSteers(key) && items.some((it) => it.message.isGroup ?? false)),
      enqueueInbound: (key, items) => this.enqueueInboundForSession(key, items),
    });
  }

  /**
   * Route an inbound message into the InboundBatcher or per-session queue.
   * Resolves to whether the agent took custody of the message.
   */
  async enqueueMessage(channel: Channel, message: IncomingMessage): Promise<boolean> {
    if (channel.name === "web" && (this.deps.isStopping() || this.deps.isRestoring() || message.isGroup || (message.chatId !== "owner" && !isSpaceSessionKey(message.chatId)))) return false;
    const isGroup = message.isGroup ?? false;

    if (!this.deps.router.isAllowed(channel.name, message.chatId)) {
      if (isGroup && config.groupSecret && message.text.trim() === config.groupSecret) {
        this.deps.enqueueForSession(`${channel.name}:${message.chatId}`, () => this.deps.inboundTurns().handleMessage(channel, message))
          .catch((err) => log.error({ err, chatId: message.chatId }, "Unhandled error in message queue"));
      } else {
        this.deps.blockedInbound.record(channel.name, message.chatId, isGroup);
      }
      return true;
    }

    const credBroker = this.deps.credentialBroker();
    if (credBroker && await credBroker.handleInbound(channel, message)) {
      return true;
    }
    if (await this.deps.permissionBroker().handleInbound(channel, message)) {
      return true;
    }

    // Provider evidence is ephemeral; never persist a second copy of quoted text in the inbox.
    delete message.replyToText;
    delete message.replyToEdited;

    if (!isGroup && this.deps.router.isOwnerSender(channel.name, message.senderId)) {
      const consumed = await this.handlePastedMcpCallback(channel, message);
      if (consumed) return true;
    }

    if (isGroup && this.deps.pauses.isPaused(`${channel.name}:${message.chatId}`)) {
      log.debug({ channel: channel.name, chatId: message.chatId }, "Message dropped (group is paused via /pause)");
      return true;
    }

    let taskKey: string | undefined;
    if (this.deps.hasSubsessions() && !isGroup && channel.name !== "web" && this.deps.router.isOwnerSender(channel.name, message.senderId)) {
      const routed = await this.deps.taskRouting.routeOwnerToTask(channel, message);
      if (routed === "consumed") return true;
      if (routed) ({ message, taskKey } = routed);
    }

    let resolution = this.deps.router.resolve(channel.name, message.chatId, isGroup);
    if (channel.name === "web") resolution.replyTarget = { channelName: "web", chatId: message.id };
    if (taskKey) resolution = { ...resolution, sessionKey: taskKey };

    let inboxId: string | undefined;
    const inbox = this.deps.inbox();
    if (inbox && channel.name !== "web" && !(config.groupSecret && message.text.trim() === config.groupSecret)) {
      const persisted = inbox.accept(channel.name, message, resolution);
      if (persisted.status === "duplicate") {
        log.info({ channel: channel.name, messageId: message.id }, "Inbound message already in the durable inbox; not dispatching it twice");
        return true;
      }
      if (persisted.status === "accepted") inboxId = persisted.id;
      else if (persisted.reason === "failed") {
        if (channel.redeliversUnacknowledged) {
          throw new InboxPersistError(channel.name, message.id);
        }
        this.reportInboxFault(
          ownerT("notices")("inbox.unsaved", { channel: channel.name }),
          { channel: channel.name, messageId: message.id },
        );
      }
    }

    const accepted = this.dispatchInbound(channel, message, resolution, inboxId);
    return accepted || inboxId !== undefined;
  }

  /** Hand an accepted message to the batcher or the per-session queue (shared by live ingress and inbox replay). */
  dispatchInbound(
    channel: Channel,
    message: IncomingMessage,
    resolution: SessionResolution,
    inboxId: string | undefined,
    recorded?: Pick<InboundItem, "userRecorded" | "recordedSeq">,
  ): boolean {
    if (isTaskSessionKey(resolution.sessionKey)) return this.deps.taskRouting.deliverToTask(channel, message, resolution, inboxId);
    const isGroup = message.isGroup ?? false;
    const sessionKey = resolution.sessionKey;
    const isPassiveGroup = isGroup && this.deps.deliveryRouting.isPassiveListenGroup(channel.name, message.chatId);
    if (channel.name === "web" && config.steering && this.deps.liveSessionManager.isBusy(sessionKey)
      && this.deps.isOwnAudienceTurn(sessionKey) && this.deps.liveSessionManager.isInteractiveTurn(sessionKey)) {
      void this.processInboundItems([{ channel, message, resolution }], true).catch((err) => {
        channel.settleMessage?.(message.id, "unknown");
        log.error({ err }, "Web steering failed");
      });
      return true;
    }
    const canCoalesce = (!isGroup || isPassiveGroup) && channel.name !== "web";

    if (!canCoalesce) {
      this.enqueueInboundForSession(resolution.sessionKey, [{ channel, message, resolution, ...(inboxId ? { inboxId } : {}), ...recorded }]);
      return true;
    }

    return this.batcher.enqueue(resolution.sessionKey, channel, message, resolution, inboxId, recorded);
  }

  async processInboundItems(items: InboundItem[], steer = false): Promise<void> {
    const allowed = items.filter((it) =>
      this.deps.router.isAllowed(it.channel.name, it.message.chatId)
      && !((it.message.isGroup ?? false) && this.deps.pauses.isPaused(`${it.channel.name}:${it.message.chatId}`)));
    if (allowed.length < items.length) {
      log.debug({ dropped: items.length - allowed.length }, "Batched items dropped (no longer in allowlist, or group paused)");
    }
    for (const item of items) {
      if (!allowed.includes(item)) item.channel.settleMessage?.(item.message.id, "refused");
    }
    this.deps.inbox()?.markDone(inboxIdsOf(items.filter((item) => !allowed.includes(item))));
    const routed = allowed.map((item) => this.rerouteQueuedItemToActiveSummon(item));
    const [received] = allowed;
    const [first] = routed;
    if (received === undefined || first === undefined) return;
    const receiptKey = received.resolution.sessionKey;
    const routedKey = first.resolution.sessionKey;
    if (routedKey !== receiptKey) {
      this.enqueueInboundForSession(routedKey, routed, steer, "rerouting queued group message to summoned session");
      return;
    }

    const inboxIds = inboxIdsOf(routed);
    const progress = { unconsumed: false, handedOff: false, cutShort: false, requeued: false };
    const hooks: InboxTurnHooks | undefined = inboxIds.length > 0
      ? {
        notConsumed: () => { progress.unconsumed = true; },
        requeued: () => { progress.requeued = true; },
        cutShort: (selfRestart) => {
          progress.cutShort = true;
          if (selfRestart) this.deps.inbox()?.markSelfRestart(inboxIds, selfRestart.reason);
        },
        onPromptHandedOff: () => { progress.handedOff = true; this.markInboxStarted(routedKey, inboxIds); },
        rewound: () => { progress.unconsumed = false; },
      }
      : undefined;
    let requeued = false;
    try {
      if (routed.length === 1) {
        await this.deps.inboundTurns().handleMessage(first.channel, first.message, steer, first.resolution, first.userRecorded, hooks, first);
        return;
      }
      await this.deps.inboundTurns().handleBatchedMessages(routed, steer, hooks);
    } catch (err) {
      if (!(err instanceof SteerDeclinedError)) {
        // Thrown before the model had the prompt (a transcript append that
        // failed, say): nothing consumed it, so it stays for replay.
        if (!progress.handedOff) progress.unconsumed = true;
        throw err;
      }
      requeued = true;
      log.info({ sessionKey: routedKey, count: routed.length }, "Steer declined at injection; queued as its own turn");
      this.enqueueInboundForSession(routedKey, routed.map((item) => ({ ...item, userRecorded: true })));
    } finally {
      if (inboxIds.length > 0 && !requeued && !progress.requeued) {
        if (progress.unconsumed && !progress.handedOff) {
          log.warn({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn ended before its prompt reached the model; left for replay on next start");
        } else if (progress.cutShort) {
          log.info({ sessionKey: routedKey, count: inboxIds.length }, "Durable inbox: turn cut short by shutdown; the next start tells the session");
        } else if (steer) {
          this.deps.enqueueForSession(routedKey, async () => { this.deps.inbox()?.markDone(inboxIds); })
            .catch((err) => log.warn({ err, sessionKey: routedKey }, "Durable inbox: deferred done failed"));
        } else {
          this.deps.inbox()?.markDone(inboxIds);
        }
      }
    }
  }

  enqueueInboundForSession(
    sessionKey: string,
    items: InboundItem[],
    steer = false,
    action = "in message queue",
  ): void {
    if (this.inboundDrained) {
      log.warn(
        { sessionKey, count: items.length },
        "Inbound arrived after the shutdown drain; recording without processing",
      );
      this.recordInboundItems(new Map([[sessionKey, items]]));
      return;
    }
    const token = Symbol(sessionKey);
    this.queuedInbound.set(token, { sessionKey, items, steer });
    this.deps.enqueueForSession(sessionKey, async () => {
      const work = this.queuedInbound.get(token);
      if (!work) return; // shutdown already recorded it
      this.queuedInbound.delete(token);
      try { await this.processInboundItems(work.items, work.steer); }
      catch (err) {
        for (const item of work.items) item.channel.settleMessage?.(item.message.id, "unknown");
        throw err;
      }
    }).catch((err) => log.error({ err, sessionKey }, `Unhandled error ${action}`));
  }

  deferInbound(key: string, items: readonly InboundItem[], refused: boolean): void {
    const recorded = items.map((item) => ({ ...item, userRecorded: true }));
    const own = recorded.filter((item) => !(item.message.isGroup ?? false));
    if (own.length > 0) {
      log.info({ sessionKey: key, count: own.length }, "Group turn waits: the owner's own messages in its batch are queued as their own turn");
      this.enqueueInboundForSession(key, own);
    }
    const group = recorded.filter((item) => item.message.isGroup ?? false);
    const waiting = group.map((item) => ({ ...item, deferredSince: item.deferredSince ?? this.deps.deferredTurns.place() }));
    this.deps.inbox()?.markWaiting(waiting.flatMap((item) => (item.inboxId ? [{ id: item.inboxId, since: item.deferredSince }] : [])));
    if (this.inboundDrained) {
      this.recordInboundItems(new Map([[key, waiting]]));
      return;
    }
    waiting.forEach((item, i) => {
      this.deps.deferredTurns.add(key, {
        kind: "inbound",
        since: item.deferredSince,
        items: [item],
        passive: this.deps.deliveryRouting.isPassiveListenGroup(item.channel.name, item.message.chatId),
      }, refused && i === group.length - 1);
    });
  }

  requeueDeferredTurns(key: string, turns: readonly DeferredTurn[], done: () => void): void {
    for (const turn of turns) {
      if (turn.kind === "inbound") {
        this.enqueueInboundForSession(key, turn.items, false, "running a group turn that waited");
        continue;
      }
      const waiting: WaitingTurn = { since: turn.since, ...(turn.rowId !== undefined ? { rowId: turn.rowId } : {}) };
      this.deps.enqueueForSession(key, () => (turn.run ? turn.run(waiting) : this.deps.backgroundTurns().runStoredBackgroundTurn(key, turn.turn, waiting)))
        .then(turnOutcome)
        .then(turn.settle, (err) => {
          log.error({ err, sessionKey: key }, "A group's background turn that waited failed in queue");
          turn.settle(false);
        });
    }
    void this.deps.enqueueForSession(key, async () => done());
  }

  groupLabels(groups: readonly string[]): string {
    return groups.map((g) => this.deps.sessions.getEntry(g)?.chatTitle ?? g).join(", ");
  }

  deferredTurnsLabel(turns: readonly DeferredTurn[]): { group: string; count: number } {
    return { group: this.groupLabels(this.deferredTurnGroups(turns)), count: turns.length };
  }

  async giveUpDeferredTurns(key: string, turns: readonly DeferredTurn[]): Promise<boolean> {
    const settled = await this.tellDeferredGivenUp(
      key,
      this.deferredTurnGroups(turns),
      turns.length,
      turns.flatMap((turn) => (turn.kind === "background" ? [turn.turn.what] : [])),
    );
    if (settled) this.deps.inbox()?.markDone(turns.flatMap((turn) => (turn.kind === "inbound" ? inboxIdsOf(turn.items) : [])));
    else log.warn({ sessionKey: key }, "Given-up group turns could be neither recorded nor told; their records stay open for the next start");
    return settled;
  }

  async tellDeferredGivenUp(sessionKey: string, groups: readonly string[], count: number, background: readonly string[]): Promise<boolean> {
    const label = this.groupLabels(groups);
    let ownerTold = false;
    try {
      ownerTold = await this.deps.notifyOwner(ownerT("notices")("group.gaveUpOwner", { group: label, count }));
    } catch (err) {
      log.warn({ err }, "Could not tell the owner about group turns that were given up");
    }
    const noted = this.deps.queuePendingNote(sessionKey, markOwnerAudience(formatTomoEvent(
      "summon-busy",
      `${count} turn(s) from the group ${neutralizeTomoEventTags(label)} waited too long for this session and were not run${background.length > 0 ? ` (${background.join("; ")})` : ""}. Nothing reached you for them; a message from the group is in the conversation history. The group was told nothing. ${ownerTold
        ? "The owner has been sent a notice about it."
        : "The owner could NOT be told (their chat was unreachable): tell them, with send_message if this turn's own reply is not delivered to them."}`,
    )));
    return noted || ownerTold;
  }

  /** Activate a group chat by adding it to the channel's allowlist. */
  async activateGroup(channel: Channel, chatId: string): Promise<void> {
    try {
      withConfigLockSync(CONFIG_PATH, () => {
        const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
        const channels = (cfg.channels ?? {}) as Record<string, Record<string, unknown>>;
        const entry = channels[channel.name] || {};
        channels[channel.name] = entry;
        const allowlist = ((entry.allowlist ?? []) as string[]);
        if (!allowlist.includes(chatId)) {
          allowlist.push(chatId);
          entry.allowlist = allowlist;
          cfg.channels = channels;
          backupConfigFile();
          writeJsonAtomicSync(rewriteTargetSync(CONFIG_PATH), cfg, { mode: 0o600 });
        }
      });
      this.deps.router.addToAllowlist(channel.name, chatId);
      log.info({ channel: channel.name, chatId }, "Group chat activated via secret");
      await channel.send({ chatId, text: ownerT("notices")("group.activated") });
    } catch (err) {
      log.error({ err }, "Failed to activate group");
    }
  }

  /** Write the transcript record for inbound that shutdown or crash will never process. */
  recordUnprocessedInbound(): void {
    const batched = this.batcher.drainForShutdown();
    this.inboundDrained = true;
    const pending = this.deps.deferredTurns.drainForShutdown();
    for (const [token, work] of this.queuedInbound) {
      pending.set(work.sessionKey, [...(pending.get(work.sessionKey) ?? []), ...work.items]);
      this.queuedInbound.delete(token);
    }
    for (const [key, items] of batched) {
      pending.set(key, [...(pending.get(key) ?? []), ...items]);
    }
    this.recordInboundItems(pending);
  }

  appendInboundUser(
    key: string,
    channel: Pick<Channel, "name">,
    message: IncomingMessage,
    content: string,
    opts: { webRequestId: boolean; inboxId?: string; groupOrigin?: SummonedGroupOrigin },
  ): number | undefined {
    const record: SessionMessage = {
      role: "user",
      content,
      channel: channel.name,
      ...(opts.webRequestId && channel.name === "web" ? { requestId: message.id } : {}),
      senderName: message.senderName,
      timestamp: message.timestamp,
      ...(opts.groupOrigin ? { groupOrigin: opts.groupOrigin } : {}),
    };
    this.deps.sessions.append(key, record);
    if (opts.inboxId) this.deps.inbox()?.markRecorded(opts.inboxId, record.seq);
    return record.seq;
  }

  recordInboundItems(
    pending: Map<string, Array<Pick<InboundItem, "message" | "inboxId" | "userRecorded"> & { channel: Pick<Channel, "name"> }>>,
    marker: string = SHUTDOWN_NOT_PROCESSED,
  ): void {
    const people = createPeopleSnapshot();
    const inbox = this.deps.inbox();
    for (const [key, all] of pending) {
      const items = all.filter((it) => !(it.inboxId && inbox?.isPending(it.inboxId) && marker === SHUTDOWN_NOT_PROCESSED));
      const leftForReplay = all.length - items.length;
      if (leftForReplay > 0) {
        log.info({ sessionKey: key, count: leftForReplay }, "Inbound messages left in the durable inbox for replay on next start");
      }
      if (items.length === 0) continue;
      for (const { channel, message, userRecorded } of items) {
        if (!userRecorded) {
          const turns = this.deps.inboundTurns();
          const groupOrigin = turns.summonedGroupOrigin(channel, message, key, people);
          this.appendInboundUser(key, channel, message, turns.formatGroupText(channel, message, key, people), { webRequestId: true, ...(groupOrigin ? { groupOrigin } : {}) });
        }
        this.deps.sessions.append(key, {
          role: "assistant",
          content: marker,
          channel: channel.name,
          ...(channel.name === "web" ? { requestId: message.id } : {}),
          timestamp: Date.now(),
        });
      }
      inbox?.markDone(inboxIdsOf(items));
      log.info(
        { sessionKey: key, count: items.length },
        "Recorded inbound messages shutdown will not process",
      );
    }
  }

  private async handlePastedMcpCallback(channel: Channel, message: IncomingMessage): Promise<boolean> {
    const result = await this.deps.mcpOAuthManager.completeAuthorizationFromChat(message.text);
    if (result.status === "not-matched") return false;
    const t = ownerT("notices");
    if (result.status === "unknown-state") {
      log.warn({ channel: channel.name, chatId: message.chatId }, "Ignored MCP OAuth callback with no matching pending state");
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackUnknown") });
      return true;
    }
    if (result.status === "ambiguous") {
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackAmbiguous") });
      return true;
    }
    if (result.status === "already-completed") {
      await channel.send({ chatId: message.chatId, text: t("mcpOAuth.callbackUsed", { server: result.serverName }) });
      return true;
    }
    if (result.status === "failed") {
      log.warn({ server: result.serverName, reason: result.error.message }, "MCP sign-in pasted in chat failed");
      await channel.send({
        chatId: message.chatId,
        text: joinText([
          t("mcpOAuth.callbackFailed", { server: result.serverName, error: errorDetail(result.error) }),
          mcpOAuthNextStep(result.error, result.serverName),
        ]),
      });
      return true;
    }

    await channel.send({
      chatId: message.chatId,
      text: result.expiresAt !== undefined
        ? t("mcpOAuth.completedUntil", { server: result.serverName, at: formatDateTime(result.expiresAt) })
        : t("mcpOAuth.completed", { server: result.serverName }),
    });
    return true;
  }

  private markInboxStarted(sessionKey: string, ids: string[]): void {
    const unwritten = this.deps.inbox()?.markStarted(ids) ?? [];
    if (unwritten.length === 0) return;
    this.reportInboxFault(
      ownerT("notices")("inbox.unmarked", { count: unwritten.length, session: sessionKey }),
      { sessionKey, ids: unwritten },
    );
  }

  private reportInboxFault(text: OwnerText, context: Record<string, unknown>): void {
    log.error(context, `Durable inbox fault: ${text}`);
    const now = Date.now();
    if (now - this.lastInboxFaultNoticeAt < INBOX_FAULT_NOTICE_MS) return;
    this.lastInboxFaultNoticeAt = now;
    void this.deps.notifyOwner(text).catch((err) => log.warn({ err }, "Could not send durable inbox fault notice"));
  }

  private rerouteQueuedItemToActiveSummon(item: InboundItem): InboundItem {
    if (!(item.message.isGroup ?? false) || isDmSessionKey(item.resolution.sessionKey)) return item;
    const current = this.deps.router.resolve(item.channel.name, item.message.chatId, true);
    if (!isDmSessionKey(current.sessionKey)) return item;
    log.info(
      { from: item.resolution.sessionKey, to: current.sessionKey, messageId: item.message.id },
      "Queued group message handed to active summoned session",
    );
    return { ...item, resolution: current };
  }

  private steerNeedsSharedPrompt(key: string, items: readonly InboundItem[]): boolean {
    return isDmSessionKey(key) && items.some((it) => it.message.isGroup ?? false)
      && this.deps.liveSessionManager.hasSharedPrompt(key) === false;
  }

  private deferredTurnGroups(turns: readonly DeferredTurn[]): string[] {
    return [...new Set(turns.flatMap((turn) => (turn.kind === "inbound"
      ? turn.items.map((it) => `${it.channel.name}:${it.message.chatId}`)
      : turn.turn.audiences.filter((a) => isGroupSessionKey(a)))))];
  }
}
