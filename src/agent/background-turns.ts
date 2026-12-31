import { UNSENT_ORIGIN } from "../memory/origin.js";
import { randomUUID } from "node:crypto";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { withUndeliveredReplyNote } from "../continuity-defaults.js";
import { shortErrorMessage } from "../error-text.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { isOwnerHandle } from "../owner.js";
import { groupSpending, groupStrictDelivery } from "../permissions/group-policy.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, parseRawSessionKey, rawSessionKey } from "../sessions/keys.js";
import { appendToTomoEventBody, formatTomoEvent, parseTomoEvent } from "../tomo-event.js";
import { triggerSnippet, type UsageSource } from "../usage/ledger.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import { formatVisibleError } from "./api-errors.js";
import type { UsageLimitHook } from "./usage-limit-reset.js";
import { createOrderedBlockTranscript } from "./block-transcript.js";
import type { ContextBlock, HeldTurnCategory } from "./context-block.js";
import type {
  BackgroundTurn,
  DeferredBackground,
  DeferredGroupTurns,
  TurnEnd,
  WaitingTurn,
} from "./deferred-group-turns.js";
import { deliveredEntry, failedDeliveryEntry, isAgentErrorResponse, tagQuoter, type DeliveryPipeline } from "./delivery-pipeline.js";
import type { DeliveryRouting } from "./delivery-routing.js";
import { Doorbell } from "./doorbell.js";
import type { GroupBudget } from "./group-budget.js";
import { buildSummonReminder } from "./inbound-turns.js";
import { StopOutlivedError, TurnInterruptedError, typedApiErrorOf } from "./sdk-result.js";
import type { SuppressedErrorFacts } from "./owner-error-notice.js";
import { type TurnRequest } from "./turn-request.js";
import { UNDELIVERED_REPLY_TURN_END_NOTICE } from "./sdk-options.js";
import type { SessionAccess } from "./session-access.js";
import type { SubsessionService } from "./subsessions/service.js";
import { watchSendAttempts } from "./send-attempts.js";
import { isSilentReply } from "./text-utils.js";
import { turnRan, type TurnOutcome } from "./turn-outcome.js";
import type { OwnerNoticeTarget, ShutdownTurnEnd, TurnRunner, TurnRunnerDeps, TurnSpec } from "./turn-runner.js";
import type { TurnScope } from "./turn-scope.js";

/** A summoned group's restart notice, as it is stored while it waits for the owner's session. */
function restartBackgroundTurn(prompt: string, audiences: string[]): BackgroundTurn {
  return { via: "restart", prompt, audiences, what: `a restart notice: ${triggerSnippet(prompt) ?? "no text"}` };
}

/** The boolean outcome of a background turn, waiting if it was deferred. */
export function turnOutcome(end: TurnEnd): boolean | Promise<boolean> {
  return typeof end === "boolean" ? end : end.deferred;
}

export interface BackgroundTurnsDeps {
  scope: TurnScope;
  access: SessionAccess;
  routing: DeliveryRouting;
  turnRunner: Pick<TurnRunner, "runTurn">;
  delivery: DeliveryPipeline;
  /** File an attachment delivered on a non-web channel for the web view, under `ref` (Channel.mirrorMedia). */
  mirrorMedia?: TurnRunnerDeps["mirrorMedia"];
  router: Pick<OwnerRouter, "ownerSessionKey" | "sessionReplyTarget">;
  sessions: Pick<SessionStore, "hasEverHadEntry" | "listActiveEntries">;
  deferredTurns: Pick<DeferredGroupTurns, "reserve" | "add" | "place" | "mustWait" | "ran" | "drop">;
  /** Holds the turns of a session whose context is full and could not be compacted (context-block.ts). */
  contextBlock: Pick<ContextBlock, "through" | "refusals">;
  groupBudget: GroupBudget;
  sandboxReload: Pick<GroupSandboxReload, "refresh">;
  subsessions: () => Pick<SubsessionService, "onCronFire" | "onBackgroundReport" | "onBackgroundTurnFailed"> | undefined;
  enqueueForSession: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  summonedDmKeyForGroupSession: (sessionKey: string) => string | undefined;
  firstChannel: () => Channel | undefined;
  getChannel: (name: string) => Channel | undefined;
  maybeNudgeCompact: (key: string) => void;
  ownerNoticeTarget: (sessionKey: string, turnKind: OwnerText, groupKey?: string) => OwnerNoticeTarget | undefined;
  reportSuppressedError: (sessionKey: string, target: OwnerNoticeTarget, detail: string, facts?: SuppressedErrorFacts) => void;
  /** True once the agent is shutting down: a turn it closes is expected, not a failure. */
  isStopping: () => boolean;
}

/** The envelope type a harness prompt leads with, for the log line of a turn held for a full context. */
function eventTypeOf(prompt: string): string | undefined {
  return parseTomoEvent(prompt)?.type;
}

/** What kind of turn a `handleCronMessage` call is, as the held-turn log names it. */
function cronTurnKind(message: string, options: CronTurnOptions): string {
  if (options.jobName) return `scheduled job "${options.jobName}"`;
  if (options.usageSource === "delegate") return "delegated request";
  if (options.restate) return "reply restatement";
  return `system notice: ${eventTypeOf(message) ?? "untyped"}`;
}

/** The same for a silent continuity turn: its ledger source, and the event it carries when that says more. */
function continuityTurnKind(prompt: string, usageSource: UsageSource): string {
  const type = eventTypeOf(prompt);
  return type && type !== usageSource ? `${usageSource}: ${type}` : usageSource;
}

/**
 * What a heartbeat says once (a continuity script's output), and how its
 * prompt reads with the older heartbeats' texts that merged into it while
 * the session was held (ContinuityRunner composes it).
 */
export interface HeartbeatCarry {
  text: string;
  /** `older`: the texts carried, oldest first; `leftOut`: how many older ones did not fit. */
  compose(older: readonly string[], leftOut: number): string;
}

/**
 * How much held heartbeats' one-time texts may add to the turn that runs for
 * them, in characters, newest first. That turn often goes into a session that
 * has just stopped fitting and decides whether its block ends, so what it
 * carries stays small; the older texts past it are counted, not sent.
 */
export const HEARTBEAT_CARRY_MAX_CHARS = 4_000;

/** A heartbeat in the queue: its place in order, and what it carries. */
interface HeldHeartbeat {
  id: number;
  carry?: HeartbeatCarry;
}

function continuityCategory(usageSource: UsageSource): HeldTurnCategory {
  if (usageSource === "heartbeat") return "heartbeat";
  if (usageSource === "task-relay") return "subsessionReport";
  if (usageSource === "restart") return "restartNotice";
  return "other";
}

/**
 * Orchestrates non-user-initiated turns: cron / scheduled jobs, delegates,
 * continuity heartbeats, restart notices, undelivered-reply restatements,
 * unowned SDK background task reports, and deferred group background turns.
 *
 * Every turn it starts on a session of its own asks `ContextBlock.through`
 * first (`processCronMessage` once the key is final, `processContinuity`,
 * `runInterruptedWake`): on a session too full to take a turn it waits there
 * with no model call. Not asked: a turn the SDK starts itself
 * (`createUnownedTurnRequest`), and `task:` keys (the sub-session service).
 */
export class BackgroundTurns {
  private heartbeatSeq = 0;
  /** Per key, the one-time texts of heartbeats not run yet, in order (handleContinuity). */
  private readonly heartbeatCarry = new Map<string, Array<{ id: number; text: string }>>();

  constructor(private readonly deps: BackgroundTurnsDeps) {}

  /** Handle a cron-triggered message (queued per session key). Never rejects. */
  async handleCronMessage(message: string, sessionKey: string, options: CronTurnOptions = {}): Promise<boolean> {
    if (isTaskSessionKey(sessionKey)) return this.deps.subsessions()?.onCronFire(sessionKey, message) ?? false;
    if (options.jobId !== undefined && isGroupSessionKey(sessionKey) && this.overBudget(sessionKey)) {
      log.info({ sessionKey, jobId: options.jobId }, "Group's scheduled job skipped: its daily budget is used up");
      return true;
    }
    return this.enqueueCronTurn(sessionKey, message, options)
      .then(turnOutcome)
      .catch((err) => {
        log.error({ err, sessionKey }, "Cron message failed in queue");
        return false;
      });
  }

  /**
   * A continuity heartbeat: runs on the owner's session, else the first
   * channel's last chat (queued). Held heartbeats are one turn, on the newest
   * clock; `carry` is what this one says once (a continuity script's output),
   * handed to the newest when it runs in its place. `skip`: this one is not
   * run (its session waits for Claude Code), and leaves what it carries.
   */
  async handleContinuity(prompt: string, opts: { carry?: HeartbeatCarry; skip?: (key: string) => boolean } = {}): Promise<void> {
    const dmKey = this.deps.router.ownerSessionKey();
    let key: string;

    if (dmKey) {
      key = dmKey;
    } else {
      const channel = this.deps.firstChannel();
      if (!channel) { log.warn("Continuity: no channel available"); return; }
      const chatId = this.deps.routing.findLastChatId(channel.name);
      if (!chatId) { log.debug("Continuity: no active session, skipping"); return; }
      key = rawSessionKey(channel.name, chatId);
    }

    const heartbeat: HeldHeartbeat = { id: ++this.heartbeatSeq, ...(opts.carry ? { carry: opts.carry } : {}) };
    if (opts.carry) this.carriedFor(key).push({ id: heartbeat.id, text: opts.carry.text });
    if (opts.skip?.(key)) { log.info({ sessionKey: key }, "Continuity: the session cannot take a turn yet, skipping"); return; }
    return this.deps.enqueueForSession(key, () => this.processContinuity(prompt, key, undefined, ownerT("notices")("suppressed.turn.heartbeat"), "heartbeat", undefined, undefined, heartbeat))
      .then(() => {})
      .catch((err) => {
        log.error({ err, sessionKey: key }, "Continuity failed in queue");
      });
  }

  /** Deliver a restart notice to the session that initiated the restart. */
  handleRestartForSession(prompt: string, sessionKey: string): Promise<void> {
    if (isTaskSessionKey(sessionKey)) {
      log.info({ sessionKey }, "Restart reason from a sub-session; the sub-session service handles its recovery");
      return Promise.resolve();
    }
    const known = this.deps.sessions.listActiveEntries().some((e) => e.channelKey === sessionKey);
    if (!known) {
      log.warn({ sessionKey }, "Restart reason attributed to unknown session; dropping instead of rerouting");
      return Promise.resolve();
    }

    const summonedKey = this.deps.summonedDmKeyForGroupSession(sessionKey);
    const targetKey = summonedKey ?? sessionKey;
    let routedPrompt = prompt;
    if (summonedKey) {
      const parsed = parseRawSessionKey(sessionKey)!;
      routedPrompt = `${prompt}\n${buildSummonReminder([rawSessionKey(parsed.channelName, parsed.chatId)])}`;
      log.info({ from: sessionKey, to: summonedKey }, "Group restart notice handed to active summoned session");
    }

    const audiences = summonedKey ? [sessionKey] : undefined;
    const rowId = audiences ? this.deps.deferredTurns.reserve(targetKey, restartBackgroundTurn(routedPrompt, audiences)) : undefined;
    return this.deps.enqueueForSession(targetKey, () => this.processContinuity(
      routedPrompt,
      targetKey,
      audiences,
      ownerT("notices")("suppressed.turn.restart"),
      "restart",
      undefined,
      rowId !== undefined ? { rowId } : undefined,
    ))
      .then(() => {})
      .catch((err) => {
        log.error({ err, sessionKey: targetKey }, "Restart notice failed in queue");
      });
  }

  /** Run a silent continuity turn (heartbeat, task relay, interrupted-agent notice, restart). */
  async processContinuity(
    prompt: string,
    key: string,
    audiences: string[] | undefined,
    turnKind: OwnerText,
    usageSource: UsageSource,
    /** `task-relay`: the one task the turn is for, when there is one. */
    taskId?: string,
    /** A summoned group's restart notice that already waited for the owner's session. */
    waiting?: WaitingTurn,
    /** A continuity heartbeat (BackgroundTurns.handleContinuity). */
    heartbeat?: HeldHeartbeat,
    /** Told when the turn failed on a usage limit or transient trouble (TurnErrorPolicy.onUsageLimit). */
    onUsageLimit?: UsageLimitHook,
  ): Promise<TurnEnd> {
    // Merging runs only the newest prompt, so only true copies merge: the
    // same everything, down to the deferred row. Heartbeats differ by their
    // clock: one waits, on the newest, carrying what the older ones said once.
    const coalesce = heartbeat
      ? "heartbeat"
      : JSON.stringify([usageSource, turnKind, taskId ?? null, audiences ?? null, waiting?.rowId ?? null, prompt]);
    return this.deps.contextBlock.through(key, {
      kind: continuityTurnKind(prompt, usageSource),
      category: continuityCategory(usageSource),
      kept: waiting?.rowId !== undefined,
      coalesce,
    }, async () => {
      if (heartbeat) {
        const carried = this.withCarried(key, prompt, heartbeat);
        const refusals = this.deps.contextBlock.refusals(key);
        try {
          return await this.runContinuity(carried.prompt, key, audiences, turnKind, usageSource, taskId);
        } finally {
          // Refused for size, the texts stay for the heartbeat that tries next.
          if (this.deps.contextBlock.refusals(key) === refusals) carried.take();
        }
      }
      if (audiences?.some((a) => isGroupSessionKey(a))) {
        return this.runGroupBackgroundTurn(
          key,
          restartBackgroundTurn(prompt, audiences),
          { run: (again) => this.processContinuity(prompt, key, audiences, turnKind, usageSource, taskId, again) },
          waiting,
          (hooks) => this.runContinuity(prompt, key, audiences, turnKind, usageSource, taskId, hooks),
        );
      }
      return this.runContinuity(prompt, key, audiences, turnKind, usageSource, taskId, undefined, onUsageLimit);
    });
  }

  private carriedFor(key: string): Array<{ id: number; text: string }> {
    let list = this.heartbeatCarry.get(key);
    if (!list) this.heartbeatCarry.set(key, list = []);
    return list;
  }

  /**
   * The prompt this heartbeat runs on: its own, or, when older heartbeats
   * merged into it while held, one composed with what the newest of them said
   * once, within HEARTBEAT_CARRY_MAX_CHARS. `take` drops this one's text and
   * every older one, so none is told twice; until then they stay.
   */
  private withCarried(key: string, prompt: string, heartbeat: HeldHeartbeat): { prompt: string; take: () => void } {
    const take = () => {
      const rest = (this.heartbeatCarry.get(key) ?? []).filter((c) => c.id > heartbeat.id);
      if (rest.length > 0) this.heartbeatCarry.set(key, rest);
      else this.heartbeatCarry.delete(key);
    };
    const older = (this.heartbeatCarry.get(key) ?? []).filter((c) => c.id < heartbeat.id).map((c) => c.text);
    if (older.length === 0 || !heartbeat.carry) return { prompt, take };
    const kept: string[] = [];
    let room = HEARTBEAT_CARRY_MAX_CHARS;
    for (const text of [...older].reverse()) {
      if (text.length <= room) {
        kept.unshift(text);
        room -= text.length;
        continue;
      }
      // The newest alone is too long: its start, rather than nothing.
      if (kept.length === 0) kept.unshift(`${text.slice(0, room)}…`);
      break;
    }
    return { prompt: heartbeat.carry.compose(kept, older.length - kept.length), take };
  }

  /** The silent turn a sub-session's note or conversation wakes its owning session for (subsessions/wakes.ts). */
  runTaskRelay(prompt: string, key: string, turnKind: OwnerText, onUsageLimit?: UsageLimitHook): Promise<TurnEnd> {
    return this.processContinuity(prompt, key, undefined, turnKind, "task-relay", undefined, undefined, undefined, onUsageLimit);
  }

  /**
   * A turn that answers what a restart cut short on `key`
   * (agent/interrupted-wakes.ts), on the interrupted note it drains. Its reply
   * goes to `target`, the chat a reply to the message would have gone to, as
   * a reply would: no doorbell, and a strict-delivery group's text kept out
   * of the chat. Its errors stay out of the chat (nobody asked for this turn
   * just now) and reach the owner. A group over its daily budget is not woken.
   */
  async runInterruptedWake(key: string, prompt: string, target: { channel: Channel; chatId: string }): Promise<boolean> {
    const outcome = await this.runWake(key, prompt, target, { what: "Interrupted-message wake", usageSource: "restart", turnKind: ownerT("notices")("suppressed.turn.interruptedMessage") });
    return outcome !== undefined && turnRan(outcome);
  }

  /**
   * A turn on a group's own session once the usage limit its turns failed on
   * has reset (agent/usage-limit-wakes.ts), delivered and kept out of the
   * chat as the wake after a restart is. `onUsageLimit`: it hit the limit too.
   */
  async runUsageLimitWake(key: string, prompt: string, target: { channel: Channel; chatId: string }, onUsageLimit: UsageLimitHook): Promise<TurnOutcome | undefined> {
    return this.runWake(key, prompt, target, { what: "Usage-limit wake", usageSource: "group", turnKind: ownerT("notices")("suppressed.turn.usageLimitWake"), onUsageLimit });
  }

  /** How the turn ended; undefined when none was run. */
  private async runWake(
    key: string,
    prompt: string,
    target: { channel: Channel; chatId: string },
    wake: { what: string; usageSource: UsageSource; turnKind: OwnerText; onUsageLimit?: UsageLimitHook },
  ): Promise<TurnOutcome | undefined> {
    const { what } = wake;
    if (isGroupSessionKey(key) && this.overBudget(key)) {
      log.info({ sessionKey: key }, `${what} skipped: the group's daily budget is used up`);
      return undefined;
    }
    // Skipped while held, never kept: what the wake would read (an interrupted
    // note, a group's unanswered messages) stays where it is, for the session's
    // next turn. While the gate lets one turn try the session, it may be that one.
    let outcome: TurnOutcome | undefined;
    await this.deps.contextBlock.through(key, { kind: what, whenBlocked: "skip" }, async () => {
      outcome = await this.runWakeTurn(key, prompt, target, wake);
      return turnRan(outcome);
    });
    return outcome;
  }

  private runWakeTurn(
    key: string,
    prompt: string,
    target: { channel: Channel; chatId: string },
    wake: { what: string; usageSource: UsageSource; turnKind: OwnerText; onUsageLimit?: UsageLimitHook },
  ): Promise<TurnOutcome> {
    const { what } = wake;
    const suppressDelivery = groupStrictDelivery(key, config);
    return this.deps.turnRunner.runTurn({
      key,
      source: "cron",
      usage: { source: wake.usageSource, ...(triggerSnippet(prompt) ? { trigger: triggerSnippet(prompt) } : {}) },
      prompt: suppressDelivery ? withUndeliveredReplyNote(prompt) : prompt,
      stampChannelName: target.channel.name,
      delivery: { kind: "send", channel: target.channel, chatId: target.chatId, suppressDelivery, suppressedLog: `${what} output kept out of the chat (strict delivery)` },
      silentMatcher: isSilentReply,
      silentLog: `${what} completed silently (nothing owed)`,
      transcript: "on-delivery",
      errors: {
        visibleError: "continuity",
        response: "note-only",
        responseSuppressedLog: `${what} returned an agent error response`,
        thrown: "note-only",
        thrownSuppressedLog: `${what} error kept out of the chat`,
        thrownLogMessage: `${what} failed`,
        ownerNotice: this.deps.ownerNoticeTarget(key, wake.turnKind),
        ...(wake.onUsageLimit ? { onUsageLimit: wake.onUsageLimit } : {}),
      },
    });
  }

  /** A background turn a previous run left waiting. */
  runStoredBackgroundTurn(key: string, turn: BackgroundTurn, waiting: WaitingTurn): Promise<TurnEnd> {
    if (turn.via === "restart") {
      return this.processContinuity(turn.prompt, key, turn.audiences, ownerT("notices")("suppressed.turn.restart"), "restart", undefined, waiting);
    }
    return this.processCronMessage(turn.prompt, key, {
      audiences: turn.audiences,
      ...(turn.usageSource ? { usageSource: turn.usageSource } : {}),
      ...(turn.showTyping !== undefined ? { showTyping: turn.showTyping } : {}),
      ...(turn.suppressDelivery !== undefined ? { suppressDelivery: turn.suppressDelivery } : {}),
      ...(turn.deliveryTarget ? { deliveryTarget: turn.deliveryTarget } : {}),
    }, waiting);
  }

  /** Follow-up turn when a reply was written in a thinking block under `showThinking: false`. */
  restateUndeliveredReply(sessionKey: string, target: { channel: Channel; chatId: string } | undefined): void {
    const nudge = formatTomoEvent("undelivered-reply", UNDELIVERED_REPLY_TURN_END_NOTICE);
    this.handleCronMessage(nudge, sessionKey, {
      showTyping: false,
      restate: true,
      ...(target && !Doorbell.isRouted(target.channel) ? { deliveryTarget: { channelName: target.channel.name, chatId: target.chatId } } : {}),
    }).catch((err) => {
      log.error({ err, sessionKey }, "restate turn failed to queue");
    });
  }

  /** TurnRequest for an SDK-initiated background turn (subagent completion). */
  createUnownedTurnRequest(key: string): TurnRequest | undefined {
    if (isTaskSessionKey(key)) return this.createTaskBackgroundRequest(key);
    const resolved = this.deps.routing.resolveDeliveryTargetForSession(key, "Background task");
    if (!resolved) return undefined;
    // Nobody's message started it: proactive (agent/doorbell.ts).
    const target = this.deps.routing.routeProactive(key, resolved);
    const endRouted = Doorbell.isRouted(target.channel) ? this.deps.routing.beginRoutedTurn(key) : undefined;
    // Nobody sent it either: no sole sender while it runs (passSender).
    const unsentId = this.deps.scope.turnAudiences.beginUnsent(key);

    const { channel, chatId } = target;
    const stopTyping = this.deps.routing.startTurnTyping(channel, chatId, this.deps.routing.isPassiveReplyTarget(channel.name, chatId));
    let settled = false;
    // It answers no message, so it has no turn id to file its attachments under: a ref of its own, which its records carry.
    const mediaRef = randomUUID();
    const mirror = channel.name !== "web" ? this.deps.mirrorMedia : undefined;
    const bar = {
      blockPrivateMedia: () => this.deps.access.isPrivateMemoryBarred(key),
      attachmentBarred: (path: string) => this.deps.access.isAttachmentBarred(key, path),
    };
    const quoted = tagQuoter(bar);
    const sender = this.deps.delivery.createBlockSender(channel, chatId, {
      ...bar,
      ...(mirror ? { onMediaShipped: (path: string) => mirror(key, mediaRef, path) } : {}),
    });
    const transcript = createOrderedBlockTranscript((entry, at) => {
      this.deps.routing.appendAssistantRecord(key, entry, channel.name, { ...(mirror && /MEDIA:|STICKER:/i.test(entry) ? { mediaRef } : {}), said: [{ start: 0, at }] });
    });

    const stop = async () => {
      endRouted?.();
      this.deps.scope.turnAudiences.endUnsent(key, unsentId);
      try {
        await stopTyping({ clear: true });
      } catch (err) {
        log.warn({ err, key, channel: channel.name }, "Background task typing cleanup failed");
      }
    };

    return {
      onBlock: async (written, given = written, at = Date.now()) => {
        if (isAgentErrorResponse(written) || isSilentReply(written)) return;
        // Read per block: the setting can change while the session lives.
        if (groupStrictDelivery(key, config)) {
          log.info({ key }, "Background task output kept out of the chat (strict delivery: the group hears send_message only)");
          return;
        }
        const block = quoted(written);
        const slot = transcript.reserve(block, at);
        try {
          const receipt = await sender.deliver(quoted(given));
          slot.settle(deliveredEntry(block, receipt));
        } catch (err) {
          log.error({ err, key }, "Background task block delivery failed");
          slot.settle(failedDeliveryEntry(block, err));
        }
      },
      onBlockAbandoned: () => transcript.abandonOldest(),
      resolve: async (response) => {
        if (settled) return;
        settled = true;
        try {
          this.deps.maybeNudgeCompact(key);
          log.info({ channel: channel.name, session: key }, "Tomo: %s", response);
          if (isAgentErrorResponse(response)) {
            await this.deps.delivery.deliverResponse(key, channel, chatId, response);
            if (Doorbell.isRouted(channel)) this.deps.routing.appendAssistantRecord(key, formatVisibleError("reply", response), channel.name);
          }
        } catch (err) {
          log.error({ err, key }, "Background task response delivery failed");
        } finally {
          await stop();
        }
      },
      reject: async (err) => {
        if (settled) return;
        settled = true;
        try {
          // Shutdown closes the session under a running background turn: expected, not an error to page anyone about.
          if (this.deps.isStopping()) {
            log.debug({ err, key }, "Background task turn ended by shutdown");
            return;
          }
          // The owner's Stop ended it as its CLI died (P2): stopped, not failed.
          if (err instanceof StopOutlivedError) {
            log.info({ err, key }, "Background task turn ended stopped; its CLI died with the owner's Stop pending");
            return;
          }
          log.error({ err, key }, "Background task turn failed");
          if (!(err instanceof TurnInterruptedError)) {
            const noticeTarget = this.deps.ownerNoticeTarget(key, ownerT("notices")("suppressed.turn.backgroundTask"));
            const apiError = typedApiErrorOf(err);
            if (noticeTarget) this.deps.reportSuppressedError(key, noticeTarget, shortErrorMessage(err), apiError ? { apiError } : undefined);
          }
        } finally {
          await stop();
        }
      },
    };
  }

  private createTaskBackgroundRequest(key: string): TurnRequest {
    let settled = false;
    return {
      onBlock: async () => {},
      onBlockAbandoned: () => {},
      resolve: async () => {
        if (settled) return;
        settled = true;
        log.info({ session: key }, "Sub-session background turn ended");
        this.deps.subsessions()?.onBackgroundReport(key);
      },
      reject: async (err) => {
        if (settled) return;
        settled = true;
        if (err instanceof StopOutlivedError) log.info({ err, key }, "Sub-session background turn ended stopped; its CLI died with the owner's Stop pending");
        else if (!(err instanceof TurnInterruptedError)) log.error({ err, key }, "Sub-session background turn failed");
        this.deps.subsessions()?.onBackgroundTurnFailed(key);
      },
    };
  }

  /** Is the group past its daily cap (or is its spend unreadable)? */
  private overBudget(key: string): boolean {
    this.deps.sandboxReload.refresh();
    const { dailyUsd } = groupSpending(key, config);
    if (dailyUsd === undefined) return false;
    const spent = this.deps.groupBudget.spentToday(key);
    return spent === null || spent >= dailyUsd;
  }

  private ownerKeyForRawOwnerSession(sessionKey: string): string | undefined {
    const parsed = parseRawSessionKey(sessionKey);
    const owner = config.owner;
    const ownerKey = this.deps.router.ownerSessionKey();
    if (!parsed || !owner || !ownerKey) return undefined;
    if (!isOwnerHandle(owner, parsed.channelName, parsed.chatId)) return undefined;
    return this.deps.sessions.hasEverHadEntry(ownerKey) ? ownerKey : undefined;
  }

  private async processCronMessage(message: string, sessionKey: string, options: CronTurnOptions, waiting?: WaitingTurn): Promise<TurnEnd> {
    const adoptedKey = this.ownerKeyForRawOwnerSession(sessionKey);
    if (adoptedKey) {
      log.info({ from: sessionKey, to: adoptedKey }, "Background turn on a raw owner key handed to the owner session");
      const handoff = this.deps.enqueueForSession(adoptedKey, () => this.processCronMessage(message, adoptedKey, options));
      if (options.waitForHandoff) {
        return handoff.catch((err) => {
          log.error({ err, sessionKey: adoptedKey }, "Owner background turn failed in queue");
          return false;
        });
      }
      handoff.catch((err) => { log.error({ err, sessionKey: adoptedKey }, "Owner background turn failed in queue"); });
      return true;
    }
    const summonedKey = this.deps.summonedDmKeyForGroupSession(sessionKey);
    if (summonedKey) {
      const parsed = parseRawSessionKey(sessionKey)!;
      const prompt = `${message}\n${buildSummonReminder([rawSessionKey(parsed.channelName, parsed.chatId)])}`;
      log.info({ from: sessionKey, to: summonedKey }, "Group background turn handed to active summoned session");
      // The turn runs on the owner's key with the group's prompt and audience.
      // No direct delivery (group output goes through the send path the
      // reminder names) and never an owner memory job. The group is registered
      // so session-scoped tools stay group-scoped; "dm" is dropped, not unioned
      // (an owner request into a group is group-facing), and another group's
      // audience is kept so the union fails closed.
      const handoff = this.enqueueCronTurn(summonedKey, prompt, {
        ...options,
        deliveryTarget: undefined,
        memoryOrigin: undefined,
        audiences: [...new Set([
          ...(options.audiences ?? []).filter((a) => a !== "dm"),
          rawSessionKey(parsed.channelName, parsed.chatId),
        ])],
      });
      if (options.waitForHandoff) {
        return handoff.catch((err) => {
          log.error({ err, sessionKey: summonedKey }, "Summoned group background turn failed in queue");
          return false;
        });
      }
      handoff.catch((err) => {
        log.error({ err, sessionKey: summonedKey }, "Summoned group background turn failed in queue");
      });
      return true;
    }

    const key = sessionKey;
    const run = async (): Promise<TurnEnd> => {
      const groups = (options.audiences ?? []).filter((a) => isGroupSessionKey(a));
      if (groups.length > 0) {
        return this.runGroupBackgroundTurn(key, this.cronBackgroundTurn(message, options), {
          run: async (again) => (options.whileWaiting?.claim() === false ? false : this.processCronMessage(message, key, options, again)),
          ...(options.jobId ? { scheduled: {
            waiting: () => options.whileWaiting?.release(),
            givenUp: () => { if (options.whileWaiting?.claim()) options.onStopped?.(); },
          } } : {}),
          ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
        }, waiting, (hooks) => this.runCronTurn(message, key, options, hooks));
      }
      return this.runCronTurn(message, key, options);
    };
    // The owner asked for this turn (a compact from the web UI): never held.
    if (options.whenContextFull === "run") return run();
    let late = false;
    return this.deps.contextBlock.through(key, {
      late: () => late,
      kind: cronTurnKind(message, options),
      category: options.jobId || options.usageSource === "delegate" ? "other" : "systemNotice",
      kept: options.jobId !== undefined || waiting?.rowId !== undefined,
      ...(options.whenContextFull === "skip" ? { whenBlocked: "skip" as const } : {}),
      // A scheduled job waits as one does for a busy session: due again on disk, claimed again when it runs.
      onHeld: () => options.whileWaiting?.release(),
      onShutdown: () => options.onShutdown?.("refused"),
    }, async (held) => (held && options.whileWaiting?.claim({ skipIfStale: true, onLate: () => { late = true; } }) === false ? false : run()));
  }

  private cronBackgroundTurn(message: string, options: CronTurnOptions): BackgroundTurn {
    return {
      via: "cron",
      prompt: message,
      audiences: options.audiences ?? [],
      what: `${options.usageSource === "delegate" ? "a delegated request" : options.jobName ? `the scheduled job "${options.jobName}"` : "a background turn"}: ${triggerSnippet(message) ?? "no text"}`,
      ...(options.usageSource ? { usageSource: options.usageSource } : {}),
      ...(options.showTyping !== undefined ? { showTyping: options.showTyping } : {}),
      ...(options.suppressDelivery !== undefined ? { suppressDelivery: options.suppressDelivery } : {}),
      ...(options.deliveryTarget ? { deliveryTarget: options.deliveryTarget } : {}),
    };
  }

  private enqueueCronTurn(key: string, message: string, options: CronTurnOptions): Promise<TurnEnd> {
    const onOwnerSession = isDmSessionKey(key) && (options.audiences?.some((a) => isGroupSessionKey(a)) ?? false);
    if (options.jobId && (onOwnerSession || isGroupSessionKey(key))) {
      options.whileWaiting?.release();
      return this.deps.enqueueForSession(key, async () => (options.whileWaiting?.claim() === false ? false : this.processCronMessage(message, key, options)));
    }
    if (!onOwnerSession) return this.deps.enqueueForSession(key, () => this.processCronMessage(message, key, options));
    const rowId = this.deps.deferredTurns.reserve(key, this.cronBackgroundTurn(message, options));
    return this.deps.enqueueForSession(key, () => this.processCronMessage(message, key, options, rowId !== undefined ? { rowId } : undefined));
  }

  private async runGroupBackgroundTurn(
    key: string,
    turn: BackgroundTurn,
    live: Pick<DeferredBackground, "run" | "scheduled"> & { onShutdown?: (kind: ShutdownTurnEnd) => void },
    waiting: WaitingTurn | undefined,
    run: (hooks: Required<Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">>) => Promise<boolean>,
  ): Promise<TurnEnd> {
    const rowId = live.scheduled ? undefined : waiting?.rowId ?? this.deps.deferredTurns.reserve(key, turn);
    const defer = (refused: boolean): TurnEnd => {
      let settle!: (ok: boolean) => void;
      const deferred = new Promise<boolean>((resolve) => { settle = resolve; });
      this.deps.deferredTurns.add(key, {
        kind: "background",
        turn,
        settle,
        since: waiting?.since ?? this.deps.deferredTurns.place(),
        ...(rowId !== undefined ? { rowId } : {}),
        ...(live.run ? { run: live.run } : {}),
        ...(live.scheduled ? { scheduled: live.scheduled } : {}),
        ...(live.onShutdown ? { onShutdown: () => live.onShutdown?.("refused") } : {}),
      }, refused);
      return { deferred };
    };
    if (this.deps.deferredTurns.mustWait(key, waiting?.since)) return defer(false);
    let refused = false;
    let notStarted = false;
    const ok = await run({
      onSharedPromptUnavailable: () => { refused = true; },
      onPromptHandedOff: () => this.deps.deferredTurns.ran(key, rowId),
      onShutdown: (kind) => {
        if (kind === "refused") notStarted = true;
        live.onShutdown?.(kind);
      },
    });
    if (refused) return defer(true);
    if (!notStarted) this.deps.deferredTurns.drop(rowId);
    return ok;
  }

  private async runCronTurn(
    message: string,
    key: string,
    options: CronTurnOptions,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
  ): Promise<boolean> {
    const sessionKey = key;
    if (options.dropIf?.()) {
      log.info({ sessionKey }, "Background turn dropped at run time (its prompt no longer fits the session)");
      return false;
    }
    const resolved = options.deliveryTarget
      ? this.deps.routing.channelDeliveryTarget(options.deliveryTarget, sessionKey, "Cron")
      : this.deps.routing.resolveDeliveryTargetForSession(sessionKey, "Cron");
    if (!resolved) return false;
    const delivery = !options.deliveryTarget && !(options.audiences ?? []).some((a) => isGroupSessionKey(a))
      ? this.deps.routing.routeProactive(sessionKey, resolved)
      : resolved;
    const { channel: deliveryChannel, chatId: deliveryChatId } = delivery;

    log.info({ channel: deliveryChannel.name, sender: "cron" }, message);

    // A strict-delivery group's own session speaks through send_message alone,
    // in a scheduled job, a delegate or a restated reply as in a message's turn.
    const suppressDelivery = options.suppressDelivery === true || groupStrictDelivery(key, config);
    const prompt = suppressDelivery ? withUndeliveredReplyNote(message) : message;
    const suppressErrorDelivery = isGroupSessionKey(key) || options.suppressDelivery === true;
    const sends = suppressDelivery ? options.unsentText?.watch() : undefined;
    let unsent: string | undefined;

    const turnId = options.audiences ? this.deps.scope.turnAudiences.begin(key, options.audiences) : undefined;
    if (turnId !== undefined) options.onTurnBegin?.(turnId);
    const endRouted = Doorbell.isRouted(deliveryChannel) ? this.deps.routing.beginRoutedTurn(key) : undefined;
    const memoryRunId = options.memoryOrigin ? this.deps.scope.turnAudiences.beginMemoryRun(key, options.memoryOrigin) : undefined;
    try {
      return turnRan(await this.deps.turnRunner.runTurn({
        key,
        source: "cron",
        usage: {
          ...(options.jobId
            ? { source: "cron" as const, jobId: options.jobId, ...(options.jobName ? { jobName: options.jobName } : {}) }
            : { source: options.usageSource ?? "system" }),
          ...(triggerSnippet(message) ? { trigger: triggerSnippet(message) } : {}),
        },
        ...(options.restate ? { restate: true } : {}),
        ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
        ...(options.onEmpty ? { onEmpty: options.onEmpty } : {}),
        ...(options.onStopped ? { onStopped: options.onStopped } : {}),
        prompt,
        stampChannelName: Doorbell.underlying(delivery).channel.name,
        ...(options.showTyping === false ? {} : {
          typing: {
            channel: deliveryChannel,
            chatId: deliveryChatId,
            passiveListen: this.deps.routing.isPassiveReplyTarget(deliveryChannel.name, deliveryChatId),
          },
        }),
        delivery: {
          kind: "send",
          channel: deliveryChannel,
          chatId: deliveryChatId,
          suppressDelivery,
          suppressedLog: "Cron output suppressed from chat delivery",
          ...(sends ? { onSuppressedResponse: (text: string) => { unsent = text; } } : {}),
        },
        silentMatcher: isSilentReply,
        ...(groupHooks ?? {}),
        silentLog: "Cron completed silently (no reply sent)",
        transcript: "on-delivery",
        errors: {
          visibleError: "cron",
          response: suppressErrorDelivery ? "note-only" : "deliver",
          responseSuppressedLog: "Cron error suppressed from chat delivery",
          thrown: suppressErrorDelivery ? "note-only" : "deliver",
          thrownSuppressedLog: "Thrown cron error suppressed from chat delivery",
          thrownLogMessage: "Cron message handling failed",
          ...(suppressErrorDelivery
            ? {
              ownerNotice: this.deps.ownerNoticeTarget(
                key,
                options.jobName ? ownerT("notices")("suppressed.turn.cronJob", { name: options.jobName }) : ownerT("notices")("suppressed.turn.background"),
                options.audiences?.find((a) => isGroupSessionKey(a)),
              ),
            }
            : {}),
        },
      }));
    } finally {
      if (turnId !== undefined) this.deps.scope.turnAudiences.end(key, turnId);
      if (memoryRunId !== undefined) this.deps.scope.turnAudiences.endMemoryRun(key, memoryRunId);
      endRouted?.();
      if (sends?.stop().leftUnsaid && unsent !== undefined) options.unsentText?.report(unsent);
    }
  }

  private async runContinuity(
    prompt: string,
    key: string,
    audiences: string[] | undefined,
    turnKind: OwnerText,
    usageSource: UsageSource,
    taskId: string | undefined,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
    onUsageLimit?: UsageLimitHook,
  ): Promise<boolean> {
    const turnId = audiences ? this.deps.scope.turnAudiences.begin(key, audiences) : undefined;
    // A heartbeat is nobody's message; every other continuity turn relays one or answers for one.
    const unsentRunId = usageSource === "heartbeat" ? this.deps.scope.turnAudiences.beginMemoryRun(key, UNSENT_ORIGIN) : undefined;
    try {
      const groupKey = audiences?.find((a) => isGroupSessionKey(a));
      return await this.runContinuityTurn(prompt, key, turnKind, usageSource, groupKey, taskId, groupHooks, onUsageLimit);
    } finally {
      if (unsentRunId !== undefined) this.deps.scope.turnAudiences.endMemoryRun(key, unsentRunId);
      if (turnId !== undefined) this.deps.scope.turnAudiences.end(key, turnId);
    }
  }

  /**
   * A background turn on a space (a note woke it: a message from the main
   * conversation to a project, a task's report or question, a restart): a
   * space has no chat, so what the turn ends on is recorded on its page, as a
   * scheduled job's reply there is. Whether a phone rings is the page's rule
   * (SpaceFeed: not during a quiet turn). Words the turn already put on the
   * page itself (a tool call) are not recorded a second time.
   */
  private async runOnSpacePage(
    prompt: string, key: string, page: { channel: Channel; chatId: string }, turnKind: OwnerText,
    usageSource: UsageSource, taskId: string | undefined, onUsageLimit: UsageLimitHook | undefined,
  ): Promise<boolean> {
    const since = Date.now();
    return turnRan(await this.deps.turnRunner.runTurn({
      key,
      source: "continuity",
      usage: { source: usageSource, ...(taskId ? { taskId } : {}), ...(triggerSnippet(prompt) ? { trigger: triggerSnippet(prompt) } : {}) },
      prompt: appendToTomoEventBody(prompt, SPACE_PAGE_REPLY_NOTE),
      stampChannelName: page.channel.name,
      delivery: { kind: "send", channel: page.channel, chatId: page.chatId },
      silentMatcher: (text) => isSilentReply(text) || this.deps.routing.saidOnSpacePage(key, text, since),
      silentLog: "A space's woken turn ended with nothing to add to its page",
      transcript: "on-delivery",
      errors: {
        visibleError: "continuity",
        response: "note-only",
        responseSuppressedLog: "A space's woken turn returned an agent error response",
        ...(onUsageLimit ? { onUsageLimit } : {}),
        thrown: "ignore",
        thrownLogMessage: "A space's woken turn failed",
        ownerNotice: this.deps.ownerNoticeTarget(key, turnKind),
      },
    }));
  }

  private async runContinuityTurn(
    prompt: string,
    key: string,
    turnKind: OwnerText,
    usageSource: UsageSource,
    noticeGroupKey?: string,
    taskId?: string,
    groupHooks?: Pick<TurnSpec, "onSharedPromptUnavailable" | "onPromptHandedOff" | "onShutdown">,
    onUsageLimit?: UsageLimitHook,
  ): Promise<boolean> {
    // A space has no chat: its page is where it speaks, in a turn a note woke it for as in any other.
    // Not a look at what the owner wrote to a task (a mirror wake): they wrote it themselves a moment ago, and nothing needs saying back.
    const page = isSpaceSessionKey(key) && parseTomoEvent(prompt)?.type !== "subsession-activity" ? this.deps.routing.resolveDeliveryTargetForSession(key, "Task relay") : undefined;
    if (page) return this.runOnSpacePage(prompt, key, page, turnKind, usageSource, taskId, onUsageLimit);
    const sends = watchSendAttempts(key);
    let unsent: string | undefined;
    try {
      return turnRan(await this.deps.turnRunner.runTurn({
        key,
        source: "continuity",
        // The trigger is what the producer wrote, not the harness note after it.
        usage: { source: usageSource, ...(taskId ? { taskId } : {}), ...(triggerSnippet(prompt) ? { trigger: triggerSnippet(prompt) } : {}) },
        prompt: withUndeliveredReplyNote(prompt),
        ...(groupHooks ?? {}),
        // Suppressed by the harness, not left to a trailing NO_REPLY: blocks are
        // delivered as they complete, so narration before the tool call would
        // already be on the owner's phone. The target is still resolved for the
        // error policy and send_message.
        delivery: {
          kind: "deferred-send",
          suppressDelivery: true,
          suppressedLog: "Continuity output suppressed from chat delivery (heartbeats speak via send_message)",
          onSuppressedResponse: (text) => { unsent = text; },
          resolveTarget: () => {
            const replyTarget = this.deps.router.sessionReplyTarget(key);
            if (!replyTarget) return undefined;
            const channel = this.deps.getChannel(replyTarget.channelName);
            return channel ? { channel, chatId: replyTarget.chatId } : undefined;
          },
        },
        silentMatcher: isSilentReply,
        transcript: "on-delivery",
        errors: {
          visibleError: "continuity",
          response: "note-only",
          responseSuppressedLog: "Continuity returned an agent error response",
          ...(onUsageLimit ? { onUsageLimit } : {}),
          thrown: "ignore",
          thrownLogMessage: "Continuity heartbeat failed",
          ownerNotice: this.deps.ownerNoticeTarget(key, turnKind, noticeGroupKey),
        },
      }));
    } finally {
      const sent = sends.stop();
      if (!sent && unsent !== undefined && unsent.trim().length >= UNDELIVERED_TEXT_WARN_CHARS) {
        log.warn({ sessionKey: key, usageSource, chars: unsent.trim().length },
          "Silent turn ended with reply text and no send_message call: that text reached no one");
      }
    }
  }
}

/**
 * Reply text at least this long, in a turn whose text is delivered nowhere and
 * that called no send_message, is logged as a warning: most likely a message
 * meant for someone, written as plain text. Only logged, never forwarded.
 */
export const UNDELIVERED_TEXT_WARN_CHARS = 200;

/** Last line of the event a space is woken with: where its reply goes, since no message of the owner's is being answered. */
const SPACE_PAGE_REPLY_NOTE = "What you write as your reply goes on this conversation's page, where the owner reads it. If nothing needs saying there, end with NO_REPLY.";
