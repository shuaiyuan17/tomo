import { ownerT, type OwnerText } from "./i18n/index.js";
import type { Channel, MessageReaction } from "./channels/types.js";
import type { CompactReservation } from "./lcm/background-gate.js";
import { config, RESTART_REASON_FILE } from "./config.js";
import type { TranscriptRecall } from "./sessions/transcript-search.js";
import { groupRecallSourcesOf, type RecallGroupSource } from "./mcp/recall-tools.js";
import { buildTomoInternalTools, createTomoInternalMcpServer, ownerTaskToolCatalog } from "./mcp/internal-server.js";
import type { SessionMessage } from "./sessions/types.js";
import { isGroupSessionKey } from "./sessions/keys.js";
import type { WebSubsessionAccess } from "./channels/web.js";
import type { VoiceReplier } from "./voice/reply.js";
import { managedReady, managedRepo } from "./agent/managed/wiring.js";
import type { RepoSpawn } from "./agent/managed/repos.js";
import type { BarredGroupAccess } from "./permissions/group-policy.js";
import { ownerSessionKey } from "./owner.js";
import { DOORBELL_SHUTDOWN_TIMEOUT_MS } from "./agent/doorbell.js";
import { mcpConnectionStatusPath, seenMcpServerNames } from "./mcp/connection-status-file.js";
import type { McpConfigEdit } from "./mcp/config-edit.js";
import type { McpWebAdmin } from "./agent/mcp-web-admin.js";
import { log } from "./logger.js";
import { startChannels } from "./agent/channel-starter.js";
import type { ChannelHealth } from "./startup-report.js";
import type { RuntimeTool } from "./runtime/types.js";
import type { OwnerTurnMessage, TurnOrigin } from "./agent/audience.js";
import type { InboxRecord } from "./agent/durable-inbox.js";
import { boundCommandHandoff, isDetachableCommand } from "./agent/command-handoff.js";
import type { TaskBoard } from "./web/tasks.js";
import { describeSessionModel, switchSessionModel, type ModelSwitchOutcome } from "./agent/model-switch.js";
import type { SendResult, SessionCatalog } from "./agent/proactive-send.js";
import { formatTomoEvent, isMemoryCheckNote, markOwnerAudience, markOwnerPrivate, neutralizeTomoEventTags } from "./tomo-event.js";
import { consumeRestartReasonFile } from "./restart-reason.js";
import type { WatchSessionInfo } from "./watch/protocol.js";
import { CONTINUITY_DELIVERY_NOTE } from "./continuity-defaults.js";
import type { CronTurnOptions } from "./agent/agent-turn-types.js";
import { AgentParts } from "./agent/agent-parts.js";
import { channelFaultText, logOwnerNotices, warnIfChannelHasNoOwner } from "./agent/startup-notices.js";
import { interruptedWebRequestsNote, recordedWebRequests } from "./agent/web-requests.js";
import {
  ACP_SHUTDOWN_TIMEOUT_MS, CHANNEL_QUIESCE_TIMEOUT_MS, CHANNEL_TEARDOWN_TIMEOUT_MS, MCP_SWEEP_SHUTDOWN_TIMEOUT_MS,
  OPENCODE_SHUTDOWN_TIMEOUT_MS, REWIND_SHUTDOWN_TIMEOUT_MS, USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS, boundedShutdownStep,
} from "./agent/shutdown-step.js";
import { queueWatchChat, watchOverview } from "./agent/watch-chat.js";

export class Agent extends AgentParts {
  protected override tomoTools(key: string): RuntimeTool[] { return buildTomoInternalTools(this, key); }
  protected override tomoMcpServer(key: string): ReturnType<typeof createTomoInternalMcpServer> { return createTomoInternalMcpServer(this, key); }
  protected override ownerTaskTools(): RuntimeTool[] { return ownerTaskToolCatalog(this); }

  /** Why a cloud task can't be spawned right now, or undefined when it can (task_spawn backend "managed"). */
  managedReady(): Promise<string | undefined> {
    return managedReady();
  }

  /** Whether a cloud task may work on this repository, and what its record keeps of it (task_spawn `repo`). */
  managedRepo(repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
    return managedRepo(repo, branch);
  }

  barredGroupAccess(sessionKey: string, groupKey: string, opts: { once: boolean; agentId?: string } = { once: true }): BarredGroupAccess {
    return this.sessionAccess.barredGroupAccess(sessionKey, groupKey, opts);
  }

  taskToolsDenied(taskKey: string): readonly string[] {
    return this.sessionAccess.taskToolsDenied(taskKey);
  }

  mayAskOwner(sessionKey: string, groupKey: string): boolean {
    return this.sessionAccess.mayAskOwner(sessionKey, groupKey);
  }

  groupTaskScope(sessionKey: string): string | undefined {
    return this.sessionAccess.groupTaskScope(sessionKey);
  }

  fullAccessGroup(sessionKey: string, agentId?: string): string | undefined {
    return this.sessionAccess.fullAccessGroup(sessionKey, agentId);
  }

  /** Give /tasks the web Tasks panel's board, so the chat list and the panel share one state. */
  setTaskSource(source: Pick<TaskBoard, "listFor">): void {
    this.taskSource = source;
  }

  /** Hear each channel's start result (up, down and why). Set before start(). */
  setChannelHealthListener(listener: (channel: string, health: ChannelHealth) => void): void {
    this.channelHealthListener = listener;
  }

  addChannel(channel: Channel): void {
    warnIfChannelHasNoOwner(this.router, channel.name);
    channel.onOwnMessageObserved?.((chatId, id, text) => this.permissionBroker.observePrompt(channel.name, chatId, id, text));
    channel.onMessage((msg) => this.inboundDispatcher.enqueueMessage(channel, msg));
    // The ingress allowlist, offered early so the channel can skip downloading
    // what enqueueMessage will drop. Advisory: the channel still dispatches,
    // and enqueueMessage's decision is the one that counts.
    channel.onAdmission?.((chatId) => this.router.isAllowed(channel.name, chatId));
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
      const owner = this.router.ownerSessionKey();
      // No owner set up: there is nobody to tell, so nothing to wait for.
      return owner === undefined || this.pendingNotesQueue.queueNote(owner, markOwnerAudience(formatTomoEvent("skipped-message", `The owner could not be reached with this; pass it on: ${neutralizeTomoEventTags(text)}`)));
    });
    channel.onCommand((cmd, chatId, senderName, args, senderId) => {
      const run = this.commands.handle(channel, cmd, chatId, senderName, args, senderId);
      // A command waiting on something outside Tomo (/login) holds the
      // channel's inbound queue for a bounded time only.
      return isDetachableCommand(cmd) ? boundCommandHandoff(run, { command: cmd, channel: channel.name }) : run;
    });
    this.channels.push(channel);
  }

  /** Which of these browser requests reached the owner session's transcript (agent/web-requests.ts). */
  recordedWebRequests(requestIds: string[], chatId: string): Set<string> {
    return recordedWebRequests(this.router, this.sessions, requestIds, chatId);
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
    const key = this.router.resolve("web", chatId, false).sessionKey;
    return this.pendingNotesQueue.queueNote(key, interruptedWebRequestsNote(items));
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
    this.ownerAdoption.finishInterruptedAdoption();
    const key = this.router.prepareOwnerSession();
    if (key) log.info({ sessionKey: key }, "Owner session ready");
  }

  /** The SDK session id behind a session key, or undefined before its first turn. */
  sdkSessionIdFor(key: string): string | undefined {
    return this.sessions.getSdkSessionId(key);
  }

  /** Active sessions as [sessionKey, sdkSessionId] pairs (RollupRunner etc). */
  listActiveSessions(): [string, string][] {
    return this.sessions.listSdkSessionIds();
  }

  /** Is a group summoned into this dm: session right now? (The rollup runner defers on it.) */
  hasActiveSummonInto(sessionKey: string): boolean {
    return this.router.hasActiveSummonInto(sessionKey);
  }

  /**
   * The owner asked for a compact of their own session from the web UI (see
   * ContextNudger.requestCompact). `sessionKey` is the owner conversation the
   * web shows (its catalog rule, possibly a legacy key), chosen by the caller.
   */
  requestOwnerCompact(sessionKey: string, onSettled?: (outcome: "done" | "unverified" | "failed") => void): "queued" | "already_requested" | "no_owner" {
    if (!config.owner) return "no_owner";
    return this.contextNudger.requestCompact(sessionKey, onSettled);
  }

  /** A browser just read the sub-sessions. */
  subsessionsViewed(): void { this.subsessionWiring.viewed(); }
  /** Be told whenever the sub-session table changes; returns the unsubscribe. */
  onSubsessionsChanged(listener: () => void): () => void {
    return this.subsessionWiring.onChanged(listener);
  }

  webSubsessions(): WebSubsessionAccess | undefined {
    return this.subsessionWiring.webSubsessions();
  }

  /** How replies are spoken (src/voice/reply.ts); unset: no voice replies. */
  setVoiceReplier(replier: VoiceReplier): void {
    this.voiceReplier = replier;
  }

  /**
   * How the sub-session quota gate takes a fresh usage read when its samples
   * are stale (see QuotaGateReader). Set once by the daemon's start.
   */
  setQuotaRefresh(refresh: () => Promise<unknown>): void {
    this.quotaGate.setRefresh(refresh);
  }

  /** The web Study's view of a session key's model. Never creates a session. */
  webModelView(sessionKey: string): ReturnType<typeof describeSessionModel> {
    return describeSessionModel(this.modelOverrides, sessionKey, this.liveSessionManager.hasTurnInFlight(sessionKey), this.runtime.providerModels.listed(sessionKey));
  }

  /**
   * The owner switched a session's model from the web Study: the same shared
   * switch as `/model` (validation, config.json, live-session restart), but
   * refused while a turn is in flight and when the model is no longer the
   * one the owner reviewed (`from`). The caller decides which key may be
   * switched (the owner conversation only).
   */
  switchModelFromWeb(sessionKey: string, model: string, from: string): ModelSwitchOutcome {
    const outcome = switchSessionModel({
      modelOverrides: this.modelOverrides,
      closeToResume: (key) => this.liveSessionManager.closeToResume(key),
      hasTurnInFlight: (key) => this.liveSessionManager.hasTurnInFlight(key),
      providerModels: this.runtime.providerModels,
    }, sessionKey, model, { expectedCurrent: from, unchangedIsNoop: true });
    if (outcome.ok && outcome.changed) log.info({ sessionKey, model: outcome.model, previous: outcome.previous }, "Model switched from the web UI");
    else if (!outcome.ok) log.info({ sessionKey, reason: outcome.reason }, "Model switch from the web UI refused");
    return outcome;
  }

  turnOwnerMessages(sessionKey: string): OwnerTurnMessage[] {
    return this.turnScope.turnOwnerMessages(sessionKey);
  }

  scopedCallerKey(sessionKey: string, agentId?: string): string {
    return this.turnScope.scopedCallerKey(sessionKey, agentId);
  }

  isOwnAudienceTurn(sessionKey: string, agentId?: string): boolean {
    return this.turnScope.isOwnAudienceTurn(sessionKey, agentId);
  }

  ownToolRefusal(sessionKey: string, callId: string | undefined): string | null {
    return this.turnScope.ownToolRefusal(sessionKey, callId);
  }

  memoryOriginFor(sessionKey: string): string | undefined {
    return this.turnScope.memoryOriginFor(sessionKey, this.hasBackgroundWork(sessionKey));
  }

  turnOrigin(sessionKey: string): TurnOrigin | null {
    return this.turnScope.turnOrigin(sessionKey);
  }

  isPrivateMemoryBarred(sessionKey: string): boolean {
    return this.sessionAccess.isPrivateMemoryBarred(sessionKey);
  }

  isAttachmentBarred(sessionKey: string, path: string): boolean {
    return this.sessionAccess.isAttachmentBarred(sessionKey, path);
  }

  async handleCronMessage(message: string, sessionKey: string, options: CronTurnOptions = {}): Promise<boolean> {
    return this.backgroundTurns.handleCronMessage(message, sessionKey, options);
  }

  async handleContinuity(prompt: string): Promise<void> {
    return this.backgroundTurns.handleContinuity(prompt);
  }

  handleRestartForSession(prompt: string, sessionKey: string): Promise<void> {
    return this.backgroundTurns.handleRestartForSession(prompt, sessionKey);
  }

  // Proactive messaging (send_message, list_sessions, rename_group_chat,
  // react_to_message, edit_message, unsend_message): thin delegates to
  // agent/proactive-send.ts on Agent's public surface, which the MCP server calls.

  async sendToSession(target: string, text: string, callerSessionKey?: string, options?: { replyTo?: string; effect?: string }): Promise<SendResult> {
    return this.proactive.sendToSession(target, text, callerSessionKey, options);
  }

  /**
   * `send_message(mode: "delegate")`. The delegated turn runs on the target
   * session, so the caller's audience is resolved here, while the calling turn
   * is still live in the registry, and handed down: by the time the turn
   * runs, the caller's registration is gone.
   *
   * Refuses when the caller's own turn is unattributable (a coalesced batch
   * spanning the owner's DM and a summoned group, or two groups): a delegate
   * would launder that ambiguity into full scope on another session.
   */
  async delegateToSession(target: string, request: string, callerSessionKey?: string): Promise<SendResult> {
    let callerAudiences: string[] | undefined;
    if (callerSessionKey !== undefined) {
      callerAudiences = this.turnScope.turnAudiences.originAudience(callerSessionKey);
      if (!callerAudiences) {
        return {
          ok: false,
          error: "delegate mode is unavailable on this turn: its messages span more than one audience (a private DM and a summoned group, or two groups), so the delegated turn cannot be attributed to one of them. Reply in this conversation instead, or use mode \"direct\" to send verbatim text.",
        };
      }
    }
    return this.proactive.delegateToSession(target, request, callerAudiences);
  }

  async renameGroupChat(target: string, title: string): Promise<SendResult> {
    return this.proactive.renameGroupChat(target, title);
  }

  async reactToMessage(target: string, reaction: MessageReaction, remove = false, match?: string): Promise<SendResult> {
    return this.proactive.reactToMessage(target, reaction, remove, match);
  }

  async editSentMessage(target: string, newText: string, match?: string): Promise<SendResult> {
    return this.proactive.editSentMessage(target, newText, match);
  }

  async unsendMessage(target: string, match?: string): Promise<SendResult> {
    return this.proactive.unsendMessage(target, match);
  }

  listSessionCatalog(): SessionCatalog {
    return this.proactive.listSessionCatalog();
  }

  /** Transcript recall for the internal MCP server (recall_conversation).
   *  Callers pass the session key the server instance was bound to: the
   *  tool can only read its own session's history. */
  searchSessionTranscript(
    sessionKey: string,
    opts: { query?: string; fromTime?: number; toTime?: number; limit?: number },
  ): SessionMessage[] {
    return this.sessions.searchTranscript(sessionKey, opts);
  }

  /** Scored transcript recall (recall_conversation with a query), bound to
   *  the caller's session key like `searchSessionTranscript`. */
  recallSessionTranscript(
    sessionKey: string,
    opts: { queries: string[]; fromTime?: number; toTime?: number; limit?: number; budget?: { maxMs: number; maxBytes: number } },
  ): TranscriptRecall {
    return this.sessions.recallTranscript(sessionKey, opts);
  }

  /**
   * May the turn in flight on `sessionKey` search the group chats too
   * (recall_conversation `scope: "all"`)? Only the owner's own private turn
   * on their DM session, running on the full prompt.
   *
   * The same reading the prompt-variant dispatch makes (`promptVariantFor`),
   * not a second one: a turn that needs the shared prompt is one a group can
   * read, and group chat history must not be pulled into it. The live
   * session must also have the full prompt: one built on the shared prompt
   * is one a group has been, or is about to be, reading, and a session whose
   * variant is unknown fails closed.
   */
  canRecallGroupChats(sessionKey: string): boolean {
    if (!config.owner || sessionKey !== ownerSessionKey(config.owner)) return false;
    if (this.promptVariantFor(sessionKey).shared) return false;
    return this.liveSessionManager.hasSharedPrompt(sessionKey) === false;
  }

  /** The group chats a `scope: "all"` recall reads: every group session the
   *  registry knows, once each, with its latest chat title. From the session
   *  registry (re-read only when its file changed), not the transcripts: no
   *  transcript is listed or sized to find the groups. */
  groupRecallSources(): RecallGroupSource[] {
    return groupRecallSourcesOf(this.sessions.listAllSessions());
  }

  /** Scored recall of one group's transcript, for a `scope: "all"` search.
   *  Anything that is not a group session key reads nothing. */
  recallGroupTranscript(
    groupKey: string,
    opts: { queries: string[]; fromTime?: number; toTime?: number; limit?: number; budget?: { maxMs: number; maxBytes: number } },
  ): TranscriptRecall {
    if (!isGroupSessionKey(groupKey)) return { hits: [], matched: 0, scanned: 0 };
    return this.sessions.recallTranscript(groupKey, opts);
  }

  /**
   * Queue the nightly memory check's urgent note (fixed text and a count:
   * memory/close.ts notifyUrgentFindings) for the owner's DM, with `also`
   * (marking the findings it covers) in the same database write: both
   * commit, or neither does and nothing is held in memory either. Held for
   * the owner's own turn on the full prompt (markOwnerPrivate): never a
   * group's, a mixed or a shared-variant turn. False without an owner, or
   * when nothing committed.
   */
  queueMemoryCheckNoteWith(body: string, also: () => void): boolean {
    const owner = this.router.ownerSessionKey();
    if (!owner || !body) return false;
    return this.pendingNotesQueue.queueNoteWith(owner, markOwnerPrivate(formatTomoEvent("memory-check", body, { name: "urgent" })), also);
  }

  /** Is a memory check note queued for the owner's DM, on disk, and not yet taken by a turn? */
  hasQueuedMemoryCheckNote(): boolean {
    const owner = this.router.ownerSessionKey();
    if (!owner) return false;
    return this.pendingNotesQueue.hasQueuedDurableNote(owner, isMemoryCheckNote);
  }

  /**
   * May the turn in flight on this session read or close memory check
   * findings (memory_check_list, memory_check_resolve)? The owner's own turn
   * on their DM session on the full prompt: the same reading as a
   * `scope: "all"` recall.
   */
  canResolveMemoryChecks(sessionKey: string): boolean {
    return this.canRecallGroupChats(sessionKey);
  }

  /** Read-only: a background shell's full command, by its tool_use id (web task view). */
  readToolCommand(sessionKey: string, toolUseId: string): string | undefined {
    return this.liveSessionManager.toolCommand(sessionKey, toolUseId);
  }

  /** Stop the session's running turn at the owner's request (web Stop). False when nothing runs. */
  stopTurn(sessionKey: string): Promise<boolean> {
    return this.liveSessionManager.stopTurn(sessionKey);
  }

  /** Stop one running task at the owner's request (web task view). False when it could not be asked. */
  stopTask(sessionKey: string, taskId: string): Promise<boolean> {
    return this.liveSessionManager.stopTask(sessionKey, taskId);
  }

  /** Move a foreground task to the background at the owner's request (web task view). */
  backgroundTask(sessionKey: string, toolUseId: string): Promise<boolean> {
    return this.liveSessionManager.backgroundTask(sessionKey, toolUseId);
  }

  /** Read-only: a shell/Monitor task's output tail (web task view). */
  readTaskOutput(sessionKey: string, taskId: string): Promise<{ output: string; size: number } | undefined> {
    return this.liveSessionManager.taskOutput(sessionKey, taskId);
  }

  /** The key's last recorded context usage (tokens), if the registry has one. */
  contextUsageOf(sessionKey: string): { used: number; max: number } | undefined {
    const stats = this.sessions.getEntry(sessionKey)?.stats;
    return stats && stats.contextMax > 0 ? { used: stats.contextUsed, max: stats.contextMax } : undefined;
  }

  /**
   * Approve-and-mark a compact of the session behind `sdkSessionId` (the
   * rollup gate; see agent/compact-reservations.ts). A session id no key in
   * this daemon knows has no live session to reload: approved without a mark.
   */
  reserveCompactForSdkSession(sdkSessionId: string): CompactReservation {
    const key = this.liveSessionManager.keyForSdkSession(sdkSessionId)
      ?? this.listActiveSessions().find(([, sid]) => sid === sdkSessionId)?.[0];
    if (!key) return { ok: true, key: null, reservationId: null };
    return this.reserveCompact(key, sdkSessionId);
  }

  /** Approve-and-mark a compact of the key's session (lcm_rollup). */
  reserveCompact(sessionKey: string, sdkSessionId: string): CompactReservation {
    const result = this.liveSessionManager.reserveCompact(sessionKey, sdkSessionId);
    return result.ok ? { ok: true, key: sessionKey, reservationId: result.reservationId } : { ...result, key: sessionKey };
  }

  /** The approved rewrite is over (succeeded, failed, or its client went away). */
  finishCompact(reservation: CompactReservation): void {
    if (reservation.ok && reservation.key && reservation.reservationId) {
      this.liveSessionManager.finishCompact(reservation.key, reservation.reservationId);
    }
  }

  // The web Study's MCP view and actions (agent/mcp-web-admin.ts).
  readMcpStatuses(): ReturnType<McpWebAdmin["readMcpStatuses"]> { return this.mcpWeb.readMcpStatuses(); }
  mcpOAuthStates(): ReturnType<McpWebAdmin["mcpOAuthStates"]> { return this.mcpWeb.mcpOAuthStates(); }
  startMcpLoginFromWeb(serverName: string): ReturnType<McpWebAdmin["startLogin"]> { return this.mcpWeb.startLogin(serverName); }
  completeMcpLoginFromWeb(redirect: string): ReturnType<McpWebAdmin["completeLogin"]> { return this.mcpWeb.completeLogin(redirect); }
  editMcpConfig(edit: McpConfigEdit): ReturnType<McpWebAdmin["editConfig"]> { return this.mcpWeb.editConfig(edit); }
  restartFromWeb(): ReturnType<McpWebAdmin["restart"]> { return this.mcpWeb.restart(); }
  readOwnerSkills(): ReturnType<McpWebAdmin["readOwnerSkills"]> { return this.mcpWeb.readOwnerSkills(); }
  reconnectOwnerMcpServer(serverName: string): ReturnType<McpWebAdmin["reconnectOwnerServer"]> { return this.mcpWeb.reconnectOwnerServer(serverName); }

  /** Channel + per-session vitals snapshot for the watch server. */
  watchOverview(): { channels: string[]; sessions: WatchSessionInfo[] } {
    return watchOverview(this.channels, this.sessions);
  }

  /** A chat message typed in the `tomo watch` TUI, queued as an owner turn (agent/watch-chat.ts). */
  async handleWatchChat(text: string): Promise<void> {
    const { router, deliveryRouting, sessions, sessionQueue, turnScope, turnRunner } = this;
    queueWatchChat({ router, deliveryRouting, sessions, sessionQueue, turnScope, turnRunner }, text);
  }

  /**
   * Tell the owner, once per start, that Tomo's database failed its check:
   * nothing was changed, notes are held in memory until it is repaired, and
   * `tomo db repair` (with Tomo stopped) copies it aside. Every start that
   * still finds it damaged says so again.
   */
  private tellDatabaseDamaged(): void {
    const damage = this.sessions.pendingNotesDbDamage();
    if (!damage) return;
    const text = ownerT("notices")("databaseDamaged", { file: damage.path });
    void this.notifyOwner(text).catch((err) => log.warn({ err }, "Could not tell the owner the database is damaged"));
  }

  /**
   * DM the configured owner (no model call); never falls back to another
   * private chat. Resolves false when nothing was sent.
   */
  async notifyOwner(text: OwnerText): Promise<boolean> {
    return this.ownerNotices.notifyOwner(text);
  }

  /** Message the owner with no model call. With no owner configured, the first private session gets it; never a group. */
  async sendNotification(text: OwnerText): Promise<void> {
    return this.ownerNotices.sendNotification(text);
  }

  async start(): Promise<void> {
    log.info({ channels: this.channels.length }, "Starting Tomo");
    // Before any turn: from here on the ledger owns every turn (backfilled history stops here).
    this.usageLedger.markStarted();
    // Before a session of this run reports its own.
    const mcpServersSeen = seenMcpServerNames(mcpConnectionStatusPath(config.tomoHome));
    // Snapshot what the previous run left before any channel starts ingesting:
    // a message accepted while another channel is still starting is already
    // dispatched by live ingress, and replaying it too would run it twice (or
    // misread its fresh turn as interrupted).
    const recovered = this.inbox?.pending() ?? [];
    // Open (check, migrate, import the old notes file into) the database now,
    // not at the first note: damage is found at start, and the owner hears
    // about it below rather than at some later turn.
    this.sessions.preparePendingNotes();
    try {
      // Sub-session restart recovery runs before any channel ingests, so no
      // input can reach a task recovery has not looked at yet. It schedules
      // nothing: dispatch opens with start() below, after the inbox replay.
      this.subsessions?.recoverAtStartup();
    } catch (err) {
      log.error({ err }, "Sub-session recovery failed");
    }
    // Before any channel ingests (see OpencodeHostService.warm). Nothing to wait for with the switch off.
    const opencodeWarming = this.opencodeHost.warm();
    if (opencodeWarming) await opencodeWarming;
    // A channel broken by a setup mistake is reported and left out; the rest run (agent/channel-starter.ts).
    const configured = this.channels.map((ch) => ch.name);
    const whenUp = new Map<string, () => void>();
    this.channels = await startChannels(this.channels, {
      onHealth: (name, health) => {
        this.channelHealthListener?.(name, health);
        if (health.state === "up") whenUp.get(name)?.();
      },
    });
    const down = new Set(configured.filter((name) => !this.channels.some((ch) => ch.name === name)));
    const retrying = new Set(this.channels.filter((ch) => ch.reachable?.() === false).map((ch) => ch.name));
    // A file moved aside before now (this start, or a run that went away before telling the owner).
    this.pendingNotesNotice.start();
    this.tellDatabaseDamaged();
    // A message whose channel did not come up stays in the inbox for the
    // next start, and one whose channel is still retrying waits for it to
    // come up: answering either now could not be delivered. Interrupted ones
    // need no channel; they become notes.
    const waits = (rec: InboxRecord) => rec.status === "received" && (down.has(rec.channel) || retrying.has(rec.channel));
    // Ahead of the inbox: a group message replayed there that never waited goes behind them.
    this.deferredTurns.load();
    this.replayInbox(recovered.filter((rec) => !waits(rec)));
    for (const name of retrying) {
      const held = recovered.filter((rec) => rec.status === "received" && rec.channel === name);
      if (held.length > 0) whenUp.set(name, () => { whenUp.delete(name); if (!this.stopping) this.replayInbox(held); });
    }
    this.deferredTurns.poll();
    try {
      this.interruptedNotices.notifyInterruptedAgents();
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
    this.wakes.wakeUnread();
    try {
      // Requests the last run left open died with it: denied (restart), and their sessions told.
      this.permissionBroker.reconcileAfterRestart();
    } catch (err) {
      log.warn({ err }, "Could not reconcile the permission ledger");
    }
    this.sessionAccess.tellWithheldDirectories();
    this.sessionAccess.tellGroupMcpOff(mcpServersSeen).catch((err) => log.warn({ err }, "Could not tell the owner about the groups' MCP servers; tried again at the next start"));
    this.maintenance.start(this.sessions, this.mcpOAuthManager, (id) => this.liveSessionManager.keyForSdkSession(id) !== undefined);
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
      const prompt = formatTomoEvent("restart", `Restarted. Reason: ${neutralizeTomoEventTags(reason)} ${CONTINUITY_DELIVERY_NOTE}`);
      const delivery = sessionKey
        ? this.handleRestartForSession(prompt, sessionKey)
        : this.handleContinuity(prompt);
      delivery.catch((err) => log.error({ err }, "Failed to send restart reason"));
    }
  }

  /** Replay is recovery, never a startup prerequisite. */
  private replayInbox(records: InboxRecord[]): void {
    try {
      this.inboxReplay.replayInbox(records);
    } catch (err) {
      log.error({ err }, "Durable inbox replay failed");
    }
  }

  /**
   * Shut down in five phases, ordered by what each one can lose.
   *
   * 1. `closeIngestion()` on every channel, before anything awaits:
   *    synchronous, waiting on no I/O (Telegram's polling stop is awaited at
   *    teardown), so every inbound door is shut within one turn of the event
   *    loop. This bounds the set of messages owed an answer.
   * 2. `quiesce()`: let work already inside a channel's parse path finish
   *    landing in the batcher. A row refused at this stage would be lost, not
   *    replayed: imsg may be seconds into attachment loading, and Telegram has
   *    already told the server it has the update.
   * 3. Drain the batcher into the transcript, against a set that cannot grow.
   * 4. Stop the manager: reject in-flight turns and let them flush the blocks
   *    they delivered.
   * 5. Only now, channel teardown: the slow, fallible part.
   *
   * 4 must come before 5. Tearing a channel down first would drain the
   * manager into a dead channel, recording `[delivery failed]` for blocks that
   * would have shipped; awaiting teardown before the drain would stake every
   * durable write on grammY's final `getUpdates` (500 s default client
   * timeout).
   *
   * Hence the nested `finally`s: the recording and the manager stop run even
   * if quiesce fails, and teardown runs even if they do. Every await is
   * bounded (agent/shutdown-step.ts), because `start.ts` cannot exit until
   * this resolves, and the bounds add up to less than its deadline.
   */
  async stop(): Promise<void> {
    log.info("Shutting down");
    // Set before anything awaits: turns are still draining, and each one that
    // ends runs the deferred-restart check. From here on a restart request is
    // dropped, so `tomo stop` cannot be reversed by one.
    this.stopping = true;
    // First, before any await: a refused message stays with its channel
    // (imsg keeps its cursor, Telegram sends an unconfirmed update again).
    for (const ch of this.channels) {
      try {
        ch.closeIngestion();
      } catch (err) {
        // I/O-free by contract, so this is a bug; still, one channel must not
        // keep the others ingesting.
        log.error({ err, channel: ch.name }, "Channel closeIngestion threw");
      }
    }
    this.subsessionWiring.stopService();
    this.wakes.stop();
    // Before any session is closed: closing empties its task set, and what is
    // still running now was interrupted, not finished.
    this.runningAgents?.freeze();
    // Before the live sessions (and the holds and rewrite slots they own) go:
    // a forced compaction must not publish a rewrite after its slot is released.
    await this.forceCompactor.stop();
    this.detachRunningAgents?.();
    this.detachRunningAgents = undefined;
    await this.boundedShutdownStep("task backends", ACP_SHUTDOWN_TIMEOUT_MS, () => this.subsessionWiring.stopBackends());
    this.credentialBroker?.shutdown();
    this.permissionBroker.shutdown();
    const sweep = this.maintenance.stop();
    this.pendingNotesNotice.stop();
    this.commands.stop();

    if (sweep) {
      await this.boundedShutdownStep("mcp token sweep", MCP_SWEEP_SHUTDOWN_TIMEOUT_MS, () => sweep);
    }

    try {
      await this.boundedShutdownStep(
        "channel quiesce",
        CHANNEL_QUIESCE_TIMEOUT_MS,
        () => Promise.all(this.channels.map((ch) => ch.quiesce())),
      );
    } finally {
      try {
        // The batcher cannot grow any more. These messages were sent and will
        // not be answered; the transcript record makes that a visible
        // non-answer, not a silent drop.
        this.inboundDispatcher.recordUnprocessedInbound();

        // A rewind still working would hold its key past shutdown (turns
        // parked behind it) or publish a fork mid-teardown. Abort it (it stops
        // between waits and attempts and discards any fork) and give it a
        // bounded moment. LiveSessionManager.stop() releases any hold a
        // stalled one still has.
        await this.rewinds.stop((run) => this.boundedShutdownStep("rewind", REWIND_SHUTDOWN_TIMEOUT_MS, run));

        // Closing the live sessions rejects their in-flight turns, and those
        // turns still have to flush the blocks they delivered into the
        // transcript. Channels are still alive here, so a block produced
        // during this drain still reaches the user.
        await this.liveSessionManager.stop();
        // Its sessions are closed by the manager above; this ends the host. Nothing when no OpenCode session ever ran.
        const opencodeClosing = this.opencodeHost.shutdown();
        if (opencodeClosing) await this.boundedShutdownStep("opencode runtime", OPENCODE_SHUTDOWN_TIMEOUT_MS, () => opencodeClosing);
      } finally {
        // The last turns' ledger rows are queued writes; let them land
        // before the doorbell and teardown spend what is left of the deadline.
        await this.boundedShutdownStep("usage ledger", USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS, () => this.usageLedger.idle());
        // While the chats are still up, after the last turns drained: a
        // message already in the app conversation keeps its ping.
        await this.boundedShutdownStep("doorbell", DOORBELL_SHUTDOWN_TIMEOUT_MS, () => this.doorbell.flush());
        await this.boundedShutdownStep(
          "channel teardown",
          CHANNEL_TEARDOWN_TIMEOUT_MS,
          () => Promise.all(this.channels.map((ch) => ch.teardown())),
        );
        this.inbox?.close();
        // After teardown, so a DM refused while channels wound down is kept.
        this.ignoredDms?.flushPending();
      }
    }
  }

  /** agent/shutdown-step.ts; a method so a test can shorten one step's deadline. */
  private boundedShutdownStep(label: string, timeoutMs: number, run: () => Promise<unknown>): Promise<void> {
    return boundedShutdownStep(label, timeoutMs, run);
  }

  /**
   * Crash-path entry point for `InboundDispatcher.recordUnprocessedInbound`.
   *
   * Called from the `uncaughtException` handler, where nothing may be awaited
   * and no channel may be trusted. This step is a synchronous append to the
   * local transcript, and it stops a crash turning an already-received
   * message into a silent non-answer.
   */
  recordUnprocessedInboundOnCrash(): void {
    this.inboundDispatcher.recordUnprocessedInbound();
  }

}

