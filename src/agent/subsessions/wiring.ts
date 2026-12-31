import { randomBytes } from "node:crypto";
import { ownerSaidLately } from "../../sessions/owner-said.js";
import { join } from "node:path";
import type { AllDeps } from "../../all-deps.js";
import type { Channel } from "../../channels/types.js";
import type { WebSubsessionAccess, WebSubsessionScope } from "../../channels/web.js";
import { decisionView } from "../../channels/web-decisions.js";
import { config } from "../../config.js";
import { EFFORT_LEVELS, type EffortLevel } from "../../config/models.js";
import { redactionReady } from "../../credentials/redactor.js";
import { ownerT, type OwnerText } from "../../i18n/index.js";
import { log } from "../../logger.js";
import { resolveModelName } from "../../models.js";
import { resolveGroupPolicy } from "../../permissions/group-policy.js";
import type { OwnerRouter } from "../../router.js";
import type { SessionStore } from "../../sessions/index.js";
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, taskIdFromSessionKey } from "../../sessions/keys.js";
import { projectOf } from "../../spaces/project.js";
import { markOwnerAudience } from "../../tomo-event.js";
import type { UsageLedger } from "../../usage/ledger.js";
import type { QuotaGateReader } from "../../usage/limits-log.js";
import { watchBus } from "../../watch/bus.js";
import { webSessionId } from "../../web/owner.js";
import { subsessionDetail, subsessionList, subsessionSearch, subsessionView, type SubsessionLive, type SubsessionViewer } from "../../web/subsessions-view.js";
import type { AcpBackend } from "../acp/backend.js";
import type { TaskBridgeHost } from "../acp/task-bridge-server.js";
import { createTaskBridgeHost } from "../acp/task-bridge-wiring.js";
import { acpPlaceNow, createAcpBackend, removeAcpScratchNow } from "../acp/wiring.js";
import type { LiveSessionManager } from "../live-session-manager.js";
import { createManagedBackend } from "../managed/wiring.js";
import type { OwnerQuestions } from "../owner-questions.js";
import { INTERRUPTED_NOTE_MARKER, type PendingNotesQueue } from "../pending-notes-queue.js";
import { profileQuotaReading } from "../profile-usage.js";
import type { SessionContext } from "../sdk-options.js";
import type { createSessionRuntime } from "../session-runtime.js";
import { getSubscriptionProfileMonitor } from "../subscription-profiles.js";
import { isSilentReply } from "../text-utils.js";
import { turnRan, type TurnOutcome } from "../turn-outcome.js";
import type { TurnRunner } from "../turn-runner.js";
import { createTaskCronLink } from "./cron-link.js";
import type { TurnFailure } from "./failure.js";
import { buildSubsessionPrompt } from "./prompt.js";
import { PullRequestClient } from "./pull-request-client.js";
import { PullRequestWatch } from "./pull-request-watch.js";
import { CommandQueue } from "../command-queue.js";
import { systemSource } from "../../machine/source.js";
import { SubsessionService } from "./service.js";
import type { SubsessionServiceDeps, TaskTurnOutcome } from "./service-types.js";
import { SubsessionStore } from "./store.js";
import type { SubsessionRecord } from "./types.js";
import type { SubsessionWakes } from "./wakes.js";

export interface SubsessionWiringDeps {
  sessions: Pick<SessionStore, "registryReadable" | "hasSessionLink" | "ensureEntry" | "clearSdkSessionId" | "listActiveEntries" | "getEntry" | "get">;
  router: Pick<OwnerRouter, "ownerSessionKey">;
  usageLedger: UsageLedger;
  quotaGate: QuotaGateReader;
  turnRunner: Pick<TurnRunner, "runTurn">;
  liveSessionManager: Pick<LiveSessionManager, "lastResult" | "stopTurn" | "hasTurnInFlight" | "closeToResume" | "hasLiveSession" | "liveSession" | "stopTurnsForGood">;
  pendingNotesQueue: Pick<PendingNotesQueue, "queueNoteWith" | "withdrawNote" | "hasNote" | "persistNow" | "moveNotesWith">;
  wakes: Pick<SubsessionWakes, "mirror" | "message">;
  opencodeTasks: ReturnType<typeof createSessionRuntime>["tasks"];
  taskScopeIsGroup: (key: string) => boolean;
  /** A task's parent key, read where `taskScopeIsGroup` reads it (this wiring's `service`), so the two never disagree. */
  parentKeyOf: (taskKey: string) => string | undefined;
  /** TurnOrigins.of. */
  turnOrigin: (key: string) => string | undefined;
  enqueueForSession: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  resolveDeliveryTargetForSession: (sessionKey: string, source: string) => { channel: Channel; chatId: string } | undefined;
  /** Say `text` in a space's feed (SpaceFeed.post): recorded, then pushed. */
  postToSpace: (spaceKey: string, text: string) => void;
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  queuePendingNote: (key: string, note: string) => boolean;
  runRelayTurn: (body: string, parentKey: string, turnKind: OwnerText, taskId?: string) => Promise<void>;
  questions: NonNullable<SubsessionServiceDeps["questions"]> & Pick<OwnerQuestions, "onTaskPage" | "choiceForTask" | "taskQuestionView">;
  hasBackgroundWork: (key: string) => boolean;
  isStopping: () => boolean;
  /** Files a report attachment (SubsessionServiceDeps.fileAttachment). */
  fileAttachment: NonNullable<SubsessionServiceDeps["fileAttachment"]>;
  discardAttachments: NonNullable<SubsessionServiceDeps["discardAttachments"]>;
}

/**
 * Names a project's tasks for a view: its conversation and title, undefined for a key that is no project.
 * One spaces read per key for the view it is made for.
 */
function projectNamer(): NonNullable<SubsessionViewer["projects"]> {
  const known = new Map<string, { sessionId: string; title: string } | undefined>();
  return (key) => {
    if (!known.has(key)) {
      const project = projectOf(key);
      known.set(key, project ? { sessionId: webSessionId(key), title: project.title } : undefined);
    }
    return known.get(key);
  };
}

/**
 * Wires `SubsessionService`, its managed/ACP backends, pull-request watch,
 * task-turn execution, and the owner's web Tasks rail adapter.
 */
export class SubsessionWiring {
  readonly service: SubsessionService | undefined;
  private acpTasks: { backend: AcpBackend; bridges: TaskBridgeHost } | undefined;
  private pullRequests: PullRequestWatch | undefined;
  /** The tasks' shell commands, one at a time while memory is short. */
  readonly commands = new CommandQueue({
    strain: () => this.machine.strain(),
    hasOwnersWords: (key) => this.service?.hasOwnersWords(key) === true,
    changed: () => this.tellListeners(),
  });
  private readonly machine = systemSource();
  private detachTaskCompactions: (() => void) | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: SubsessionWiringDeps) {
    if (!config.subsessions.enabled) return;
    const service = this.createService();
    this.service = service;
    this.pullRequests = new PullRequestWatch({
      tasks: () => {
        const scope = this.deps.router.ownerSessionKey();
        if (!scope) return [];
        if (!service.available()) throw new Error("the sub-session table is not available");
        // The owner's own and their projects': what the owner's task list can show.
        const records = service.ownerReach(scope);
        const shown = new Set(subsessionList(records, { scope, projects: projectNamer() }, Date.now(), () => false).map((task) => task.id));
        return records.filter((record) => shown.has(record.id));
      },
      client: new PullRequestClient(),
      changed: () => this.tellListeners(),
      notTheTasks: (id, url) => service.forgetPullRequest(id, url),
    });
    this.detachTaskCompactions = watchBus.subscribe((event) => {
      if (event.type !== "compact" || event.trigger !== "auto" || !event.sessionKey || !isTaskSessionKey(event.sessionKey)) return;
      service.noteAutoCompaction(event.sessionKey, { before: event.preTokens, after: event.postTokens });
    });
  }

  private tellListeners(): void {
    for (const listener of this.listeners) listener();
  }

  /** A limit on tasks was changed while running: what a higher one lets start, starts now. */
  limitsChanged(): void {
    this.service?.schedule();
  }

  /** A browser just read the sub-sessions. */
  viewed(): void {
    this.pullRequests?.viewed();
  }

  /** A tool result just opened a PR for a sub-session. */
  pullRequestsNoted(): void {
    this.pullRequests?.noted();
  }

  /** Be told whenever the sub-session table changes; returns the unsubscribe. */
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A sub-session's prompt and limits; undefined for every other key (see LiveSessionManager). */
  subsessionContext(key: string): SessionContext["subsession"] {
    if (!isTaskSessionKey(key)) return undefined;
    const effort = this.service?.effortFor(key);
    // Fresh for every session built: kept only in this process, never on disk.
    const nonce = randomBytes(12).toString("hex");
    const service = this.service;
    const groupScope = this.deps.taskScopeIsGroup(key);
    const parent = groupScope ? this.deps.parentKeyOf(key) : undefined;
    return {
      staticPrompt: buildSubsessionPrompt({
        agentName: config.agentName ?? "Tomo",
        ownerName: config.owner?.displayName ?? config.owner?.name ?? "the owner",
        envelopeNonce: nonce,
      }),
      groupScope,
      ...(parent !== undefined && isGroupSessionKey(parent) ? { groupKey: parent } : {}),
      ...(effort && (EFFORT_LEVELS as readonly string[]).includes(effort) ? { effort: effort as EffortLevel } : {}),
      ...(service ? { midTurnInput: {
        take: () => {
          const text = service.takeMidTurnInput(key, nonce);
          // No record changes, but what the turn has read does (`answering`).
          if (text !== undefined) this.tellListeners();
          return text;
        },
        installed: () => service.armMidTurnInput(key, nonce),
      } } : {}),
      commandGate: this.commands.gate(key, () => this.deps.liveSessionManager.liveSession(key)),
    };
  }

  /** The owner's sub-sessions, and every group's, as the web UI reaches them. Undefined while sub-sessions are off. */
  webSubsessions(): WebSubsessionAccess | undefined {
    const service = this.service;
    if (!service) return undefined;
    const working = (key: string) => this.deps.liveSessionManager.hasTurnInFlight(key);
    const modelAndBackground = (record: SubsessionRecord): SubsessionLive => {
      if (record.backend === "acp") {
        const agent = record.acp?.agent;
        const entry = agent && Object.hasOwn(config.acp.agents, agent) ? config.acp.agents[agent] : undefined;
        const label = entry ? entry.label : agent;
        return { background: false, ...(record.model ? { model: record.model } : {}), ...(label ? { agent: label } : {}) };
      }
      const chosen = record.backend === "managed"
        ? record.remote?.model ?? record.model ?? config.managedAgents.defaultModel
        : service.modelOf(record) ?? config.model;
      return { background: service.backgroundRunning(record), model: resolveModelName(chosen) ?? chosen };
    };
    // The owner's own tasks and their projects': a group's question is its session's to answer.
    const questionOf = (record: SubsessionRecord): Pick<SubsessionLive, "question"> => {
      if (record.status !== "waiting" || !record.askViaMain || isGroupSessionKey(record.parentKey)) return {};
      const asked = this.deps.questions.onTaskPage(record.id, record.askViaMain.at);
      return asked ? { question: { decision: decisionView(asked.view, webSessionId(record.parentKey)), asksOwner: asked.asksOwner } } : {};
    };
    const live = (record: SubsessionRecord): SubsessionLive => ({
      ...modelAndBackground(record),
      answering: service.answering(record),
      waitingForMemory: this.commands.isWaiting(record.sessionKey),
      pullRequests: this.pullRequests?.view(record),
      ...questionOf(record),
    });
    // The owner's view: their own tasks, and every group's (each named as the sessions list names its chat) and
    // every project's when the client asked for them (`groups`, `projects`): an older client would show another
    // session's task as the owner's own. The web is the owner's alone.
    const viewer = (asked: WebSubsessionScope = {}): SubsessionViewer | undefined => {
      const scope = this.deps.router.ownerSessionKey();
      if (!scope) return undefined;
      return {
        scope,
        ...(asked.groups ? { groups: (key: string) => {
          const title = this.deps.sessions.getEntry(key)?.chatTitle;
          return { sessionId: webSessionId(key), ...(title ? { title } : {}) };
        } } : {}),
        ...(asked.projects ? { projects: projectNamer() } : {}),
      };
    };
    // The scope the owner writes to a task as: their own, or the group or project that owns it, so the task's words
    // and report still go to the session that started it. Undefined for a task the owner's view does not show.
    const writeScope = (id: string, seen: SubsessionViewer): string | undefined => {
      let record;
      try { record = service.get(id); } catch { return seen.scope; }
      if (!record || record.parentKey === seen.scope) return seen.scope;
      const named = isGroupSessionKey(record.parentKey) ? seen.groups : seen.projects;
      return named?.(record.parentKey) ? record.parentKey : seen.scope;
    };
    return {
      owns: (id, ownerKey) => {
        const scope = this.deps.router.ownerSessionKey();
        if (!scope || !service.available()) return undefined;
        if (ownerKey !== scope) return false;
        try {
          const record = service.get(id);
          return record !== undefined && service.ownerScopeOf(record, scope) !== undefined;
        } catch { return undefined; }
      },
      list: (query, asked) => {
        const seen = viewer(asked);
        if (!seen || !service.available()) return { available: false, tasks: [] };
        try {
          const records = service.list();
          if (query === undefined) return { available: true, tasks: subsessionList(records, seen, Date.now(), working, live) };
          return { available: true, searched: true, tasks: subsessionSearch(records, seen, Date.now(), query, working, live) };
        } catch {
          return { available: false, tasks: [] };
        }
      },
      get: (id, asked) => {
        const seen = viewer(asked);
        if (!seen || !service.available()) return null;
        let record;
        try { record = service.get(id); } catch { return null; }
        return record ? subsessionDetail(record, seen, Date.now(), working(record.sessionKey), live(record)) : undefined;
      },
      message: (id, text, requestId, asked) => {
        const seen = viewer(asked);
        const scope = seen && writeScope(id, seen);
        if (!seen || !scope) return { ok: false, reason: "unknown" };
        const result = service.ownerMessage(scope, id, text, { messageId: `web:${requestId}`, source: "panel" });
        if (!result.ok) return { ok: false, reason: result.reason };
        if (!result.duplicate) log.info({ channel: "web", task: result.record.id, status: result.record.status, group: scope !== seen.scope }, "Owner message handed to a sub-session");
        const task = subsessionView(result.record, seen, Date.now(), working(result.record.sessionKey), live(result.record));
        return task ? { ok: true, duplicate: result.duplicate, task } : { ok: false, reason: "unknown" };
      },
      answer: (id, option, requestId) => {
        const scope = this.deps.router.ownerSessionKey();
        if (!scope) return { ok: false, reason: "no_question" };
        try {
          const { questions } = this.deps;
          const choice = questions.choiceForTask(id, option, (key) => key === scope || projectOf(key) !== undefined);
          if (choice === "unknown") return { ok: false, reason: "no_question" };
          if (choice === "no_option") return { ok: false, reason: "no_option" };
          if (choice !== "over") {
            const { conversation, task, label, line, pick } = choice;
            const result = service.ownerMessage(conversation, task, label, { messageId: `web:${requestId}`, source: "panel", line, also: pick });
            if (!result.ok) return { ok: false, reason: result.reason };
            log.info({ channel: "web", task, option: option + 1 }, "The owner picked an option on a sub-session's page");
          }
          const now = questions.taskQuestionView(id);
          return now ? { ok: true, decision: decisionView(now, webSessionId(now.conversation)) } : { ok: false, reason: "no_question" };
        } catch (err) {
          log.warn({ err, id }, "A pick on a sub-session's page could not be taken");
          return { ok: false, reason: "unreadable" };
        }
      },
      done: (id, report, asked) => {
        const seen = viewer(asked);
        const scope = seen && writeScope(id, seen);
        if (!seen || !scope) return { ok: false, reason: "unknown" };
        const result = service.markDone(scope, id, report, { tellScope: scope !== seen.scope });
        if (!result.ok) return { ok: false, reason: result.reason };
        log.info({ channel: "web", task: result.record.id, report, group: scope !== seen.scope }, "Owner marked a sub-session done");
        const task = subsessionView(result.record, seen, Date.now(), working(result.record.sessionKey), live(result.record));
        return task ? { ok: true, task } : { ok: false, reason: "unknown" };
      },
    };
  }

  /** Stop the service timers synchronously (first part of shutdown). */
  stopService(): void {
    this.service?.stop();
  }

  /** A tool call of the task's was answered; both runtimes call a shell command "Bash". */
  noteToolResult(key: string, toolName: string): void {
    this.service?.noteToolUse(key);
    if (toolName === "Bash") this.commands.finished(key);
  }

  /** Stop PR watch, compaction listener, the commands still queued, and ACP agent processes/bridges. */
  async stopBackends(): Promise<void> {
    const told = this.commands.stop();
    this.pullRequests?.stop();
    this.detachTaskCompactions?.();
    this.detachTaskCompactions = undefined;
    if (this.acpTasks) {
      await this.acpTasks.backend.shutdown().catch((err) => log.warn({ err }, "Could not end every ACP agent"));
      await this.acpTasks.bridges.closeAll().catch((err) => log.warn({ err }, "Could not close every task bridge"));
    }
    await told;
  }

  private createService(): SubsessionService {
    const cron = createTaskCronLink(config.dbPath);
    const store = new SubsessionStore(join(config.tomoHome, "data", "subsessions.json"), {
      dbPath: config.dbPath,
      onChange: () => { this.tellListeners(); this.pullRequests?.tableChanged(); },
    });
    const managed = createManagedBackend(store, () => this.service, this.deps.usageLedger);
    const bridges = createTaskBridgeHost(() => this.service, config.tomoHome);
    const acp = createAcpBackend(store, () => this.service, bridges);
    this.acpTasks = { backend: acp, bridges };
    // A note written with a companion change, or moved, into the owner's conversation is the owner's alone there.
    const forKey = (key: string, note: string): string => (isDmSessionKey(key) ? markOwnerAudience(note) : note);
    return new SubsessionService({
      store,
      config: () => config.subsessions,
      managedBackend: () => (config.managedAgents.enabled ? managed : undefined),
      managedLimits: () => (config.managedAgents.enabled ? { budgetCents: Math.round(config.managedAgents.perTaskBudgetUsd * 100) } : undefined),
      managedCleanup: () => managed,
      managedSecretsKnown: () => config.credentialBroker.enabled && redactionReady(),
      acpBackend: () => (config.acp.enabled ? acp : undefined),
      acpPlace: (agent, cwd, readOnly) => acpPlaceNow(agent, cwd, readOnly),
      ownerEquivalentScope: (parentKey) => resolveGroupPolicy(parentKey, config).own.ownerEquivalent,
      projectOf: (parentKey) => projectOf(parentKey),
      turnOrigin: (key) => this.deps.turnOrigin(key),
      ownerSaid: (key) => ownerSaidLately(this.deps.sessions.get(key).messages),
      acpRemoveScratch: (record) => (this.acpTasks?.backend.holdsWorkdir(record) ? "busy" : removeAcpScratchNow(record)),
      runTaskTurn: (key, prompt, opts) => this.runTaskTurn(key, prompt, opts),
      noticeToScope: async (parentKey, text) => {
        if (parentKey === this.deps.router.ownerSessionKey()) {
          if (!await this.deps.notifyOwner(text)) throw new Error("no owner chat took the notice");
          return;
        }
        const target = this.deps.resolveDeliveryTargetForSession(parentKey, "Sub-session notice");
        if (!target) throw new Error("no chat to send the notice to");
        // A space's feed is its record: handing the text to its outlet alone would show it nowhere.
        if (isSpaceSessionKey(parentKey)) this.deps.postToSpace(parentKey, text);
        else await target.channel.send({ chatId: target.chatId, text });
      },
      noticeOwner: (text) => this.deps.notifyOwner(text),
      ownerKey: () => this.deps.router.ownerSessionKey(),
      queuePendingNote: (key, note) => this.deps.queuePendingNote(key, isDmSessionKey(key) ? markOwnerAudience(note) : note),
      queuePendingNoteWith: (key, note, also) => this.deps.pendingNotesQueue.queueNoteWith(key, forKey(key, note), also),
      withdrawPendingNote: (key, match) => this.deps.pendingNotesQueue.withdrawNote(key, match),
      questions: this.deps.questions,
      hasPendingNote: (key, predicate) => this.deps.pendingNotesQueue.hasNote(key, predicate),
      movePendingNotes: (from, to, match, rewrite, add, also) => {
        // A note a cut-short turn had taken keeps saying so where it goes: the owner may have been asked already.
        const carried = (note: string): string => {
          if (!note.startsWith(INTERRUPTED_NOTE_MARKER)) return forKey(to, rewrite(note));
          return `${INTERRUPTED_NOTE_MARKER}\n${forKey(to, rewrite(note.slice(INTERRUPTED_NOTE_MARKER.length).replace(/^\n/, "")))}`;
        };
        return this.deps.pendingNotesQueue.moveNotesWith(from, to, match, carried, (moved) => {
          const added = add(moved);
          return { from: added.from.map((n) => forKey(from, n)), to: added.to.map((n) => forKey(to, n)) };
        }, also);
      },
      persistPendingNotes: (key) => this.deps.pendingNotesQueue.persistNow(key),
      wakeScope: (parentKey, prompt, taskId) => {
        this.deps.enqueueForSession(parentKey, () => this.deps.runRelayTurn(prompt, parentKey, ownerT("notices")("suppressed.turn.subsessionReport"), taskId))
          .catch((err) => log.error({ err, sessionKey: parentKey }, "Sub-session report turn failed in queue"));
      },
      contextUsage: (key) => {
        const last = this.deps.liveSessionManager.lastResult(key);
        return last ? { used: last.contextUsed, estimated: last.contextEstimated === true, ...(last.contextMax > 0 ? { max: last.contextMax } : {}) } : undefined;
      },
      cronJobCount: (key) => cron.count(key),
      removeCronJobs: (key) => cron.removeAll(key),
      stopSession: (key, timeoutMs) => this.stopTaskSession(key, timeoutMs),
      stopTurn: (key) => this.deps.liveSessionManager.stopTurn(key),
      hasTurnInFlight: (key) => this.deps.liveSessionManager.hasTurnInFlight(key),
      hasBackgroundWork: (key) => this.deps.hasBackgroundWork(key),
      closeSession: (key) => this.deps.liveSessionManager.closeToResume(key),
      registryReadable: () => this.deps.sessions.registryReadable(),
      hasSdkSession: (key) => this.deps.sessions.hasSessionLink(key),
      hasLiveSession: (key) => this.deps.liveSessionManager.hasLiveSession(key),
      ensureRegistryEntry: (key) => this.deps.sessions.ensureEntry(key),
      unlinkRegistryEntry: (key) => this.deps.sessions.clearSdkSessionId(key),
      registryTaskKeys: () => this.deps.sessions.listActiveEntries().map((e) => e.channelKey).filter(isTaskSessionKey),
      isStopping: () => this.deps.isStopping(),
      quotaReading: () => {
        if (config.auth.method === "api-key") return undefined;
        const profiles = getSubscriptionProfileMonitor();
        return profiles ? profileQuotaReading(profiles) : this.deps.quotaGate.read();
      },
      freshenQuota: async () => {
        const profiles = getSubscriptionProfileMonitor();
        if (profiles) await profiles.forTurn();
        else await this.deps.quotaGate.ensureFresh();
      },
      mirrorWake: (parentKey) => this.deps.wakes.mirror(parentKey),
      messageWake: (parentKey) => this.deps.wakes.message(parentKey),
      opencode: this.deps.opencodeTasks,
      fileAttachment: (key, path, within) => this.deps.fileAttachment(key, path, within),
      discardAttachments: (key, ids) => this.deps.discardAttachments(key, ids),
    } satisfies AllDeps<SubsessionServiceDeps, "now">);
  }

  private runTaskTurn(key: string, prompt: string, opts: { bare: boolean }): Promise<TaskTurnOutcome> {
    return this.deps.enqueueForSession(key, async () => {
      let response: string | undefined;
      const failure: TurnFailure = {};
      const unsubscribe = watchBus.subscribe((event) => {
        if (event.type !== "sdk" || event.sessionKey !== key) return;
        if (event.signal.kind === "refusal" && event.signal.category) failure.refusal = event.signal.category;
        else if (event.signal.kind === "error" && event.signal.error !== "unknown") failure.errorKind = event.signal.error;
      });
      let outcome: TurnOutcome;
      try {
        outcome = await this.deps.turnRunner.runTurn({
          key,
          source: "continuity",
          usage: { source: "task", ...(taskIdFromSessionKey(key) ? { taskId: taskIdFromSessionKey(key) } : {}) },
          prompt,
          bare: opts.bare,
          delivery: {
            kind: "deferred-send",
            suppressDelivery: true,
            suppressedLog: "Sub-session output kept out of chat (a task speaks through its task_* tools)",
            resolveTarget: () => undefined,
            onSuppressedResponse: (text) => { response = text; },
          },
          silentMatcher: isSilentReply,
          transcript: "on-delivery",
          errors: {
            visibleError: "continuity",
            response: "note-only",
            responseSuppressedLog: "Sub-session turn returned an agent error response",
            thrown: "ignore",
            thrownLogMessage: "Sub-session turn failed",
            onSuppressedError: (detail, facts) => {
              failure.detail = detail;
              // OpenCode reports no SDK signal: its error names the kind itself.
              if (facts?.apiError && facts.apiError.kind !== "unknown") failure.errorKind ??= facts.apiError.kind;
            },
          },
        });
      } finally {
        unsubscribe();
      }
      const ok = turnRan(outcome);
      const { stopped } = outcome;
      // Refused before the model had it, or cut short after: either way the restart takes it from here.
      const shutdown = outcome.end === "refused-shutdown" || outcome.cutShort;
      const failed = !ok && !stopped && !shutdown;
      return {
        ok: ok && !stopped && !shutdown,
        stopped,
        shutdown,
        ...(response !== undefined ? { response } : {}),
        ...(failed && (failure.refusal || failure.errorKind || failure.detail) ? { failure } : {}),
      };
    }).catch((err): TaskTurnOutcome => {
      log.error({ err, sessionKey: key }, "Sub-session turn failed in queue");
      return { ok: false, shutdown: this.deps.isStopping() };
    });
  }

  /** A stopped task's turn ends stopped, wherever it is, and is never run again (docs/subsessions-invariants.md). */
  private stopTaskSession(key: string, timeoutMs: number): Promise<void> {
    return this.deps.liveSessionManager.stopTurnsForGood(key, timeoutMs);
  }
}
