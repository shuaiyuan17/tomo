/**
 * The Claude runtime: how a `RuntimeSession` (runtime/session.ts) is opened on
 * the Claude Agent SDK. The only implementation of `AgentRuntime` today.
 *
 * What is Claude-specific in building a live session lives here, moved out of
 * `LiveSessionManager.createLiveSession` unchanged: the repair of the SDK's
 * own JSONL before a resume (`prepareResume`), the SDK options
 * (`sdkOptions`), and the `LiveSession` that wraps the SDK's `query()`.
 * Everything about WHEN a session is built, kept or thrown away stays in the
 * manager.
 *
 * TWO STEPS, BECAUSE THE MANAGER AWAITS BETWEEN THEM. The repair runs before
 * the manager's awaits (external MCP setup can take real time on OAuth), and
 * the session is built after them, synchronously, so the manager's re-checks
 * (shutdown, a rewind's hold, the key's generation) follow with no yield.
 *
 * LATE-BOUND CALLBACKS STAY THE MANAGER'S. Several callbacks in the request
 * read the session this call is about to return (`undeliveredReply`,
 * `onCompacted`, `onInit`, `onMcpStatus`). They close over the manager's own
 * variable, which it assigns from `open()`'s return value; nothing here
 * calls any of them, and the SDK can only call them from a later event.
 */

import type { McpSdkServerConfigWithInstance, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../config.js";
import { log } from "../logger.js";
import { relinkCompactOrphans } from "../lcm/relink.js";
import type { AgentRuntime } from "../runtime/session.js";
import { repairSdkSessionForResume } from "../sessions/repair.js";
import type { SessionMessage, UsageBaseline } from "../sessions/types.js";
import { LiveSession, type LiveSessionSettings, type UnownedTurnFactory } from "./live-session.js";
import { sdkOptions, type SessionContext } from "./sdk-options.js";
import type { SubscriptionProfile } from "./subscription-profiles.js";

/** What `ClaudeRuntime.prepareResume` needs: the conversation about to be resumed. */
export interface ClaudeResumeRequest {
  key: string;
  /** The SDK session id the registry links the key to. */
  resumeId: string;
  /** Tomo's transcript messages for the key, read when the repair asks. */
  getSessionMessages: () => SessionMessage[];
}

/**
 * Everything `ClaudeRuntime.open` is handed. CLAUDE-SHAPED ON PURPOSE: these
 * are the arguments of `sdkOptions` and `LiveSession` as the manager supplied
 * them inline before; a runtime-neutral request is a later step. Optional
 * members are optional the way the manager's own deps are: an absent one is
 * left out of the SDK options, not passed as undefined.
 */
export interface ClaudeOpenRequest {
  key: string;
  /** The SDK session to resume; undefined for a new conversation. */
  resumeId: string | undefined;
  /** The id a NEW conversation is given (`SessionContext.newSdkSessionId`); undefined on a resume. */
  plannedId: string | undefined;
  /** Per-session model override; undefined for the configured model. */
  model: string | undefined;
  externalMcpServers: Record<string, McpServerConfig>;
  /** The key's own `tomo-internal` server instance. */
  internalMcpServer: McpSdkServerConfigWithInstance;
  /** The usage baseline persisted for `resumeId`, if any (`LiveSessionSettings.resumeFrom`). */
  resumeBaseline: UsageBaseline | undefined;
  /** A sub-session's own prompt and limits; undefined for every other key. */
  subsession: SessionContext["subsession"];
  /** Build a dm: session's prompt as its shared variant. Ignored for a sub-session. */
  sharedPrompt: boolean;
  group: SessionContext["group"];
  /** Receives the lines the prompt was built from. Not installed for a sub-session. */
  onPromptContext: NonNullable<SessionContext["onPromptContext"]>;
  isOwnAudienceTurn: NonNullable<SessionContext["isOwnAudienceTurn"]>;
  fullAccess?: SessionContext["fullAccess"];
  scopedCallerKey: NonNullable<SessionContext["scopedCallerKey"]>;
  groupAccess?: SessionContext["groupAccess"];
  subagents?: SessionContext["subagents"];
  /** An agent was started or resumed, and by which call (`task_started`). */
  onAgentStarted?: LiveSessionSettings["onAgentStarted"];
  onToolAnswered?: LiveSessionSettings["onToolAnswered"];
  noteSandboxedCall?: SessionContext["noteSandboxedCall"];
  onMcpElicitation: NonNullable<SessionContext["onMcpElicitation"]>;
  /** Late-bound: reads the session this request opens. */
  undeliveredReply: NonNullable<SessionContext["undeliveredReply"]>;
  backgroundLaunchDenial: NonNullable<SessionContext["backgroundLaunchDenial"]>;
  spawnDenial: NonNullable<SessionContext["spawnDenial"]>;
  /** Late-bound: marks the session this request opens. */
  onCompacted: NonNullable<SessionContext["onCompacted"]>;
  resumeGate?: SessionContext["resumeGate"];
  subagentFromBefore?: SessionContext["subagentFromBefore"];
  onMcpAuthError: NonNullable<LiveSessionSettings["onMcpAuthError"]>;
  /** Late-bound, as is `onMcpStatus`: both act on the session this request opens. */
  onInit: NonNullable<LiveSessionSettings["onInit"]>;
  onMcpStatus: NonNullable<LiveSessionSettings["onMcpStatus"]>;
  onInformational: NonNullable<LiveSessionSettings["onInformational"]>;
  onToolResult: NonNullable<LiveSessionSettings["onToolResult"]>;
  recordUsage?: LiveSessionSettings["recordUsage"];
  /** Delivery plumbing for turns the SDK starts on its own. */
  unownedTurnRequest: UnownedTurnFactory;
  /** The subscription account this conversation runs on (experimental; absent when profiles are off). */
  subscriptionProfile?: SubscriptionProfile;
  /** Let the CLI resume a conversation that last ran on another account. */
  allowAccountSwitch?: boolean;
  /** A confirmed account-wide rejection on this account. */
  onSubscriptionLimit?: LiveSessionSettings["onSubscriptionLimit"];
  /** Told, before the session exists, which model the SDK options name (the manager logs it). */
  onModel: (model: ReturnType<typeof sdkOptions>["model"]) => void;
}

/** The Claude runtime as the manager holds it: `AgentRuntime` plus the pre-resume step. */
export interface ClaudeSessionRuntime extends AgentRuntime<ClaudeOpenRequest> {
  /**
   * Before a stored conversation is resumed, and before the manager's first
   * await: make the SDK's own record of it loadable. Synchronous; never
   * throws for a repair that failed (logged).
   */
  prepareResume(request: ClaudeResumeRequest): void;
}

export class ClaudeRuntime implements ClaudeSessionRuntime {
  readonly name = "claude";

  /**
   * Re-link records an open CLI wrote after a compact published
   * (lcm/relink.ts), then repair the SDK's JSONL against tomo's transcript
   * (sessions/repair.ts).
   */
  prepareResume({ key, resumeId, getSessionMessages }: ClaudeResumeRequest): void {
    relinkCompactOrphans(resumeId, config.sdkSessionsDir);
    const repair = repairSdkSessionForResume(
      resumeId,
      getSessionMessages(),
      config.sdkSessionsDir,
    );
    if (repair.error) {
      log.warn({ key, sessionId: resumeId, error: repair.error }, "Could not repair SDK session before resume");
    }
  }

  /** Build the SDK options and start the session's CLI. Synchronous; calls back only `onPromptContext` (through the prompt build) and `onModel`. */
  open(request: ClaudeOpenRequest): LiveSession {
    const { key, resumeId, plannedId, subsession, sharedPrompt, resumeBaseline } = request;
    const opts = sdkOptions(request.internalMcpServer, resumeId ?? undefined, request.model, {
      sessionKey: key,
      ...(request.subscriptionProfile ? { subscriptionProfile: request.subscriptionProfile, allowAccountSwitch: request.allowAccountSwitch } : {}),
      ...(subsession ? { subsession } : { onPromptContext: request.onPromptContext }),
      sdkSessionId: resumeId ?? undefined,
      ...(plannedId ? { newSdkSessionId: plannedId } : {}),
      ...(sharedPrompt && !subsession ? { sharedPrompt: true } : {}),
      group: request.group,
      isOwnAudienceTurn: request.isOwnAudienceTurn,
      ...(request.fullAccess ? { fullAccess: request.fullAccess } : {}),
      scopedCallerKey: request.scopedCallerKey,
      ...(request.groupAccess ? { groupAccess: request.groupAccess } : {}),
      ...(request.subagents ? { subagents: request.subagents } : {}),
      ...(request.noteSandboxedCall ? { noteSandboxedCall: request.noteSandboxedCall } : {}),
      onMcpElicitation: request.onMcpElicitation,
      undeliveredReply: request.undeliveredReply,
      backgroundLaunchDenial: request.backgroundLaunchDenial,
      spawnDenial: request.spawnDenial,
      onCompacted: request.onCompacted,
      ...(request.resumeGate ? { resumeGate: request.resumeGate } : {}),
      ...(request.subagentFromBefore ? { subagentFromBefore: request.subagentFromBefore } : {}),
    }, request.externalMcpServers);
    request.onModel(opts.model);

    return new LiveSession(opts, key, request.unownedTurnRequest, {
      timeoutMs: config.liveSessionTimeoutMs,
      showThinking: config.showThinking,
      onMcpAuthError: request.onMcpAuthError,
      onInit: request.onInit,
      onMcpStatus: request.onMcpStatus,
      onInformational: request.onInformational,
      ...(request.onSubscriptionLimit ? { onSubscriptionLimit: request.onSubscriptionLimit } : {}),
      ...(request.onAgentStarted ? { onAgentStarted: request.onAgentStarted } : {}),
      ...(request.onToolAnswered ? { onToolAnswered: request.onToolAnswered } : {}),
      onToolResult: request.onToolResult,
      ...(resumeId ? { resumeFrom: { sdkSessionId: resumeId, baseline: resumeBaseline } } : {}),
      ...(request.recordUsage ? { recordUsage: request.recordUsage } : {}),
    });
  }
}
