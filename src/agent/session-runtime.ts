import type { AllDeps } from "../all-deps.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import type { OwnerRouter } from "../router.js";
import { isListedProviderModel, isProviderModelId } from "../runtime/model-ref.js";
import { chooseRuntime } from "../runtime/select.js";
import type { RuntimeTool } from "../runtime/types.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, taskSessionKey } from "../sessions/keys.js";
import { isProjectSessionKey } from "../spaces/project.js";
import type { CronTurnOptions } from "./agent-turn-types.js";
import type { LiveSessionManagerDeps, OpencodeSessionDeps } from "./live-session-manager-deps.js";
import { policyModel, type ProviderModelRules } from "./model-switch.js";
import { OpencodeContextNudger } from "./opencode-context-nudger.js";
import { buildOpencodeRequest, opencodeErrorFor, type OpencodeHostService } from "./opencode-wiring.js";
import type { SessionContext } from "./sdk-options.js";
import type { SubsessionService } from "./subsessions/service.js";
import type { TaskOpencodeDeps } from "./subsessions/service-types.js";

export interface SessionRuntimeDeps {
  sessions: SessionStore;
  router: OwnerRouter;
  host: OpencodeHostService;
  overrides: ReadonlyMap<string, string>;
  // The task service is constructed after the session manager.
  subsessions(): SubsessionService | undefined;
  subsessionContext(key: string): SessionContext["subsession"];
  spaceContext(key: string): SessionContext["space"];
  tools(key: string): RuntimeTool[];
  barred(key: string): boolean;
  handleCronMessage(message: string, key: string, options: CronTurnOptions): Promise<boolean>;
}

/** Model pickers, task admission and live sessions share one runtime selection policy. */
export function createSessionRuntime(deps: SessionRuntimeDeps) {
  const { sessions, router, host, subsessions } = deps;
  const warned = new Set<string>();
  const lost = new Set<string>();
  const nudger = new OpencodeContextNudger({
    context: (key) => host.contextFor(key),
    handleCronMessage: deps.handleCronMessage,
  });

  function chosenModel(key: string) {
    return isTaskSessionKey(key) ? subsessions()?.modelFor(key) : deps.overrides.get(key) ?? policyModel(key);
  }

  function select(key: string, model: string | undefined, parentKey?: string) {
    const input = { key, model, opencode: config.runtimes.opencode, ownerKey: router.ownerSessionKey(), project: isProjectSessionKey(key) };
    if (!isTaskSessionKey(key) || !input.opencode.enabled) return chooseRuntime(input);
    const parent = parentKey ?? subsessions()?.parentKeyOf(key);
    // Without a readable parent record the selector cannot grant an owner's task scope.
    if (parent === undefined) return chooseRuntime(input);
    const full = resolveGroupPolicy(parent, config).own.ownerEquivalent;
    return chooseRuntime({ ...input, task: {
      parentKey: parent, groupScope: isGroupSessionKey(parent) && !full, ...(full ? { ownerEquivalent: true } : {}),
    } });
  }

  function warnOnce(key: string, model: string | undefined, reason: string) {
    if (warned.has(key)) return;
    warned.add(key);
    log.warn({ key, model, reason }, "Session model is a provider/model id that cannot be used; running on the default model");
  }

  const eligible = (key: string) => key === router.ownerSessionKey() || (isSpaceSessionKey(key) && !isProjectSessionKey(key)) || (config.runtimes.opencode.groups === true && isGroupSessionKey(key));
  const providerModels = {
    accept: (key, model) => eligible(key) && isListedProviderModel(model, config.runtimes.opencode),
    listed: (key) => config.runtimes.opencode.enabled && eligible(key) ? config.runtimes.opencode.models : [],
    summonActive: (key) => router.hasActiveSummonInto(key),
    sessionOn: (key) => select(key, chosenModel(key)).runtime === "opencode",
    servesSummons: () => config.runtimes.opencode.groups === true,
  } satisfies AllDeps<ProviderModelRules>;

  const enabled = () => config.runtimes.opencode.enabled;
  const resumeId = (key: string) => sessions.sessionIdOn(key, "opencode");
  const tasks = {
    enabled,
    runsTask: ({ sessionKey, parentKey, model }) => select(sessionKey, model, parentKey).runtime === "opencode",
    spawnRefusal(parentKey, model) {
      // Admission runs before the new task has an id.
      const choice = select(taskSessionKey("new"), model, parentKey);
      if (choice.runtime !== "opencode") return { reason: choice.refused ?? "it is not a model the OpenCode runtime serves", claude: true };
      if (choice.model.variant !== undefined) return { reason: `a model with a variant (#${choice.model.variant}) cannot be given to a session on OpenCode yet`, claude: false };
      if (!host.loadedAtStart()) return { reason: "the OpenCode runtime was not loaded when Tomo started (restart Tomo after installing it or switching it on)", claude: false };
      return null;
    },
    hasSession(key) {
      const id = resumeId(key);
      return id !== undefined && !lost.has(id);
    },
    strandedWhileOff: (key) => !enabled() && resumeId(key) !== undefined,
  } satisfies AllDeps<TaskOpencodeDeps>;

  const replaceable = (key: string) => subsessions()?.conversationReplaceable(key) === true;
  const sessionError = (key: string, err: unknown) => opencodeErrorFor(key, err, { turnCompleted: !replaceable(key) });
  const opencode = {
    enabled,
    groups: () => config.runtimes.opencode.groups === true,
    chooseRuntime(key) {
      const model = chosenModel(key);
      const choice = select(key, model);
      if (choice.runtime === "claude" && choice.refused !== undefined) warnOnce(key, model, choice.refused);
      return choice;
    },
    runtime: (key) => host.runtime().catch((err: unknown) => { throw sessionError(key, err); }),
    buildRequest(key, model, hooks) {
      const subsession = deps.subsessionContext(key);
      const space = deps.spaceContext(key);
      try {
        return buildOpencodeRequest(key, model, hooks, {
          tools: deps.tools(key),
          barred: () => deps.barred(key),
          context: () => host.contextFor(key),
          ...(subsession ? { subsession } : {}),
          ...(space ? { space } : {}),
        });
      } catch (err) {
        throw sessionError(key, err);
      }
    },
    mayStartOver(key, sessionId) {
      if (!isTaskSessionKey(key) || replaceable(key)) return true;
      // A completed turn could repeat work. Report the lost conversation to the task service.
      lost.add(sessionId);
      return false;
    },
    afterTurn: (key, reading) => nudger.maybeNudge(key, reading),
    resumeId,
    retireKeepingParked: (key) => { sessions.retireSdkSessionId(key); },
    getSessionLink: (key) => sessions.getSessionLink(key),
    switchRuntimeLink: (key, to, seenSeq, startId, handoff) => sessions.switchRuntimeLink(key, to, seenSeq, startId, handoff),
    parkedSeenSeq: (key, runtime) => sessions.parkedSeenSeq(key, runtime),
    owedHandoff: (key) => sessions.owedHandoff(key),
    settleHandoff: (key, told) => sessions.settleHandoff(key, told),
    skipHandoffInput: (key, owed, skip) => sessions.skipHandoffInput(key, owed, skip),
    conversationStartSeq: (key) => sessions.conversationStartSeq(key),
    transcriptRange: (key, fromSeq, toSeq, limit) => sessions.readTranscriptRange(key, fromSeq, toSeq, limit),
  } satisfies AllDeps<OpencodeSessionDeps>;

  const live = {
    opencode,
    subsessionContext: deps.subsessionContext,
    spaceContext: deps.spaceContext,
    getSdkSessionId: (key) => sessions.getSdkSessionId(key),
    setSdkSessionId: (key, id, replaces, runtime) => sessions.setSdkSessionId(key, id, replaces, runtime),
    clearSdkSessionId: (key) => sessions.clearSdkSessionId(key),
    getSessionMessages: (key) => sessions.get(key).messages,
    getModelOverride(key) {
      const model = chosenModel(key);
      // A task can retain a provider/model id after OpenCode has been switched off.
      if (model === undefined || enabled() || !isTaskSessionKey(key) || !isProviderModelId(model)) return model;
      warnOnce(key, model, "runtimes.opencode is off");
      return undefined;
    },
  } satisfies AllDeps<Pick<LiveSessionManagerDeps,
    "opencode" | "subsessionContext" | "spaceContext" | "getSdkSessionId" | "setSdkSessionId" | "clearSdkSessionId" | "getSessionMessages" | "getModelOverride"
  >>;

  return { live, providerModels, tasks };
}
