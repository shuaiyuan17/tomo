import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Channel } from "../channels/types.js";
import type { UnsavedReason } from "../sessions/keyed-json-file.js";
import { config, CONFIG_BACKUP_PATH, CONFIG_PATH, RESTART_REASON_FILE } from "../config.js";
import { rewriteTargetSync, writeFileAtomicSync } from "../fs-utils.js";
import type { OwnerRouter } from "../router.js";
import { ownerDisplayName, type OwnerConfig } from "../owner.js";
import { redactChatIdForLog } from "./blocked-inbound-log.js";
import { withConfigLockSync } from "../config-file.js";
import type { SessionStore } from "../sessions/index.js";
import type { PauseStore } from "../sessions/pause-store.js";
import { dmSessionKeyForIdentity, isGroupSessionKey, rawSessionKey } from "../sessions/keys.js";
import { writeRestartReasonFile } from "../restart-reason.js";
import { DEFAULT_MODEL, MODEL_ALIASES, sameModel } from "../models.js";
import { errorDetail, mcpOAuthNextStep } from "../i18n/error-detail.js";
import { formatDateTime, formatLocale, formatNumber, joinText, ownerT, raw, type OwnerT, type OwnerText } from "../i18n/index.js";
import { currentSessionModel, switchSessionModel, type ModelSwitchRefusal, type ProviderModelRules } from "./model-switch.js";
import { buildSessionCostReport } from "../costs.js";
import { usageDataDir } from "../usage/dir.js";
import { log } from "../logger.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { PetStore, PetUnreadableError, type PetState } from "../mcp/pet-store.js";
import { petMoodLabel, petStageLabel } from "../mcp/pet-labels.js";
import type { ExternalMcpServerStatus, McpLoginStart } from "../mcp/oauth.js";
import { McpOAuthError } from "../mcp/oauth-errors.js";
import { mergeMcpStatus, type McpLiveRead, type MergedMcpStatus } from "../mcp/status-merge.js";
import { ClaudeLoginManager } from "./claude-login.js";
import { getSubscriptionProfileMonitor } from "./subscription-profiles.js";
import { profileUsageReport } from "./profile-usage.js";
import { buildUsageReport } from "./usage.js";
import { limitsLogFor } from "../usage/limits-log.js";
import { TASKS_COMMAND } from "../channels/chat-commands.js";
import type { SessionTaskList } from "../web/tasks.js";
import { formatTaskList, startOfLocalDay } from "./tasks-command.js";
import { parseTodoArgs, runTodoCommand, todoUnavailable, todoUsage } from "./todo-command.js";
import { TodoStore } from "../todos/store.js";
import { RELAUNCH_ON_EXIT_ENV } from "../startup-errors.js";
import { inheritedEnv } from "../child-env.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { seesAllMemory } from "../workspace/memory-index.js";

/** Back up ~/.tomo/config.json before a programmatic rewrite. */
export { backupConfigFile } from "./model-switch.js";

/** The chat reply for a refused /model switch. */
function modelRefusalText(t: OwnerT<"commands">, reason: ModelSwitchRefusal, arg: string): OwnerText {
  switch (reason) {
    case "unknown_model": return t("model.unknown", { arg, aliases: Object.keys(MODEL_ALIASES).join(", "), direct: DEFAULT_MODEL });
    case "persist_failed": return t("model.persistFailed");
    // Only reachable with options /model does not pass.
    case "turn_in_flight": return t("model.turnInFlight");
    case "model_changed": return t("model.modelChanged");
    case "summon_active": return t("model.summonActive", { model: arg });
  }
}

export interface ChatCommandDeps {
  /** Tomo has begun to stop: a command must not restart it (Agent.stopping). */
  isStopping?: () => boolean;
  router: OwnerRouter;
  sessions: SessionStore;
  /** Shared with the Agent: paused groups are dropped at message receipt. */
  pauses: PauseStore;
  /** Shared with the Agent: per-session model overrides read at session create time. */
  modelOverrides: Map<string, string>;
  /** `provider/model` ids and what they mean for `/model` and `/summon` (model-switch.ts). Absent: none is accepted. */
  providerModels?: ProviderModelRules;
  closeForNewSession(key: string): void;
  /** Close a session whose conversation goes on in the next one (LiveSessionManager.closeToResume). */
  closeToResume(key: string): void;
  isSessionLive(key: string): boolean;
  /** Resolves to the number of human messages actually rewound, the earliest
   *  one's opening words, and whether a running turn had to be stopped first. */
  rewindSession(key: string, count: number): Promise<{ count: number; preview: string; stoppedTurn?: boolean; droppedMessages?: number; nothingToRewind?: boolean }>;
  queuePendingNote(sessionKey: string, note: string): void;
  getExternalMcpStatuses(sessionKey: string): ExternalMcpServerStatus[];
  startExternalMcpLogin(serverName: string): Promise<McpLoginStart>;
  /** The key's SDK-reported MCP connections: undefined with no live session, null when it did not answer. */
  readLiveMcpStatus(sessionKey: string): Promise<McpLiveRead>;
  /** Reconnect one MCP server on the key's live session (never creates one). */
  reconnectMcpServer(sessionKey: string, serverName: string): Promise<"reconnected" | "failed" | "busy" | "no-live-session">;
  /** One session's tasks from the web Tasks panel's board (`TaskBoard.listFor`);
   *  undefined when there is no board (web UI off). */
  listTasks(sessionKey: string, since: number): SessionTaskList | undefined;
  /** The session's sub-sessions that are working or wait on the owner, a line each (openTaskLines). */
  openSubsessions(sessionKey: string): OwnerText[];
  /** Send plain text to the owner's private DM (its reply target); false when there is none. */
  sendToOwnerDm(owner: OwnerConfig, text: OwnerText): Promise<boolean>;
  /** The todo store `/todo` reads and writes (tests); defaults to `<tomoHome>/data/todos`. */
  todoStore?: () => TodoStore;
  /** Read `groupPolicies` from the file again, as the guards do before they ask (sandbox-reload.ts). */
  refreshPolicies: () => void;
}

/** Handles slash commands typed in chat, wired to Channel.onCommand. */
export class ChatCommandHandler {
  private restoringConfig = false;
  /** Tomo is stopping: a /login let go of by its channel must not then restart it. */
  private stopped = false;
  private readonly claudeLogin = new ClaudeLoginManager();

  constructor(private readonly deps: ChatCommandDeps) {}

  /** True once /restore has begun: the Agent drops inbound messages until restart. */
  get isRestoring(): boolean {
    return this.restoringConfig;
  }

  stop(): void {
    this.stopped = true;
    this.claudeLogin.stop();
  }

  /** Every command reply goes out here: only translated text (or text marked `raw`) is accepted. */
  private async reply(channel: Channel, chatId: string, text: OwnerText): Promise<void> {
    await channel.send({ chatId, text });
  }

  async handle(channel: Channel, command: string, chatId: string, senderName: string, args?: string, senderId?: string): Promise<void> {
    const t = ownerT("commands");
    // The same admission as inbound messages (InboundDispatcher.enqueueMessage), checked
    // before resolving so a disallowed chat cannot touch routing state, and
    // silent: chats outside the allowlist never get a reply.
    if (!this.deps.router.isAllowed(channel.name, chatId)) {
      log.debug({ channel: channel.name, chat: redactChatIdForLog(chatId), command }, "Command blocked at receipt (not in allowlist)");
      return;
    }

    // In a group only the owner's commands count; anyone else's gets no reply
    // at all (it may be meant for another bot there). Fails closed with no owner.
    const inGroup = isGroupSessionKey(rawSessionKey(channel.name, chatId));
    if (inGroup && !this.isOwner(channel, senderId)) {
      log.info({ channel: channel.name, chat: redactChatIdForLog(chatId), command }, "Group command ignored (sender is not the owner)");
      return;
    }

    if (this.restoringConfig) {
      await this.reply(channel, chatId, t("restoring"));
      return;
    }

    // Check /login before resolving a session: a rejected group login must not
    // create or mutate a conversation entry as a side effect.
    if (command === "login") {
      await this.handleClaudeLogin(channel, chatId, senderId, args);
      return;
    }

    if (command === "mcp") {
      await this.handleExternalMcpCommand(channel, chatId, senderId, args);
      return;
    }

    if (command === "rewind") {
      await this.handleRewindCommand(channel, chatId, inGroup, args, senderId);
      return;
    }

    const { sessionKey: key } = this.deps.router.resolve(channel.name, chatId, false);

    if (command === TASKS_COMMAND) {
      await this.handleTasksCommand(channel, chatId, key, args, senderId);
      return;
    }

    if (command === "todo") {
      await this.handleTodoCommand(channel, chatId, key, args, senderId);
      return;
    }

    if (command === "summon" || command === "dismiss") {
      await this.handleSummonCommand(channel, command, chatId, senderName, senderId);
      return;
    }

    if (command === "pause" || command === "resume") {
      await this.handlePauseCommand(channel, command, chatId, senderName);
      return;
    }

    if (command === "new") {
      await this.handleNewCommand(channel, chatId, senderName, key, inGroup);
      return;
    }

    if (command === "model") {
      await this.handleModelCommand(channel, chatId, senderName, key, args, senderId);
      return;
    }

    if (command === "restore") {
      if (!this.isOwner(channel, senderId)) {
        log.info({ channel: channel.name, chatId, sender: senderName }, "/restore refused (sender is not the owner)");
        await this.reply(channel, chatId, !config.owner ? t("noOwner", { command: "restore" }) : t("restore.ownerOnly"));
        return;
      }
      await this.restoreConfigAndRestart(channel, chatId, key);
      return;
    }

    if (command === "pet") {
      await this.handlePetCommand(channel, chatId);
      return;
    }

    if (command === "cost") {
      await this.reply(channel, chatId, buildSessionCostReport(key, {
        usageDir: usageDataDir(config.tomoHome),
        wholeInstall: !inGroup && !!this.ownerFor(channel, senderId),
      }));
      return;
    }

    if (command === "usage") {
      await this.handleUsageCommand(channel, chatId, senderName, inGroup, senderId);
      return;
    }

    if (command === "status") {
      await this.handleStatusCommand(channel, chatId, key);
    }
  }

  /** /rewind: the owner's private conversation only. */
  private async handleRewindCommand(channel: Channel, chatId: string, inGroup: boolean, args: string | undefined, senderId?: string): Promise<void> {
    const t = ownerT("commands");
    const identity = this.ownerFor(channel, senderId);
    if (inGroup || !identity) {
      await this.reply(channel, chatId, t("dmOnly", { command: "rewind" }));
      return;
    }
    const arg = args?.trim() || "1";
    if (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg))) {
      await this.reply(channel, chatId, t("rewind.usage"));
      return;
    }
    let rewound: { count: number; preview: string; stoppedTurn?: boolean; droppedMessages?: number; nothingToRewind?: boolean };
    try {
      rewound = await this.deps.rewindSession(dmSessionKeyForIdentity(identity.name), Number(arg));
    } catch (err) {
      log.warn({ err }, "Session rewind failed");
      await this.reply(channel, chatId, t("rewind.failed", { error: errorDetail(err) }));
      return;
    }
    const dropped = rewound.droppedMessages ? t("rewind.dropped", { count: rewound.droppedMessages }) : "";
    if (rewound.nothingToRewind) {
      await this.reply(channel, chatId, t("rewind.nothing", { dropped }));
      return;
    }
    const target = rewound.preview ? t("rewind.target", { preview: rewound.preview }) : "";
    const moved = rewound.count > Number(arg) ? t("rewind.moved", { asked: arg }) : "";
    const stopped = rewound.stoppedTurn ? t("rewind.stopped", { dropped }) : "";
    await this.reply(channel, chatId, t("rewind.done", { count: rewound.count, target, moved, stopped }));
  }

  private async handleNewCommand(channel: Channel, chatId: string, senderName: string, key: string, inGroup: boolean): Promise<void> {
    const t = ownerT("commands");
    // A summoned group's turns run on the owner's dm: session: /new there would
    // start the owner's private conversation over from a group chat.
    if (inGroup && this.deps.router.getSummonedIdentity(channel.name, chatId) !== undefined) {
      await this.reply(channel, chatId, t("newSummoned"));
      return;
    }
    this.deps.closeForNewSession(key);
    this.deps.sessions.clearSdkSessionId(key);
    // Where the new conversation begins, for the runtime hand-off's first
    // switch (SessionEntry.startSeq). Only with the OpenCode runtime on.
    if (config.runtimes.opencode.enabled) {
      try {
        this.deps.sessions.markConversationStart(key);
      } catch (err) {
        log.warn({ err, key }, "Could not record where the new conversation begins");
      }
    }
    log.info({ channel: channel.name, chatId, sender: senderName }, "New session started via /new");
    await this.reply(channel, chatId, t("newSession"));
  }

  /** /model: the owner only, from any chat. */
  private async handleModelCommand(channel: Channel, chatId: string, senderName: string, key: string, args: string | undefined, senderId?: string): Promise<void> {
    const t = ownerT("commands");
    if (!this.isOwner(channel, senderId)) {
      log.info({ channel: channel.name, chatId, sender: senderName }, "/model refused (sender is not the owner)");
      await this.reply(channel, chatId, !config.owner ? t("noOwner", { command: "model" }) : t("model.ownerOnly"));
      return;
    }
    const arg = args?.trim();
    if (!arg) {
      const current = currentSessionModel(this.deps.modelOverrides, key);
      const lines = [t("model.current", { model: current })];
      for (const [shortName, fullName] of Object.entries(MODEL_ALIASES)) {
        lines.push(sameModel(fullName, current) ? t("model.aliasActive", { alias: shortName, model: fullName }) : t("model.alias", { alias: shortName, model: fullName }));
      }
      // The models of the other runtime this conversation may be put on (none unless it is the owner's and the runtime is on).
      for (const model of this.deps.providerModels?.listed(key) ?? []) {
        lines.push(sameModel(model, current) ? t("model.listedActive", { model }) : t("model.listed", { model }));
      }
      lines.push(t("model.directIds", { example: DEFAULT_MODEL }));
      await this.reply(channel, chatId, joinText(lines));
      return;
    }

    // /model switches at once, with no turn-in-flight check.
    const outcome = switchSessionModel({ modelOverrides: this.deps.modelOverrides,
      closeToResume: (sessionKey) => this.deps.closeToResume(sessionKey),
      ...(this.deps.providerModels ? { providerModels: this.deps.providerModels } : {}) }, key, arg);
    if (!outcome.ok) {
      await this.reply(channel, chatId, modelRefusalText(t, outcome.reason, arg));
      return;
    }
    const resolved = outcome.model;
    log.info({ channel: channel.name, chatId, model: resolved }, "Model switched via /model");
    await this.reply(channel, chatId, t("model.switched", { model: resolved }));
  }

  private async handlePetCommand(channel: Channel, chatId: string): Promise<void> {
    const t = ownerT("commands");
    const store = new PetStore(join(config.tomoHome, "data", "pet.json"));
    let pet: PetState | null;
    try {
      pet = store.load();
    } catch (err) {
      if (!(err instanceof PetUnreadableError)) throw err;
      // Shown as no pet, and nothing is written over the file.
      log.warn({ err, file: err.petPath }, "/pet: pet.json could not be read");
      pet = null;
    }
    if (!pet) {
      await this.reply(channel, chatId, t("pet.none"));
      return;
    }

    pet = store.tick(pet);
    store.save(pet);

    const ageDays = Math.max(0, Math.floor(
      (Date.now() - new Date(pet.born_at).getTime()) / (24 * 60 * 60 * 1000),
    ));
    const lines = [
      t("pet.title", { name: pet.name, species: pet.species }),
      t("pet.stageLine", { count: ageDays, stage: petStageLabel(t, pet.stage), mood: petMoodLabel(t, store.computeMood(pet)) }),
      t("pet.hungerLine", { hunger: Math.round(pet.hunger), happiness: Math.round(pet.happiness) }),
      t("pet.energyLine", { energy: Math.round(pet.energy), health: Math.round(pet.health) }),
      t("pet.bondLine", { bond: store.effectiveAffection(pet), mistakes: pet.care_mistakes }),
    ];

    if (pet.sleeping && pet.sleep_until) {
      lines.push(t("pet.sleeping", { until: formatDateTime(new Date(pet.sleep_until).getTime()) }));
    } else if (pet.recovering) {
      lines.push(t("pet.recovering"));
    }

    await this.reply(channel, chatId, joinText(lines));
  }

  private async handleUsageCommand(channel: Channel, chatId: string, senderName: string, inGroup: boolean, senderId?: string): Promise<void> {
    const t = ownerT("commands");
    // /usage shows account-wide plan, utilization and caps, so it is gated
    // like /login: the owner's private DM only, refused in a group even to
    // the owner (/model and /restore only check the sender).
    if (inGroup) {
      await this.reply(channel, chatId, t("dmOnly", { command: "usage" }));
      return;
    }
    const usageIdentity = this.ownerFor(channel, senderId);
    if (!usageIdentity) {
      log.info({ channel: channel.name, chatId, sender: senderName }, "/usage refused (sender is not the owner)");
      await this.reply(channel, chatId, !config.owner ? t("noOwnerRetry", { command: "usage" }) : t("usage.ownerOnly"));
      return;
    }
    const monitor = getSubscriptionProfileMonitor();
    if (monitor) {
      await monitor.refresh();
      await this.reply(channel, chatId, profileUsageReport(monitor));
      return;
    }
    await this.reply(channel, chatId, await buildUsageReport({
      authMethod: config.auth.method,
      onData: (data) => { void limitsLogFor(config.tomoHome).recordOAuthUsage(data); },
    }));
  }

  private async handleStatusCommand(channel: Channel, chatId: string, key: string): Promise<void> {
    const t = ownerT("commands");
    const model = currentSessionModel(this.deps.modelOverrides, key);
    const session = this.deps.sessions.get(key);
    const entry = this.deps.sessions.getEntry(key);

    const locale = formatLocale();
    const lines: OwnerText[] = [];
    lines.push(t("status.title"));
    lines.push(t("status.session", { key }));
    lines.push(t("status.channel", { channel: channel.name }));
    const summoned = this.deps.router.getSummonedIdentity(channel.name, chatId);
    if (summoned) lines.push(t("status.summoned", { identity: summoned }));
    if (this.deps.pauses.isPaused(rawSessionKey(channel.name, chatId))) {
      lines.push(t("status.paused"));
    }
    lines.push(t("status.model", { model }));
    lines.push(this.deps.isSessionLive(key) ? t("status.liveYes") : t("status.liveNo"));

    // From the transcript file: the in-memory session holds only the recent tail.
    const msgCount = this.deps.sessions.countRecentUserMessages(key);
    lines.push(t("status.messages", { count: msgCount }));

    if (session.createdAt) {
      lines.push(t("status.created", { at: formatDateTime(session.createdAt, locale) }));
    }
    if (session.updatedAt) {
      lines.push(t("status.lastActive", { at: formatDateTime(session.updatedAt, locale) }));
    }

    if (entry?.stats) {
      const s = entry.stats;
      lines.push(t("status.queries", { count: s.totalQueries }));
      lines.push(t("status.cost", { cost: `$${s.totalCostUsd.toFixed(4)}` }));
      lines.push(t("status.tokens", { input: formatNumber(s.totalInputTokens, locale), output: formatNumber(s.totalOutputTokens, locale) }));
      if (s.contextMax > 0) {
        lines.push(t("status.context", {
          percent: `${((s.contextUsed / s.contextMax) * 100).toFixed(0)}%`,
          used: formatNumber(s.contextUsed, locale), max: formatNumber(s.contextMax, locale),
        }));
      }
    }

    await this.reply(channel, chatId, joinText(lines));
  }

  /**
   * /tasks (alias /task), answered by the harness: the chat's own session's
   * list. A group never sees another session's tasks, except summoned with the
   * owner as sender, when the owner's list goes to their DM (groupScope). The
   * owner's list starts with tasks working or waiting on them; `all` lists
   * everything that ended today.
   */
  private async handleTasksCommand(channel: Channel, chatId: string, resolvedKey: string, args: string | undefined, senderId?: string): Promise<void> {
    const t = ownerT("commands");
    const arg = args?.trim().toLowerCase() ?? "";
    if (arg !== "" && arg !== "all") {
      await this.reply(channel, chatId, t("tasks.usage"));
      return;
    }
    const scope = this.groupScope(channel, chatId, senderId);
    const key = scope?.key ?? resolvedKey;
    const now = Date.now();
    const list = this.deps.listTasks(key, startOfLocalDay(now));
    // The owner's sub-sessions, only where the reply goes to their private chat.
    const open = key === this.deps.router.ownerSessionKey() ? this.deps.openSubsessions(key) : [];
    if (!list && open.length === 0) {
      await this.reply(channel, chatId, t("tasks.unavailable"));
      return;
    }
    const parts = [joinText(open)];
    if (!list) parts.push(t("tasks.unavailable"));
    else if (open.length === 0 || list.running.length > 0 || list.ended.length > 0) parts.push(formatTaskList(list, { now, all: arg === "all", locale: formatLocale() }));
    if (open.length > 0) parts.push(t("tasks.subsessionHint"));
    const text = joinText(parts.filter(Boolean), "\n\n");
    if (scope?.ownerDm) {
      await this.replyViaOwnerDm(channel, chatId, scope.ownerDm, text, "/tasks: could not send the list to the owner's DM");
      return;
    }
    await this.reply(channel, chatId, text);
  }

  /** /todo, answered by the harness: scoped and routed as /tasks (groupScope). */
  private async handleTodoCommand(channel: Channel, chatId: string, resolvedKey: string, args: string | undefined, senderId?: string): Promise<void> {
    const parsed = parseTodoArgs(args);
    if (!parsed) {
      await this.reply(channel, chatId, todoUsage());
      return;
    }
    // In a group the sender is the owner (handle() ignores anyone else's commands).
    const scope = this.groupScope(channel, chatId, senderId);
    const key = scope?.key ?? resolvedKey;
    let text: OwnerText;
    try {
      const store = this.deps.todoStore?.() ?? new TodoStore();
      text = runTodoCommand(parsed, { store, scopeKey: key, now: Date.now() });
    } catch (err) {
      log.warn({ err }, "/todo failed");
      text = todoUnavailable(errorDetail(err));
    }
    if (scope?.ownerDm) {
      await this.replyViaOwnerDm(channel, chatId, scope.ownerDm, text, "/todo: could not send the reply to the owner's DM");
      return;
    }
    await this.reply(channel, chatId, text);
  }

  /**
   * The scope of a group's /tasks or /todo: its own key, or, summoned with the
   * owner as sender, the owner's `dm:` key with `ownerDm` set (the answer goes
   * via `replyViaOwnerDm`, never the group). Undefined outside a group.
   */
  private groupScope(channel: Channel, chatId: string, senderId?: string): { key: string; ownerDm?: OwnerConfig } | undefined {
    const groupKey = rawSessionKey(channel.name, chatId);
    if (!isGroupSessionKey(groupKey)) return undefined;
    const owner = this.ownerFor(channel, senderId);
    const summoned = this.deps.router.getSummonedIdentity(channel.name, chatId);
    if (owner && summoned !== undefined && summoned === owner.name.toLowerCase()) {
      return { key: dmSessionKeyForIdentity(owner.name), ownerDm: owner };
    }
    return { key: groupKey };
  }

  /** Sends `text` to the owner's private DM; the group gets one content-free line. */
  private async replyViaOwnerDm(channel: Channel, chatId: string, owner: OwnerConfig, text: OwnerText, failureLog: string): Promise<void> {
    const t = ownerT("commands");
    let sent = false;
    try { sent = await this.deps.sendToOwnerDm(owner, text); } catch (err) {
      log.warn({ err }, failureLog);
    }
    await this.reply(channel, chatId, sent ? t("sentToDm") : t("dmUnreachable"));
  }

  /**
   * /summon pulls the owner's dm: session into a group: group messages run on
   * it (full context) while turn output goes to the owner's DM; replies to the
   * group need an explicit send_message to the group key.
   */
  private async handleSummonCommand(
    channel: Channel,
    command: "summon" | "dismiss",
    chatId: string,
    senderName: string,
    senderId?: string,
  ): Promise<void> {
    const t = ownerT("commands");
    const rawKey = rawSessionKey(channel.name, chatId);
    if (!isGroupSessionKey(rawKey)) {
      await this.reply(channel, chatId, t("groupOnly", { command }));
      return;
    }
    if (!this.deps.router.isAllowed(channel.name, chatId)) {
      log.debug({ channel: channel.name, chat: redactChatIdForLog(chatId) }, `/${command} blocked (group not in allowlist)`);
      return;
    }

    // A group's title is its members' words, and goes into the notes below.
    const groupLabel = neutralizeTomoEventTags(this.deps.sessions.getEntry(rawKey)?.chatTitle ?? rawKey);

    if (command === "dismiss") {
      const summoned = this.deps.router.getSummonedIdentity(channel.name, chatId);
      if (!summoned) {
        await this.reply(channel, chatId, t("summon.noneHere"));
        return;
      }
      this.deps.router.dismissGroup(channel.name, chatId);
      // Read now: another write before the reply below must not change the answer.
      const unsaved = this.deps.router.summonsUnsaved();
      this.deps.queuePendingNote(
        dmSessionKeyForIdentity(summoned),
        formatTomoEvent(
          "dismiss",
          `You have been dismissed from the group "${groupLabel}" — its messages no longer reach this session, and the group's own Tomo session has taken back over.`,
          { name: rawKey },
        ),
      );
      await this.reply(channel, chatId, t("summon.dismissed"));
      await this.replyNotSaved(channel, chatId, unsaved);
      return;
    }

    // handle() ignores a group command from anyone but the owner, so this
    // only fails if the owner config changed in between: stay silent then too.
    const identity = this.ownerFor(channel, senderId);
    if (!identity) return;

    const already = this.deps.router.getSummonedIdentity(channel.name, chatId);
    if (already) {
      await this.reply(channel, chatId, t("summon.already", { identity: already }));
      return;
    }

    // Without `runtimes.opencode.groups` an OpenCode session would refuse a
    // group's turn, so the summon is refused here, where the owner can act.
    if (this.deps.providerModels?.servesSummons?.() !== true && this.deps.providerModels?.sessionOn(dmSessionKeyForIdentity(identity.name))) {
      log.info({ channel: channel.name, chatId, identity: identity.name }, "/summon refused (the owner's conversation runs on OpenCode)");
      await this.reply(channel, chatId, t("summon.otherRuntime"));
      return;
    }

    // The owner's DM shows a group all of shared memory (its shared prompt):
    // a group whose policy opens only part of it is not summoned there.
    this.deps.refreshPolicies();
    if (!seesAllMemory(resolveGroupPolicy(rawKey, config).barred.memory)) {
      log.info({ channel: channel.name, chatId }, "/summon refused (the group's policy limits which memory it sees)");
      await this.reply(channel, chatId, t("summon.memoryLimited"));
      return;
    }

    this.deps.router.summonGroup(channel.name, chatId);
    const unsaved = this.deps.router.summonsUnsaved();
    const expiryNote = config.summonExpiryMinutes > 0
      ? ` or after ${config.summonExpiryMinutes} minutes of group inactivity`
      : "";
    this.deps.queuePendingNote(
      dmSessionKeyForIdentity(identity.name),
      formatTomoEvent(
        "summon",
        `${ownerDisplayName(identity)} summoned you into the group chat "${groupLabel}" (${rawKey}). Until dismissed${expiryNote}, messages from that group arrive in this session tagged [group ...] with the sender's name. To reply in the group, call send_message with mode "direct" and target "${rawKey}" — compose the reply yourself, with your context. Plain text you output goes to ${ownerDisplayName(identity)}'s private DM, not the group. Everyone in the group can read what you send it — keep private memory and DM context out of group-facing messages.`,
        { name: rawKey },
      ),
    );
    log.info({ channel: channel.name, chatId, identity: identity.name, sender: senderName }, "Group summoned via /summon");
    await this.reply(channel, chatId, expiryNote
      ? t("summon.summonedExpiry", { owner: ownerDisplayName(identity), minutes: config.summonExpiryMinutes })
      : t("summon.summoned", { owner: ownerDisplayName(identity) }));
    await this.replyNotSaved(channel, chatId, unsaved);
  }

  /**
   * /pause drops a group's inbound messages at receipt (nothing reaches the
   * agent or transcript) until /resume; group-only, owner-only. Commands still
   * flow, which is how /resume gets through.
   */
  private async handlePauseCommand(
    channel: Channel,
    command: "pause" | "resume",
    chatId: string,
    senderName: string,
  ): Promise<void> {
    const t = ownerT("commands");
    const rawKey = rawSessionKey(channel.name, chatId);
    if (!isGroupSessionKey(rawKey)) {
      await this.reply(channel, chatId, t("groupOnly", { command }));
      return;
    }

    if (command === "pause") {
      // Not `isPaused`: a group whose pause is unknown is paused for real (in memory) by a /pause.
      if (this.deps.pauses.state(rawKey) === "paused") {
        await this.reply(channel, chatId, t("pause.already"));
        return;
      }
      this.deps.pauses.pause(rawKey, senderName);
      const unsaved = this.deps.pauses.unsavedReason();
      log.info({ channel: channel.name, chatId, sender: senderName }, "Group paused via /pause");
      await this.reply(channel, chatId, t("pause.paused"));
      await this.replyNotSaved(channel, chatId, unsaved);
      return;
    }

    if (!this.deps.pauses.resume(rawKey)) {
      await this.reply(channel, chatId, t("pause.notPaused"));
      return;
    }
    const unsaved = this.deps.pauses.unsavedReason();
    log.info({ channel: channel.name, chatId, sender: senderName }, "Group resumed via /resume");
    await this.reply(channel, chatId, t("pause.resumed"));
    await this.replyNotSaved(channel, chatId, unsaved);
  }

  /** After a /pause, /resume, /summon or /dismiss whose change is not on disk: until when it holds, and why. */
  private async replyNotSaved(channel: Channel, chatId: string, unsaved: UnsavedReason | undefined): Promise<void> {
    if (unsaved === undefined) return;
    const t = ownerT("commands");
    await this.reply(channel, chatId, unsaved === "unreadable" ? t("notSavedUnreadable") : t("notSaved"));
  }

  /** Gate for config-mutating commands (/model, /restore): the sender must be
   *  the owner on this channel. Fails closed: with no owner configured nobody
   *  passes. */
  private isOwner(channel: Channel, senderId?: string): boolean {
    return this.deps.router.isOwnerSender(channel.name, senderId);
  }

  /** The owner, when this sender is the owner on this channel (fails closed). */
  private ownerFor(channel: Channel, senderId?: string): OwnerConfig | undefined {
    return this.deps.router.isOwnerSender(channel.name, senderId) ? this.deps.router.owner() : undefined;
  }

  private async handleClaudeLogin(
    channel: Channel,
    chatId: string,
    senderId?: string,
    args?: string,
  ): Promise<void> {
    const t = ownerT("commands");
    const rawKey = rawSessionKey(channel.name, chatId);
    if (isGroupSessionKey(rawKey)) {
      await this.reply(channel, chatId, t("dmOnly", { command: "login" }));
      return;
    }

    const identity = this.ownerFor(channel, senderId);
    if (!identity) {
      log.warn({ channel: channel.name, chatId }, "/login refused (sender is not the owner)");
      // /login changes Claude credentials: only the owner. With no owner
      // configured the reply points at the setup path.
      await this.reply(channel, chatId, !config.owner ? t("noOwnerRetry", { command: "login" }) : t("login.ownerOnly"));
      return;
    }

    if (config.auth.profiles) {
      const commands = config.auth.profiles.map(({ name }) => `tomo login --profile '${name}'`).join("\n");
      await this.reply(channel, chatId, t("login.profiles", { commands }));
      return;
    }

    const arg = args?.trim() ?? "";
    if (arg.toLowerCase() === "cancel") {
      const cancelled = this.claudeLogin.cancel(identity.name);
      await this.reply(channel, chatId, cancelled ? t("login.cancelled") : t("login.noneWaiting"));
      return;
    }

    try {
      if (!arg) {
        const { url, reused } = await this.claudeLogin.start(identity.name);
        await this.reply(channel, chatId, joinText([
          reused ? t("login.alreadyWaiting") : t("login.started"),
          raw(url),
          t("login.instructions"),
        ]));
        return;
      }

      const completion = await this.claudeLogin.complete(identity.name, arg);
      const reason = completion.verified
        ? "Claude login refreshed via owner DM"
        : "Claude login refreshed via owner DM; verification probe failed";
      // Attributed to the owner's DM session, so the post-restart notice goes there.
      writeRestartReasonFile(RESTART_REASON_FILE, {
        reason,
        sessionKey: dmSessionKeyForIdentity(identity.name),
      });
      await this.reply(channel, chatId, completion.verified
        ? t("login.verified")
        : completion.verificationError ? t("login.unverifiedDetail", { error: errorDetail(completion.verificationFailure ?? completion.verificationError) }) : t("login.unverified"));
      this.scheduleRestart();
    } catch (err) {
      const detail = errorDetail(err);
      log.warn({ err, identity: identity.name }, "Claude login command failed");
      await this.reply(channel, chatId, t("login.failed", { error: detail }));
    }
  }

  private async handleExternalMcpCommand(
    channel: Channel,
    chatId: string,
    senderId?: string,
    args?: string,
  ): Promise<void> {
    const t = ownerT("commands");
    const rawKey = rawSessionKey(channel.name, chatId);
    if (isGroupSessionKey(rawKey)) {
      await this.reply(channel, chatId, t("dmOnly", { command: "mcp" }));
      return;
    }

    const identity = this.ownerFor(channel, senderId);
    if (!identity) {
      log.warn({ channel: channel.name, chatId }, "/mcp refused (sender is not the owner)");
      await this.reply(channel, chatId, !config.owner ? t("noOwnerRetry", { command: "mcp" }) : t("mcp.ownerOnly"));
      return;
    }

    const arg = args?.trim() ?? "";
    const sessionKey = dmSessionKeyForIdentity(identity.name);
    if (!arg) {
      const live = await this.deps.readLiveMcpStatus(sessionKey);
      const rows = mergeMcpStatus(live, this.deps.getExternalMcpStatuses(sessionKey));
      if (rows.length === 0) {
        await this.reply(channel, chatId, live === undefined ? t("mcp.noneNoSession") : t("mcp.none"));
        return;
      }
      const header = live === undefined ? t("mcp.headerNoSession") : live === null ? t("mcp.headerNoReport") : t("mcp.header");
      await this.reply(channel, chatId, joinText([header, ...rows.map((row) => formatMergedMcpStatus(t, row))]));
      return;
    }

    const reconnectServer = /^reconnect\s+(\S+)$/i.exec(arg)?.[1];
    if (reconnectServer !== undefined) {
      const outcome = await this.deps.reconnectMcpServer(sessionKey, reconnectServer);
      await this.reply(channel, chatId, outcome === "reconnected" ? t("mcp.reconnected", { server: reconnectServer })
        : outcome === "no-live-session" ? t("mcp.reconnectNoSession")
        : outcome === "busy" ? t("mcp.reconnectBusy")
        : t("mcp.reconnectFailed", { server: reconnectServer }));
      return;
    }

    const serverName = /^login\s+(\S+)$/i.exec(arg)?.[1];
    if (serverName === undefined) {
      await this.reply(channel, chatId, t("mcp.usage"));
      return;
    }

    try {
      const login = await this.deps.startExternalMcpLogin(serverName);
      await this.reply(channel, chatId, joinText([
        login.reused ? t("mcp.loginWaiting", { server: serverName }) : t("mcp.loginStarted", { server: serverName }),
        raw(login.url),
        t("mcp.loginInstructions"),
      ]));
    } catch (err) {
      log.warn({ err, serverName }, "External MCP login command failed");
      const failed = t("mcp.loginFailed", { error: errorDetail(err) });
      await this.reply(channel, chatId, err instanceof McpOAuthError ? joinText([failed, mcpOAuthNextStep(err, serverName)]) : failed);
    }
  }

  /** Tomo is stopping (or stopped): a restart now would undo a `tomo stop`. */
  private get stopping(): boolean {
    return this.stopped || this.deps.isStopping?.() === true;
  }

  private scheduleRestart(): void {
    if (this.stopping) {
      log.info("Not restarting after a command: Tomo is stopping");
      return;
    }
    if (process.env.NODE_ENV === "test") return;
    setTimeout(() => {
      if (this.stopping) {
        log.info("Not restarting after a command: Tomo is stopping");
        return;
      }
      const cli = process.argv[1];
      if (!cli) {
        // No CLI to run `tomo restart`: stop, exiting non-zero so the
        // LaunchAgent (which restarts only on failure) brings Tomo back.
        process.env[RELAUNCH_ON_EXIT_ENV] = "1";
        process.kill(process.pid, "SIGTERM");
        return;
      }
      const child = spawn(process.execPath, [cli, "restart"], {
        detached: true,
        stdio: "ignore",
        env: inheritedEnv(),
      });
      // A spawn that fails reports here, and an unheard 'error' would take the daemon down mid-turn.
      child.once("error", (err) => log.error({ err }, "Could not start `tomo restart`"));
      child.unref();
    }, 100);
  }

  private async restoreConfigAndRestart(channel: Channel, chatId: string, sessionKey: string): Promise<void> {
    const t = ownerT("commands");
    if (!existsSync(CONFIG_BACKUP_PATH)) {
      await this.reply(channel, chatId, t("restore.noBackup"));
      return;
    }

    try {
      mkdirSync(dirname(CONFIG_PATH), { recursive: true });
      // Under the shared config lock, and published atomically (temp file +
      // rename): `tomo config` or another daemon writer must never observe or
      // merge into a half-copied file, nor write over the restore.
      withConfigLockSync(CONFIG_PATH, () => {
        writeFileAtomicSync(rewriteTargetSync(CONFIG_PATH), readFileSync(CONFIG_BACKUP_PATH, "utf-8"), { mode: 0o600 });
      });

      const reason = "Restored ~/.tomo/config.json from ~/.tomo/config.json.bak";
      // Attribute the session that issued /restore so the post-restart notice
      // routes back to it.
      writeRestartReasonFile(RESTART_REASON_FILE, { reason, sessionKey });

      this.restoringConfig = true;
      await this.reply(channel, chatId, t("restore.done"));

      this.scheduleRestart();
    } catch (err) {
      log.warn({ err }, "/restore failed");
      await this.reply(channel, chatId, t("restore.failed", { error: errorDetail(err) }));
    }
  }
}

function liveLabel(t: OwnerT<"commands">, live: MergedMcpStatus["live"]): OwnerText {
  switch (live) {
    case "connected": return t("mcp.live.connected");
    case "failed": return t("mcp.live.failed");
    case "needs-auth": return t("mcp.live.needsAuth");
    case "pending": return t("mcp.live.pending");
    case "disabled": return t("mcp.live.disabled");
    case "no-live-session": return t("mcp.live.noLiveSession");
    case "unknown": return t("mcp.live.unknown");
    case "not-reported": return t("mcp.live.notReported");
  }
}

function formatMergedMcpStatus(t: OwnerT<"commands">, row: MergedMcpStatus): OwnerText {
  const parts: OwnerText[] = [liveLabel(t, row.live)];
  if (row.oauth) {
    const expiry = row.oauth.expiresAt !== undefined ? formatDateTime(row.oauth.expiresAt) : undefined;
    if (row.oauth.state === "ready") parts.push(expiry ? t("mcp.tokenUntil", { at: expiry }) : t("mcp.tokenReady"));
    else if (row.oauth.state === "auth-pending") parts.push(t("mcp.signInPending"));
    else if (row.oauth.state === "auth-failed") parts.push(row.oauth.lastError ? t("mcp.authFailedDetail", { error: errorDetail(row.oauth.lastError) }) : t("mcp.authFailed"));
    else parts.push(t("mcp.loginRequired"));
  } else if (row.configured) parts.push(t("mcp.noOAuth"));
  else parts.push(t("mcp.sessionProvided"));
  const failure = row.oauth?.state === "auth-failed" ? row.oauth.lastError : undefined;
  if (row.action === "login" && failure) parts.push(mcpOAuthNextStep(failure, row.name));
  else if (row.action === "login") parts.push(row.configured ? t("mcp.loginCommand", { name: row.name }) : t("mcp.signInRequired"));
  if (row.action === "reconnect") parts.push(t("mcp.reconnectCommand", { name: row.name }));
  return t("mcp.row", { name: row.name, parts: joinText(parts, " · ") });
}
