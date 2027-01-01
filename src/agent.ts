import type { DueRollupOutcome } from "./agent/context-nudge.js";
import { ownerT, type OwnerText } from "./i18n/index.js";
import type { Channel } from "./channels/types.js";
import type { CompactReservation } from "./lcm/background-gate.js";
import { config, RESTART_REASON_FILE } from "./config.js";
import { storeRecallSource } from "./mcp/recall-tools.js";
import { isDmSessionKey, isSpaceSessionKey } from "./sessions/keys.js";
import type { SessionMessage } from "./sessions/types.js";
import type { StopOutcome } from "./runtime/session.js";
import type { WebSpaceAccess, WebSubsessionAccess } from "./channels/web.js";
import type { WebQuestionAccess } from "./channels/web-decisions.js";
import type { VoiceReplier } from "./voice/reply.js";
import { DOORBELL_SHUTDOWN_TIMEOUT_MS } from "./agent/doorbell.js";
import { mcpConnectionStatusPath, seenMcpServerNames } from "./mcp/connection-status-file.js";
import { log } from "./logger.js";
import { ClaudeDownload } from "./agent/claude-download.js";
import { startChannels } from "./agent/channel-starter.js";
import { heldDroppedNotice } from "./agent/force-compactor.js";
import type { HeartbeatCarry } from "./agent/background-turns.js";
import type { ChannelHealth } from "./startup-report.js";
import type { InboxRecord } from "./agent/durable-inbox.js";
import type { ReplayOutcome } from "./agent/inbound-replay.js";
import { boundCommandHandoff, isDetachableCommand } from "./agent/command-handoff.js";
import type { TaskBoard } from "./web/tasks.js";
import { describeSessionModel, forgetSessionSettings, switchSessionModel, type ModelSwitchOutcome } from "./agent/model-switch.js";
import { formatTomoEvent, isMemoryCheckNote, markOwnerAudience, markOwnerPrivate, neutralizeTomoEventTags } from "./tomo-event.js";
import { consumeRestartReasonFile } from "./restart-reason.js";
import type { WatchSessionInfo } from "./watch/protocol.js";
import type { CronTurnOptions } from "./agent/agent-turn-types.js";
import { buildAgentParts, type AgentParts, type AgentState } from "./agent/agent-parts.js";
import { channelFaultText, logOwnerNotices, warnIfChannelHasNoOwner } from "./agent/startup-notices.js";
import { interruptedWebRequestsNote, recordedWebRequests } from "./agent/web-requests.js";
import { removeSchedulesOfDeletedSpaces, spaceService } from "./spaces/service.js";
import { createTaskCronLink } from "./agent/subsessions/cron-link.js";
import type { SubsessionService } from "./agent/subsessions/service.js";
import {
  ACP_SHUTDOWN_TIMEOUT_MS, CHANNEL_QUIESCE_TIMEOUT_MS, CHANNEL_TEARDOWN_TIMEOUT_MS, MCP_SWEEP_SHUTDOWN_TIMEOUT_MS,
  OPENCODE_SHUTDOWN_TIMEOUT_MS, REWIND_SHUTDOWN_TIMEOUT_MS, USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS, boundedShutdownStep,
} from "./agent/shutdown-step.js";
import { isSilentReply } from "./agent/text-utils.js";
import { onOwnerInstructionsUntellable, ownerInstructionsNow } from "./agent/owner-instructions.js";
import { homedir } from "node:os";
import { groupToolsNotice } from "./agent/group-tools-notice.js";
import { watchShelfOrigins } from "./agent/shelf-origins.js";
import { watchBus } from "./watch/bus.js";

/** How long a deleted space's running turn has to end at the soft stop before its session is closed under it. */
const SPACE_STOP_TIMEOUT_MS = 10_000;

export class Agent {
  private readonly state: AgentState = { channels: [], stopping: false, voiceReplier: undefined, taskSource: undefined };
  private readonly parts: AgentParts = buildAgentParts(this.state);
  /** Turns wait while the Claude Code program is downloaded: never with the SDK's own package installed. */
  private readonly claudeDownload = new ClaudeDownload({
    sessionQueue: this.parts.sessionQueue,
    needsClaude: (key) => !this.parts.runtime.providerModels.sessionOn(key),
    ownerKey: () => this.parts.router.ownerSessionKey(),
    notifyOwner: (text) => this.notifyOwner(text),
  });
  /** Ends the watch over who makes the Shelf's files (agent/shelf-origins.ts). */
  private readonly detachShelfOrigins = watchShelfOrigins(watchBus, {
    workspaceDir: config.workspaceDir, parentOf: (id) => this.parts.subsessions?.get(id)?.parentKey,
  });
  private channelHealthListener: ((channel: string, health: ChannelHealth) => void) | undefined;

  /** The web's group permissions page (agent/group-policy-web.ts). */
  readonly groupPolicyPage = this.parts.groupPolicyPage;
  /** The web Study's Settings (settings/web-settings.ts). */
  readonly webSettings = this.parts.webSettings;
  /** The owner's spaces (src/spaces/): their titles and instructions. */
  readonly spaces = this.parts.spaces;
  /** What the owner did by hand in the app, for their session's next turn (src/owner-actions/). */
  readonly ownerActions = this.parts.ownerActions;
  /** The web Study's MCP view and actions. */
  readonly mcpWeb = this.parts.mcpWeb;
  /** Null unless `credentialBroker.enabled`. Read by the internal MCP server. */
  readonly credentialBroker = this.parts.credentialBroker;
  /** Notifications to Tomo for iOS; the web channel registers phones and reports presence with it. */
  readonly push = this.parts.push;
  /** `request_permission`: a sandboxed group asks the owner for a path. Read by the internal MCP server. */
  readonly permissionBroker = this.parts.permissionBroker;
  /** `browser_takeover`: the owner operates one ego tab from the web UI. Read by the internal MCP server and the web channel. */
  readonly browserTakeover = this.parts.browserTakeover;
  /** Sub-sessions (long tasks in their own `task:` sessions); undefined while `subsessions.enabled` is off. */
  get subsessions(): SubsessionService | undefined {
    return this.parts.subsessionWiring.service;
  }
  /** What Tomo's own tools are built from (mcp/internal-server.ts). */
  readonly toolPorts = this.parts.toolPorts;

  /** Does the key's live session have background work a compact reload would cut? */
  hasBackgroundWork(sessionKey: string): boolean {
    return this.parts.liveSessionManager.hasBackgroundWork(sessionKey);
  }

  /** Would an automated turn sent to the key now be held, its context full and not compacted (agent/context-block.ts)? */
  isContextBlocked(sessionKey: string): boolean {
    return this.parts.contextBlock.wouldHold(sessionKey);
  }

  /** Give /tasks the web Tasks panel's board, so the chat list and the panel share one state. */
  setTaskSource(source: Pick<TaskBoard, "listFor">): void {
    this.state.taskSource = source;
  }

  /** Hear each channel's start result (up, down and why). Set before start(). */
  setChannelHealthListener(listener: (channel: string, health: ChannelHealth) => void): void {
    this.channelHealthListener = listener;
  }

  addChannel(channel: Channel): void {
    warnIfChannelHasNoOwner(this.parts.router, channel.name);
    channel.onOwnMessageObserved?.((chatId, id, text) => this.permissionBroker.observePrompt(channel.name, chatId, id, text));
    channel.onMessage((msg) => this.parts.inboundDispatcher.enqueueMessage(channel, msg));
    // The ingress allowlist, offered early so the channel can skip downloading
    // what enqueueMessage will drop. Advisory: the channel still dispatches,
    // and enqueueMessage's decision is the one that counts.
    channel.onAdmission?.((chatId) => this.parts.router.isAllowed(channel.name, chatId));
    // A channel fault the channel cannot fix itself goes to the owner's DM.
    channel.onOwnerNotice?.(async (notice) => {
      const text = channelFaultText(notice);
      const told = await this.notifyOwner(text).catch((err: unknown) => {
        log.warn({ err, channel: channel.name, notice: notice.kind }, "Could not tell the owner about a channel fault");
        return false;
      });
      if (told) return true;
      // A skipped message must not go unsaid: their session hears of it, and keeps it across a restart.
      if (notice.kind !== "imsgMessageSkipped") return false;
      const owner = this.parts.router.ownerSessionKey();
      // No owner set up: there is nobody to tell, so nothing to wait for.
      return owner === undefined || this.parts.pendingNotesQueue.queueNote(owner, markOwnerAudience(formatTomoEvent("skipped-message", `The owner could not be reached with this; pass it on: ${neutralizeTomoEventTags(text)}`)));
    });
    channel.onCommand((cmd, chatId, senderName, args, senderId) => {
      const run = this.parts.commands.handle(channel, cmd, chatId, senderName, args, senderId);
      // A command waiting on something outside Tomo (/login) holds the
      // channel's inbound queue for a bounded time only.
      return isDetachableCommand(cmd) ? boundCommandHandoff(run, { command: cmd, channel: channel.name }) : run;
    });
    this.state.channels.push(channel);
  }

  /** Which of these browser requests reached the owner session's transcript (agent/web-requests.ts). */
  recordedWebRequests(requestIds: string[], chatId: string): Set<string> {
    return recordedWebRequests(this.parts.router, this.parts.sessions, requestIds, chatId);
  }

  /**
   * Browser messages the previous run accepted and never finished (web
   * request journal). They are not re-run (one may already have been handed
   * to the model and partly acted on): the owner's session is told once, on
   * its next turn, and the browser shows them as interrupted.
   * True once the note is durably queued.
   */
  noteInterruptedWebRequests(items: Array<{ timestamp: number; text?: string }>, chatId: string): boolean {
    if (items.length === 0) return true;
    // A space that cannot be found now is not told this run; it is kept for the next.
    // Neither is a chat that is neither the DM nor a space (a damaged journal line).
    if (!this.parts.router.isAllowed("web", chatId)) return false;
    const key = this.parts.router.resolve("web", chatId, false).sessionKey;
    // It quotes the owner's browser messages: never for a summoned group's turn on their session.
    const note = interruptedWebRequestsNote(items);
    return this.parts.pendingNotesQueue.queueNote(key, isDmSessionKey(key) ? markOwnerAudience(note) : note);
  }

  /**
   * Daemon start: log the owner notices once (multi-identity pick, legacy
   * adoption, no owner, ignored allowlist DM entries), adopt a legacy
   * per-channel owner session if one is due, and make sure the owner's `dm:`
   * session entry exists, so every channel added later binds to that one
   * session. Writes nothing for an install whose owner session is linked.
   */
  prepareOwner(): void {
    logOwnerNotices();
    this.parts.ownerAdoption.finishInterruptedAdoption();
    const key = this.parts.router.prepareOwnerSession();
    if (key) log.info({ sessionKey: key }, "Owner session ready");
  }

  /** Active sessions as [sessionKey, sdkSessionId] pairs (RollupRunner etc). */
  listActiveSessions(): [string, string][] {
    return this.parts.sessions.listSdkSessionIds();
  }

  /** Is a group summoned into this dm: session right now? (The rollup runner defers on it.) */
  hasActiveSummonInto(sessionKey: string): boolean {
    return this.parts.router.hasActiveSummonInto(sessionKey);
  }

  /**
   * The owner asked for a compact of their own session from the web UI (see
   * ContextNudger.requestCompact). `sessionKey` is the owner conversation the
   * web shows (its catalog rule, possibly a legacy key), chosen by the caller.
   */
  requestOwnerCompact(sessionKey: string, onSettled?: (outcome: "done" | "unverified" | "failed") => void): "queued" | "already_requested" | "no_owner" {
    if (!config.owner) return "no_owner";
    return this.parts.contextNudger.requestCompact(sessionKey, onSettled);
  }

  /** What a context nudge on the owner's DM tries first (ContextNudger.dueDailyRollup). */
  setDueDailyRollup(run: (sessionKey: string) => Promise<DueRollupOutcome>): void {
    this.parts.contextNudger.dueDailyRollup = run;
  }

  /** A browser just read the sub-sessions. */
  subsessionsViewed(): void { this.parts.subsessionWiring.viewed(); }
  /** Be told whenever the sub-session table changes; returns the unsubscribe. */
  onSubsessionsChanged(listener: () => void): () => void {
    return this.parts.subsessionWiring.onChanged(listener);
  }

  webSubsessions(): WebSubsessionAccess | undefined {
    return this.parts.subsessionWiring.webSubsessions();
  }

  /** The owner's questions with options for the web (agent/owner-questions.ts). */
  webQuestions(): WebQuestionAccess {
    const { ownerQuestions, inboundDispatcher } = this.parts;
    return {
      views: (ids) => ownerQuestions.views(ids),
      choose: (channel, message, id, option) => inboundDispatcher.chooseOption(channel, message, id, option),
      pickedBy: (requestId) => ownerQuestions.pickedBy(requestId),
      notArrived: (request) => ownerQuestions.notArrived(request),
      reopenUnread: (requests) => ownerQuestions.reopenUnread(requests),
      onChange: (listener) => ownerQuestions.onChange(listener),
    };
  }

  /** The owner's spaces for the web (src/spaces/service.ts). */
  webSpaces(): WebSpaceAccess {
    return spaceService({ store: this.spaces, retireSession: (key) => this.parts.liveSessionManager.retirePrompt(key),
      stopSession: (key) => { void this.parts.liveSessionManager.stopTurnsForGood(key, SPACE_STOP_TIMEOUT_MS).catch((err: unknown) => log.warn({ err, key }, "Could not stop a deleted space's turn")); },
      forgetSettings: (key) => forgetSessionSettings(this.parts.modelOverrides, key),
      tasksHeld: (key) => this.parts.subsessions?.heldBy(key) ?? { open: 0, needsOwner: 0 },
      removeSchedules: (key) => createTaskCronLink(config.dbPath).removeAll(key) });
  }

  /** How replies are spoken (src/voice/reply.ts); unset: no voice replies. */
  setVoiceReplier(replier: VoiceReplier): void {
    this.state.voiceReplier = replier;
  }

  /**
   * How the sub-session quota gate takes a fresh usage read when its samples
   * are stale (see QuotaGateReader). Set once by the daemon's start.
   */
  setQuotaRefresh(refresh: () => Promise<unknown>): void {
    this.parts.quotaGate.setRefresh(refresh);
  }

  /** The web Study's view of a session key's model. Never creates a session. */
  webModelView(sessionKey: string): ReturnType<typeof describeSessionModel> {
    return describeSessionModel(this.parts.modelOverrides, sessionKey, this.parts.liveSessionManager.hasTurnInFlight(sessionKey), this.parts.runtime.providerModels.listed(sessionKey));
  }

  /**
   * The owner switched a session's model from the web: the same shared
   * switch as `/model` (validation, config.json, live-session restart), but
   * refused while a turn is in flight and when the model is no longer the
   * one the owner reviewed (`from`). `model` null: follow the default. The
   * caller decides which key may be switched (the owner's conversation and
   * spaces only).
   */
  switchModelFromWeb(sessionKey: string, model: string | null, from: string): ModelSwitchOutcome {
    const outcome = switchSessionModel({
      modelOverrides: this.parts.modelOverrides,
      closeToResume: (key) => this.parts.liveSessionManager.closeToResume(key),
      hasTurnInFlight: (key) => this.parts.liveSessionManager.hasTurnInFlight(key),
      providerModels: this.parts.runtime.providerModels,
    }, sessionKey, model, { expectedCurrent: from, unchangedIsNoop: true, keepsChoice: isSpaceSessionKey(sessionKey) });
    if (outcome.ok && outcome.changed) log.info({ sessionKey, model: outcome.model, previous: outcome.previous }, "Model switched from the web UI");
    else if (!outcome.ok) log.info({ sessionKey, reason: outcome.reason }, "Model switch from the web UI refused");
    return outcome;
  }

  async handleCronMessage(message: string, sessionKey: string, options: CronTurnOptions = {}): Promise<boolean> {
    return this.parts.backgroundTurns.handleCronMessage(message, sessionKey, options);
  }

  /** `carry`: what this heartbeat says once, kept if a newer one runs in its place (BackgroundTurns.handleContinuity). */
  async handleContinuity(prompt: string, opts?: { carry?: HeartbeatCarry }): Promise<void> {
    return this.parts.backgroundTurns.handleContinuity(prompt, { ...opts, skip: (key) => this.claudeDownload.holds(key) });
  }

  /** Recall over a session's transcript and the group chats, from the daemon's session store (the memory check). */
  recallSource(sessionKey: string): ReturnType<typeof storeRecallSource> {
    return storeRecallSource(this.parts.sessions, sessionKey);
  }

  /**
   * Queue the memory check's urgent note for the owner's DM with `also` in the
   * same write (both or neither), held for the owner's own full-prompt turn
   * (markOwnerPrivate). False without an owner or when nothing committed.
   */
  queueMemoryCheckNoteWith(body: string, also: () => void): boolean {
    const owner = this.parts.router.ownerSessionKey();
    if (!owner || !body) return false;
    return this.parts.pendingNotesQueue.queueNoteWith(owner, markOwnerPrivate(formatTomoEvent("memory-check", body, { name: "urgent" })), also);
  }

  /** Is a memory check note queued for the owner's DM, on disk, and not yet taken by a turn? */
  hasQueuedMemoryCheckNote(): boolean {
    const owner = this.parts.router.ownerSessionKey();
    if (!owner) return false;
    return this.parts.pendingNotesQueue.hasQueuedDurableNote(owner, isMemoryCheckNote);
  }

  /** Read-only: a background shell's full command, by its tool_use id (web task view). */
  readToolCommand(sessionKey: string, toolUseId: string): string | undefined {
    return this.parts.liveSessionManager.toolCommand(sessionKey, toolUseId);
  }

  /** Is `memory/private/` closed to the session's turn in flight (SessionAccess.isPrivateMemoryBarred)? */
  isPrivateMemoryBarred(sessionKey: string): boolean {
    return this.parts.sessionAccess.isPrivateMemoryBarred(sessionKey);
  }

  /** Stop the session's running turn at the owner's request (web Stop). */
  stopTurn(sessionKey: string): Promise<StopOutcome> {
    return this.parts.liveSessionManager.stopTurn(sessionKey);
  }

  /** Stop one running task at the owner's request (web task view). False when it could not be asked. */
  stopTask(sessionKey: string, taskId: string): Promise<boolean> {
    return this.parts.liveSessionManager.stopTask(sessionKey, taskId);
  }

  /** Move a foreground task to the background at the owner's request (web task view). */
  backgroundTask(sessionKey: string, toolUseId: string): Promise<boolean> {
    return this.parts.liveSessionManager.backgroundTask(sessionKey, toolUseId);
  }

  /** Read-only: a shell/Monitor task's output tail (web task view). */
  readTaskOutput(sessionKey: string, taskId: string): Promise<{ output: string; size: number } | undefined> {
    return this.parts.liveSessionManager.taskOutput(sessionKey, taskId);
  }

  /** The key's last recorded context usage (tokens), if the registry has one. */
  contextUsageOf(sessionKey: string): { used: number; max: number } | undefined {
    const stats = this.parts.sessions.getEntry(sessionKey)?.stats;
    return stats && stats.contextMax > 0 ? { used: stats.contextUsed, max: stats.contextMax } : undefined;
  }

  /**
   * Approve-and-mark a compact of the session behind `sdkSessionId` (the
   * rollup gate; see agent/compact-reservations.ts). A session id no key in
   * this daemon knows has no live session to reload: approved without a mark.
   */
  reserveCompactForSdkSession(sdkSessionId: string): CompactReservation {
    const key = this.parts.liveSessionManager.keyForSdkSession(sdkSessionId)
      ?? this.listActiveSessions().find(([, sid]) => sid === sdkSessionId)?.[0];
    if (!key) return { ok: true, key: null, reservationId: null };
    return this.parts.liveSessionManager.reserveCompact(key, sdkSessionId);
  }

  /** The approved rewrite is over (succeeded, failed, or its client went away). */
  finishCompact(reservation: CompactReservation): void {
    this.parts.liveSessionManager.finishCompact(reservation);
  }

  /** Channel + per-session vitals snapshot for the watch server. */
  watchOverview(): { channels: string[]; sessions: WatchSessionInfo[] } {
    return {
      channels: this.state.channels.map((ch) => ch.name),
      sessions: this.parts.sessions.listActiveEntries().map((e) => ({
        key: e.channelKey,
        ...(e.chatTitle ? { chatTitle: e.chatTitle } : {}),
        lastActiveAt: e.lastActiveAt,
        contextUsed: e.stats?.contextUsed ?? 0,
        contextMax: e.stats?.contextMax ?? 0,
        totalCostUsd: e.stats?.totalCostUsd ?? 0,
        totalQueries: e.stats?.totalQueries ?? 0,
      })),
    };
  }

  /**
   * Route a chat message typed in the `tomo watch` TUI into the owner's dm
   * session. Returns once the turn is queued: the reply reaches the TUI as a
   * transcript event (and the dm channel like any other reply), so callers
   * don't wait out a multi-minute turn for an ack.
   */
  async handleWatchChat(text: string): Promise<void> {
    const key = this.parts.router.ownerSessionKey();
    if (!key) throw new Error("No dm session yet — message Tomo from a connected channel first");
    const delivery = this.parts.deliveryRouting.resolveDeliveryTargetForSession(key, "Watch chat");
    if (!delivery) throw new Error("No delivery target for the dm session");
    const { channel, chatId } = delivery;
    const record: SessionMessage = { role: "user", content: text, channel: "terminal", timestamp: Date.now() };
    this.parts.sessions.append(key, record);

    // Typed in the terminal, with no channel sender to name: no sole sender while it runs (passSender).
    this.parts.sessionQueue.enqueue(key, async () => {
      const id = this.parts.turnScope.turnAudiences.beginUnsent(key);
      try {
        return await this.parts.turnRunner.runTurn({
          key,
          source: "user",
          prompt: text,
          ...(record.seq !== undefined ? { transcriptSeqs: [record.seq] } : {}),
          stampChannelName: "terminal",
          delivery: { kind: "send", channel, chatId },
          silentMatcher: isSilentReply,
          silentLog: "Watch chat completed silently (no reply sent)",
          transcript: "on-delivery",
          errors: { visibleError: "reply", response: "deliver", thrown: "deliver", thrownLogMessage: "Watch chat turn failed" },
        });
      } finally {
        this.parts.turnScope.turnAudiences.endUnsent(key, id);
      }
    }).catch((err) => {
      log.error({ err, sessionKey: key }, "Watch chat failed in queue");
    });
  }

  /**
   * Tell the owner, once per start, that Tomo's database failed its check:
   * nothing was changed, notes are held in memory until it is repaired, and
   * so are incoming messages (no durable inbox: a crash loses one not yet
   * answered; with the inbox off by config that is not said, the repair
   * would not change it), and `tomo db repair` (with Tomo stopped) copies it aside.
   * Every start that still finds it damaged says so again.
   */
  private tellDatabaseDamaged(): void {
    const damage = this.parts.sessions.pendingNotesDbDamage();
    if (!damage) return;
    // With the inbox off by config no message is ever crash-safe, so the repair does not make it one.
    const text = config.inbox
      ? ownerT("notices")("databaseDamaged", { file: damage.path })
      : ownerT("notices")("databaseDamagedInboxOff", { file: damage.path });
    void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner the database is damaged"));
  }

  private tellPausesUnreadable(): void {
    const file = this.parts.pauses.filePath;
    if (!file || !this.parts.pauses.isUnreadable()) return;
    const text = ownerT("notices")("pausesUnreadable", { file });
    void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner pauses.json is unreadable"));
  }

  /**
   * DM the configured owner (no model call); never falls back to another
   * private chat. Resolves false when nothing was sent.
   */
  async notifyOwner(text: OwnerText): Promise<boolean> {
    return this.parts.ownerNotices.notifyOwner(text);
  }

  /** Message the owner with no model call. With no owner configured, the first private session gets it; never a group. */
  async sendNotification(text: OwnerText): Promise<void> {
    return this.parts.ownerNotices.sendNotification(text);
  }

  async start(): Promise<void> {
    log.info({ channels: this.state.channels.length }, "Starting Tomo");
    // Groups lose their shell and file tools while the owner's instruction files cannot be told: the owner hears why, in their own chat only.
    onOwnerInstructionsUntellable((cause, workspaceDir) => this.notifyOwner(groupToolsNotice(cause, workspaceDir))
      .catch((err: unknown) => {
        log.warn({ err }, "Could not tell the owner that groups have no shell or file tools");
        return false;
      }));
    // Before any turn: from here on the ledger owns every turn (backfilled history stops here).
    this.parts.usageLedger.markStarted();
    // Before a session of this run reports its own.
    const mcpServersSeen = seenMcpServerNames(mcpConnectionStatusPath(config.tomoHome));
    // Snapshot what the previous run left before any channel starts ingesting:
    // a message accepted while another channel is still starting is already
    // dispatched by live ingress, and replaying it too would run it twice (or
    // misread its fresh turn as interrupted).
    const recovered = this.parts.inboxCustody.inbox?.pending() ?? [];
    const countReplays = this.parts.inboxCustody.inbox?.takeCleanStop() !== true;
    // Open (check, migrate, import the old notes file into) the database now,
    // not at the first note: damage is found at start, and the owner hears
    // about it below rather than at some later turn.
    this.parts.sessions.preparePendingNotes();
    const schedules = createTaskCronLink(config.dbPath);
    removeSchedulesOfDeletedSpaces({ store: this.spaces, scheduledKeys: () => schedules.keys(), removeSchedules: (key) => schedules.removeAll(key) });
    try {
      // Sub-session restart recovery runs before any channel ingests, so no
      // input can reach a task recovery has not looked at yet. It schedules
      // nothing: dispatch opens with start() below, after the inbox replay.
      this.subsessions?.recoverAtStartup();
    } catch (err) {
      log.error({ err }, "Sub-session recovery failed");
    }
    this.parts.ownerQuestions.dropUnconfirmed();
    // Before any channel ingests (see OpencodeHostService.warm). Nothing to wait for with the switch off.
    const opencodeWarming = this.parts.opencodeHost.warm();
    if (opencodeWarming) await opencodeWarming;
    this.claudeDownload.hold();
    // A channel broken by a setup mistake is reported and left out; the rest run (agent/channel-starter.ts).
    const configured = this.state.channels.map((ch) => ch.name);
    const whenUp = new Map<string, () => void>();
    this.state.channels = await startChannels(this.state.channels, {
      onHealth: (name, health) => {
        this.channelHealthListener?.(name, health);
        if (health.state === "up") whenUp.get(name)?.();
      },
    });
    const down = new Set(configured.filter((name) => !this.state.channels.some((ch) => ch.name === name)));
    const retrying = new Set(this.state.channels.filter((ch) => ch.reachable?.() === false).map((ch) => ch.name));
    // A file moved aside before now (this start, or a run that went away before telling the owner).
    this.parts.pendingNotesNotice.start();
    this.parts.toolImages.start();
    this.tellDatabaseDamaged();
    this.tellPausesUnreadable();
    void this.claudeDownload.run();
    // The first look for the owner's instruction files, before any group turn (a large workspace's goes on in the background), and once a notice can reach the owner.
    ownerInstructionsNow(config.workspaceDir, homedir());
    // A message whose channel did not come up stays in the inbox for the
    // next start, and one whose channel is still retrying waits for it to
    // come up: answering either now could not be delivered. Interrupted ones
    // need no channel; they become notes.
    const waits = (rec: InboxRecord) => rec.status === "received" && (down.has(rec.channel) || retrying.has(rec.channel));
    // Ahead of the inbox: a group message replayed there that never waited goes behind them.
    this.parts.deferredTurns.load();
    const replayed = this.replayInbox(recovered.filter((rec) => !waits(rec)), countReplays);
    for (const name of retrying) {
      const held = recovered.filter((rec) => rec.status === "received" && rec.channel === name);
      if (held.length > 0) whenUp.set(name, () => { whenUp.delete(name); if (!this.state.stopping) this.replayInbox(held, countReplays); });
    }
    this.parts.deferredTurns.poll();
    try {
      this.parts.interruptedNotices.notifyInterruptedAgents();
    } catch (err) {
      log.warn({ err }, "Could not report interrupted subagents");
    }
    try {
      // After the channels and the inbox: opens dispatch, and sends what
      // recovery had to tell the owner (a report's wake among them).
      this.subsessions?.start();
    } catch (err) {
      log.error({ err }, "Sub-session start failed");
    }
    this.parts.wakes.wakeUnread();
    try {
      // Requests the last run left open died with it: denied (restart), and their sessions told.
      this.permissionBroker.reconcileAfterRestart();
    } catch (err) {
      log.warn({ err }, "Could not reconcile the permission ledger");
    }
    try {
      // A takeover the last run left open ended with it: its session is told.
      this.browserTakeover.recoverAtStartup();
    } catch (err) {
      log.warn({ err }, "Could not close the browser takeovers the last run left open");
    }
    this.parts.sessionAccess.tellWithheldDirectories();
    this.parts.sessionAccess.tellGroupMcpOff(mcpServersSeen).catch((err) => log.warn({ err }, "Could not tell the owner about the groups' MCP servers; tried again at the next start"));
    this.parts.maintenance.start(this.parts.sessions, this.parts.mcpOAuthManager, (id) => this.parts.liveSessionManager.keyForSdkSession(id) !== undefined);
    log.info("Tomo is running");

    // A restart reason attributed to a session (its key rides in the reason
    // file, stamped from TOMO_SESSION_KEY) goes to that session only: it is
    // that session's resume context, and anywhere else it would leak across
    // session boundaries (worst case DM to group) and read as the receiver's
    // own pending work. An unattributed reason (auto-update, a human in a
    // terminal, an old plain-text file) goes to the continuity session.
    const restart = consumeRestartReasonFile(RESTART_REASON_FILE);
    if (restart) {
      const { reason, sessionKey } = restart;
      log.info({ reason, sessionKey }, "Restart reason found, notifying agent");
      const prompt = formatTomoEvent("restart", `Restarted. Reason: ${neutralizeTomoEventTags(reason)}`);
      const delivery = sessionKey
        ? this.parts.backgroundTurns.handleRestartForSession(prompt, sessionKey)
        : this.parts.backgroundTurns.handleContinuity(prompt);
      delivery.catch((err) => log.error({ err }, "Failed to send restart reason"));
    }
    try {
      // Last: a turn queued on a session above reads its interrupted note first, and its wake then has nothing to do.
      this.parts.interruptedWakes.wakeAfterStart(replayed, { countAttempts: countReplays });
    } catch (err) {
      log.error({ err }, "Could not wake the sessions owed an interrupted note");
    }
    this.parts.usageLimitWakes.start();
  }

  /** Replay is recovery, never a startup prerequisite. */
  private replayInbox(records: InboxRecord[], countReplays: boolean): ReplayOutcome {
    try {
      return this.parts.inboxReplay.replayInbox(records, { countReplays });
    } catch (err) {
      log.error({ err }, "Durable inbox replay failed");
      return { replayedOn: new Set(), toldGivenUp: false };
    }
  }

  /**
   * Shutdown has begun, before anything awaits: a CLI that dies from here on
   * is not retried (a terminal's signal kills the CLI children directly). The
   * signal handler calls it before the parts it stops ahead of `stop()`;
   * `stop()` calls it for every other caller. Turns are still admitted until
   * `stop()` closes ingestion.
   */
  beginShutdown(): void {
    this.parts.liveSessionManager.beginShutdown();
  }

  /**
   * Shut down in phases ordered by what each can lose: (1) `closeIngestion()`
   * on every channel before any await; (2) `quiesce()`, letting parses in
   * progress land (a row refused now is lost, not replayed); (3) drain the
   * batcher into the transcript; (4) stop the manager so turns flush what they
   * delivered; (5) channel teardown. 4 before 5, or blocks would record as
   * failed into a dead channel. Nested `finally`s keep later phases running if
   * one fails; every await is bounded (shutdown-step.ts) within `start.ts`'s deadline.
   */
  async stop(): Promise<void> {
    log.info("Shutting down");
    // Set before anything awaits: turns are still draining, and each one that
    // ends runs the deferred-restart check. From here on a restart request is
    // dropped, so `tomo stop` cannot be reversed by one.
    this.state.stopping = true;
    // Before any await too: a terminal's signal kills the CLI children
    // directly, and a turn whose CLI dies before liveSessionManager.stop()
    // below must not be retried on a new one.
    this.beginShutdown();
    // First, before any await: a refused message stays with its channel
    // (imsg keeps its cursor, Telegram sends an unconfirmed update again).
    for (const ch of this.state.channels) {
      try {
        ch.closeIngestion();
      } catch (err) {
        // I/O-free by contract, so this is a bug; still, one channel must not
        // keep the others ingesting.
        log.error({ err, channel: ch.name }, "Channel closeIngestion threw");
      }
    }
    this.parts.subsessionWiring.stopService();
    this.parts.wakes.stop();
    this.claudeDownload.stop();
    // A turn held for a full context is not run by a stopping agent: a scheduled job is given back as refused.
    // The owner hears what else was dropped. Its own bound, awaited beside the
    // channel quiesce (so it adds no time), and never part of whether the stop
    // was clean: a hung send must not cost the inbox its clean-stop mark.
    const droppedNotice = heldDroppedNotice(this.parts.contextBlock.stop());
    const toldDropped = droppedNotice
      ? boundedShutdownStep("held turns notice", CHANNEL_QUIESCE_TIMEOUT_MS, () => this.notifyOwner(droppedNotice))
      : undefined;
    this.parts.usageLimitWakes.stop();
    // Before any session is closed: closing empties its task set, and what is
    // still running now was interrupted, not finished.
    this.parts.runningAgents?.freeze();
    // Before the live sessions (and the holds and rewrite slots they own) go:
    // a forced compaction must not publish a rewrite after its slot is released.
    await this.parts.forceCompactor.stop();
    // Unsubscribing again (a second stop) is a no-op.
    this.parts.detachRunningAgents?.();
    this.detachShelfOrigins();
    await boundedShutdownStep("task backends", ACP_SHUTDOWN_TIMEOUT_MS, () => this.parts.subsessionWiring.stopBackends());
    this.credentialBroker?.shutdown();
    this.permissionBroker.shutdown();
    this.browserTakeover.shutdown();
    const sweep = this.parts.maintenance.stop();
    this.parts.pendingNotesNotice.stop();
    this.parts.toolImages.stop();
    this.parts.commands.stop();

    // Before any session closes: a token exchange still in flight gets its
    // bounded wait to finish the store write, and its hot-mount lands on live sessions.
    if (sweep) {
      await boundedShutdownStep("mcp token sweep", MCP_SWEEP_SHUTDOWN_TIMEOUT_MS, () => sweep);
    }

    let quiesced = false;
    // Whether the steps that settle inbound messages and their turns all worked.
    let inboundSettled = false;
    try {
      quiesced = await boundedShutdownStep(
        "channel quiesce",
        CHANNEL_QUIESCE_TIMEOUT_MS,
        () => Promise.all(this.state.channels.map((ch) => ch.quiesce())),
      );
      await toldDropped;
    } finally {
      try {
        // The batcher cannot grow any more. These messages were sent and will
        // not be answered; the transcript record makes that a visible
        // non-answer, not a silent drop.
        this.parts.inboundQueue.recordUnprocessedInbound();

        // A rewind still working would hold its key past shutdown (turns
        // parked behind it) or publish a fork mid-teardown. Abort it (it stops
        // between waits and attempts and discards any fork) and give it a
        // bounded moment. LiveSessionManager.stop() releases any hold a
        // stalled one still has.
        let rewindsStopped = true;
        await this.parts.rewinds.stop(async (run) => { rewindsStopped = await boundedShutdownStep("rewind", REWIND_SHUTDOWN_TIMEOUT_MS, run); });

        // Closing the live sessions rejects their in-flight turns, and those
        // turns still have to flush the blocks they delivered into the
        // transcript. Channels are still alive here, so a block produced
        // during this drain still reaches the user.
        const turnsSettled = await this.parts.liveSessionManager.stop().finally(() => this.claudeDownload.release());
        inboundSettled = quiesced && rewindsStopped && turnsSettled;
        // Its sessions are closed by the manager above; this ends the host. Nothing when no OpenCode session ever ran.
        const opencodeClosing = this.parts.opencodeHost.shutdown();
        if (opencodeClosing) await boundedShutdownStep("opencode runtime", OPENCODE_SHUTDOWN_TIMEOUT_MS, () => opencodeClosing);
      } finally {
        // The last turns' ledger rows are queued writes; let them land
        // before the doorbell and teardown spend what is left of the deadline.
        await boundedShutdownStep("usage ledger", USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS, () => this.parts.usageLedger.idle());
        // While the chats are still up, after the last turns drained: a
        // message already in the app conversation keeps its ping.
        await boundedShutdownStep("doorbell", DOORBELL_SHUTDOWN_TIMEOUT_MS, () => this.parts.doorbell.flush());
        await boundedShutdownStep(
          "channel teardown",
          CHANNEL_TEARDOWN_TIMEOUT_MS,
          () => Promise.all(this.state.channels.map((ch) => ch.teardown())),
        );
        if (inboundSettled) this.parts.inboxCustody.inbox?.markCleanStop();
        this.parts.inboxCustody.inbox?.close();
        // After teardown, so a DM refused while channels wound down is kept.
        this.parts.flushIgnoredDms();
      }
    }
  }

  /** Crash path for `recordUnprocessedInbound`, from `uncaughtException`: a synchronous transcript append, no awaits, no channels. */
  recordUnprocessedInboundOnCrash(): void {
    this.parts.inboundQueue.recordUnprocessedInbound();
  }

}

