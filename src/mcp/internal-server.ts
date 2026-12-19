import { isRecord } from "../is-record.js";
import { z } from "zod";
import { config } from "../config.js";
import type { Agent } from "../agent.js";
import { buildCronTools } from "./cron-tools.js";
import { buildPetTools } from "./pet-tools.js";
import { buildRecallTools } from "./recall-tools.js";
import { buildPeopleTools } from "./people-tools.js";
import { buildLcmTools } from "./lcm-tools.js";
import { buildHomeTools } from "./home-tools.js";
import { buildCredentialTools } from "./credential-tools.js";
import { buildPermissionTools, PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED, PERMISSION_NOT_SANDBOXED } from "./permission-tools.js";
import { groupKeyFor, privateMemoryBarFor } from "../agent/private-memory-guard.js";
import { MIXED_AUDIENCE_KEY } from "../agent/audience.js";
import { buildTodoTools } from "./todo-tools.js";
import { buildMemoryTools } from "./memory-tools.js";
import { buildMemoryCheckTools } from "./memory-check-tools.js";
import { memoryLoopActs } from "../memory/close.js";
import { sharedTomoDb } from "../db/index.js";
import { MemoryStore } from "../memory/store.js";
import { groupMemoryDir, isMemoryPathVisible } from "../workspace/memory-index.js";
import { memoryHistoryDir } from "../memory/history.js";
import { MemoryLedger, memoryLedgerMissedPath } from "../memory/ledger.js";
import { groupOrigin, taskOrigin, TURN_ORIGIN } from "../memory/origin.js";
import { join } from "node:path";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey, parseRawSessionKey, taskIdFromSessionKey, taskSessionKey } from "../sessions/keys.js";
import { contentFileRules } from "../memory/content-file.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "./subsession-tools.js";
import { ownerSessionKey } from "../owner.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { homeService } from "../home/service.js";
import { watchBus } from "../watch/bus.js";
import { defineTool } from "./define-tool.js";
import { toClaudeMcpServer } from "./claude-server.js";
import type { RuntimeTool } from "../runtime/types.js";

export const TOMO_INTERNAL_MCP_NAME = "tomo-internal";
const TOMO_INTERNAL_MCP_VERSION = "0.1.0";

/** The memory tools' store, on the configured workspace and data dirs, recording its writes in the ledger (tomo.db). */
function memoryStore(): MemoryStore {
  return new MemoryStore({
    memoryDir: join(config.workspaceDir, "memory"),
    historyDir: memoryHistoryDir(config.tomoHome),
    contentFileRules: () => contentFileRules({ workspaceDir: config.workspaceDir, tomoHome: config.tomoHome, extraRoots: config.memory?.contentFileRoots ?? [] }),
    ledger: new MemoryLedger({ dbPath: config.dbPath, missedPath: memoryLedgerMissedPath(config.tomoHome) }),
  });
}

/**
 * In-process MCP server exposing tomo-internal tools to the agent: the tools
 * of `buildTomoInternalTools`, handed to the Claude Agent SDK. The only
 * Claude-specific step is `toClaudeMcpServer`.
 */
export function createTomoInternalMcpServer(agent: Agent, callerSessionKey: string): ReturnType<typeof toClaudeMcpServer> {
  return toClaudeMcpServer(TOMO_INTERNAL_MCP_NAME, TOMO_INTERNAL_MCP_VERSION, buildTomoInternalTools(agent, callerSessionKey).map((tool) => ({
    ...tool,
    // The gate let the call through while its turn was live; a background
    // agent's may have ended since, and the handler judges by the turns live now.
    handler: async (args, extra) => {
      const refusal = agent.ownToolRefusal(callerSessionKey, callIdOf(extra));
      return refusal ? { content: [{ type: "text" as const, text: refusal }], isError: true } : tool.handler(args, extra);
    },
  })));
}

/** The CLI's id of the call, which it puts into an MCP request's `_meta`. */
function callIdOf(extra: unknown): string | undefined {
  const meta = isRecord(extra) ? extra._meta : undefined;
  const id = isRecord(meta) ? meta["claudecode/toolUseId"] : undefined;
  return typeof id === "string" ? id : undefined;
}

/**
 * The tomo-internal tools of one session, in the order the model sees them.
 * Runtime-neutral: nothing here knows which agent runtime will serve them.
 *
 * Built per LiveSession, bound to that session's key so tool handlers know
 * which session is calling (the runtime itself passes no caller context). The key
 * alone is not the caller's SCOPE — a summoned group's turn runs on the
 * owner's dm: key — so anything scoped resolves it through the agent's turn
 * audience registry at call time: `agent.scopedCallerKey` for the cron tools,
 * `delegateToSession`'s own lookup for `send_message(mode: "delegate")`.
 * Delegate-to-self is intentionally not blocked (see Agent.delegateToSession
 * for rationale).
 */
export function buildTomoInternalTools(agent: Agent, callerSessionKey: string): RuntimeTool[] {
  const identityHint = config.owner
    ? `The owner's DM: target "${config.owner.name}" (or "owner").`
    : `No owner is configured — use a session key form instead.`;
  /** The turn in flight belongs to a `groupFullAccess` group (Agent.fullAccessGroup): nothing is barred, and it counts as the owner's own below. */
  const fullAccessTurn = (): boolean => agent.fullAccessGroup(callerSessionKey) !== undefined;
  /**
   * Is the turn in flight this session's own? Resolved per tool call — the
   * server is built once per live session (live-session-manager.ts), but a
   * dm: session's audience changes turn to turn while a group is summoned
   * into it. False for a summoned-group turn (unless the group is in
   * `groupFullAccess`) and for a mixed batch.
   */
  const isOwnAudience = (): boolean => agent.isOwnAudienceTurn(callerSessionKey) || fullAccessTurn();
  /** The key the schedule and todo tools work under: the turn's scope, or this session's own for a full-access turn. */
  const scheduleScope = (): string => (fullAccessTurn() ? callerSessionKey : agent.scopedCallerKey(callerSessionKey));
  /** The owner's own DM session: the only one that gets Tomo's home. */
  const ownerSession = !!config.owner && callerSessionKey === ownerSessionKey(config.owner);
  /** A message from the group the turn in flight answers (scopedCallerKey: a summoned group's own key). */
  const fromTurnGroup = (message: { channel: string; chatId: string }): boolean => {
    const scoped = agent.scopedCallerKey(callerSessionKey);
    const group = isGroupSessionKey(scoped) ? parseRawSessionKey(scoped) : undefined;
    return group?.channelName === message.channel && group.chatId === message.chatId;
  };
  /**
   * A `groupFullAccess` group's own session (permissions/group-policy.ts): it
   * gets the owner's tools, which its turns use while `fullAccessTurn` holds.
   * Decided once, like `ownerSession`: the config is read at start.
   */
  const fullAccessSession = resolveGroupPolicy(callerSessionKey, config).own.ownerEquivalent;
  /**
   * A group's own session with `subsessions` on in its policy (permissions/group-policy.ts):
   * the sub-session tools, scoped to the group. Listed from the session's start;
   * whether a call may use them is read on the call (`Agent.groupTaskScope`).
   */
  const taskGroupSession = !fullAccessSession && resolveGroupPolicy(callerSessionKey, config).tasks;
  const barFor = () => privateMemoryBarFor(isGroupSessionKey(callerSessionKey), isOwnAudience, fullAccessTurn);
  /**
   * The one group a barred turn belongs to (as for request_permission), or
   * undefined: the owner's own turn, or a batch spanning several chats.
   */
  const askingGroup = (): string | undefined => {
    const bar = barFor();
    return bar ? groupKeyFor(bar, callerSessionKey, () => agent.scopedCallerKey(callerSessionKey)) : undefined;
  };
  /**
   * A call a group turn may not make by itself, put to the owner (in full
   * only privately, PermissionBroker.requestAction). Judged by the group the
   * turn belongs to, also when it runs on the owner's dm: session. Undefined when no single group can
   * be asked: the caller's own refusal stands.
   */
  const askOwner = async (request: { tool: string; summary: string; detail?: string }, run: () => Promise<string>) => {
    const groupKey = askingGroup();
    if (!groupKey || !agent.mayAskOwner(callerSessionKey, groupKey)) return undefined;
    const result = await agent.permissionBroker.requestAction({ sessionKey: callerSessionKey, groupKey, ...request, run });
    if (result.status === "denied") return { content: [{ type: "text" as const, text: `${request.tool} was not run: ${result.reason}` }], isError: true };
    const pending = result.status === "pending" ? result : undefined;
    return { content: [{ type: "text" as const, text: JSON.stringify({
      status: "pending_owner", id: pending?.id, code: pending?.code,
      note: `A group turn cannot make this call by itself, so it was put to the owner as a permission request${pending?.note ? ` (${pending.note})` : ""}. This turn belongs to a group, so the group's permissions apply, even if it runs in the owner's private session. The owner sees the whole call privately; the group sees only that something of this kind waits for them (request ${pending?.code}). Nothing has been done yet. If they allow it, the harness makes the call exactly as you asked and a <tomo-event type="permission"> brings you the result; if not, that event says so. Do not call it again or wait: say you asked the owner, without repeating what the call contains in the group, and end the turn.`,
    }) }] };
  };

  if (isTaskSessionKey(callerSessionKey)) return withoutDenied(buildSubsessionTools(agent, callerSessionKey), agent.taskToolsDenied(callerSessionKey));

  /**
   * What a group's own session's policy turns off (`tomoTools.deny`), left out
   * of its list. Decided when the session is built, like `taskGroupSession`; a
   * change resumes an idle session with the new list (live-session-manager.ts
   * `groupToolLimits`), and the gate refuses a call by the policy as it is now
   * (private-memory-guard.ts `policyToolDenial`).
   */
  const denied = isGroupSessionKey(callerSessionKey) && !fullAccessSession ? resolveGroupPolicy(callerSessionKey, config).own.tomoToolsDeny : [];

  return withoutDenied([
    defineTool(
      "list_sessions",
      [
        "List all valid `send_message` targets — the owner and active group chats — with metadata for picking the right one.",
        "",
        "Use this when you're not sure which group key to send to (group titles can be vague or renamed; participants help disambiguate).",
        "",
        "Returns: { owner: { name, displayName? } | null, identities: [{ name }] (deprecated alias of owner), groups: [{ key, title?, participants? }] }. Pass the owner's `name` (or \"owner\") or a group's `key` to send_message.",
      ].join("\n"),
      {},
      async () => {
        const catalog = agent.listSessionCatalog();
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(catalog, null, 2),
          }],
        };
      },
      {
        alwaysLoad: true,
        searchHint: "list known message targets owner identities groups participants",
      },
    ),
    defineTool(
      "send_message",
      [
        "Send a chat message to another conversation (the owner's DM, a group chat, or back to the current session). To answer the message in front of you, just write text: it goes to whoever sent it. Use this tool instead when the turn says your text isn't delivered (a heartbeat, a background note), or when the answer belongs elsewhere (in a summoned group's turn your text goes to the owner privately, so a reply in the group is sent here).",
        "",
        "Two modes:",
        "- `delegate` (default): describe the *intent* (e.g. \"follow up with Alice about her recent trip\"). The recipient session's Claude composes the actual message in its own voice, with full local context (participant names, recent conversation, group tone). Best for social/contextual messages. Fire-and-forget — the tool returns once dispatched, the user observes the actual sent text in the recipient channel.",
        "- `direct`: send the verbatim message text. The recipient never invokes Claude — your bytes go straight to their channel. Use for factual broadcasts (\"meeting moved to 3pm\"), pasted content, or self-targeted mid-loop progress updates.",
        "",
        "When the user asks you to relay something to a group they're in, prefer `delegate` so the message fits the group's voice. Use `direct` when verbatim control matters or when the recipient session shouldn't be triggered into a Claude turn.",
        "",
        "Summoned groups: when a group has been /summon-ed into your session (its messages arrive tagged `[group \"Title\"] Sender: ...`), this tool is how you reply there — use mode `direct` with the group's session key. You compose the reply yourself; you ARE the session with the context. Do not use `delegate` for a summoned group — it would wake the group's own dormant session instead.",
        "",
        identityHint,
        "Groups are addressed by their full session key (e.g. \"telegram:-1001234567\"). Call `list_sessions` first if you don't know the right key — it returns chat titles and participants to help you pick.",
        "",
        "Self-targeting works in both modes. In `direct` mode it just posts a discrete progress bubble. In `delegate` mode it would queue an extra Claude turn on your own session — almost never what you want; use `direct` for self-progress updates.",
      ].join("\n"),
      {
        target: z.string().describe(
          "Recipient. The owner's name or \"owner\", or a session key (e.g. \"dm:alice\", \"telegram:-1001234567\").",
        ),
        message: z.string().min(1).max(4000).describe(
          "For `delegate`: the intent or request (the recipient's Claude composes the actual text). For `direct`: the verbatim message text.",
        ),
        mode: z.enum(["delegate", "direct"]).default("delegate").describe(
          "`delegate` (default): recipient's Claude composes the message. `direct`: send verbatim, recipient is not triggered.",
        ),
        reply_to: z.string().optional().describe(
          "Direct mode only: send as a threaded reply. Case-insensitive substring of the target message's text, matched over the chat's recent messages (newest first, seen since Tomo started). Errors without sending if nothing matches.",
        ),
        effect: z.string().optional().describe(
          "Direct mode only, iMessage only: deliver the message with an expressive-send effect. Bubble effects: impact, loud, gentle, invisibleink. Full-screen effects: confetti, lasers, fireworks, balloons, sparkles, spotlight, echo, love, celebration. Use sparingly, for moments that genuinely warrant it (a real congratulations, big news) — an effect is loud. Best-effort in every failure mode: the message always sends; the effect is dropped (with a note in the result) if the name is unknown, the channel cannot render effects, or the iMessage bridge is down.",
        ),
      },
      async ({ target, message, mode, reply_to, effect }) => {
        if (reply_to !== undefined && mode !== "direct") {
          return {
            content: [{ type: "text" as const, text: "send_message failed: reply_to requires mode \"direct\"" }],
            isError: true,
          };
        }
        if (effect !== undefined && mode !== "direct") {
          return {
            content: [{ type: "text" as const, text: "send_message failed: effect requires mode \"direct\"" }],
            isError: true,
          };
        }
        const result = mode === "direct"
          ? await agent.sendToSession(target, message, callerSessionKey, reply_to !== undefined || effect !== undefined
            ? { ...(reply_to !== undefined ? { replyTo: reply_to } : {}), ...(effect !== undefined ? { effect } : {}) }
            : undefined)
          : await agent.delegateToSession(target, message, callerSessionKey);

        if (result.ok) {
          return {
            content: [{ type: "text" as const, text: result.note ? `OK (${mode}). ${result.note}` : `OK (${mode}).` }],
          };
        }
        return {
          content: [{ type: "text" as const, text: `send_message failed: ${result.error}` }],
          isError: true,
        };
      },
      {
        alwaysLoad: true,
        searchHint: "send proactive message delegate direct identity group session",
      },
    ),
    defineTool(
      "rename_group_chat",
      [
        "Rename a real group chat in Telegram or iMessage.",
        "",
        "Use only when the user explicitly asks to change the group chat title. This mutates the actual chat title visible to participants.",
        "",
        "Target must be a group session key from `list_sessions` (for example `telegram:-1001234567` or `imessage:iMessage;+;chat...`). Do not pass identity names or DM sessions.",
        "",
        "Telegram requires the bot to be an admin with permission to change chat info. iMessage requires the imsg IMCore bridge to be injected (`imsg launch`).",
      ].join("\n"),
      {
        target: z.string().describe(
          "Group session key from list_sessions, e.g. `telegram:-1001234567` or `imessage:iMessage;+;chat...`.",
        ),
        title: z.string().min(1).max(128).describe(
          "New group chat title. Telegram accepts 1-128 characters; iMessage also requires a non-empty displayName.",
        ),
      },
      async ({ target, title }) => {
        const result = await agent.renameGroupChat(target, title);

        if (result.ok) {
          return {
            content: [{ type: "text" as const, text: "OK. Group chat title renamed." }],
          };
        }
        return {
          content: [{ type: "text" as const, text: `rename_group_chat failed: ${result.error}` }],
          isError: true,
        };
      },
      {
        searchHint: "rename group chat title telegram imessage imsg setChatTitle displayName",
      },
    ),
    defineTool(
      "react_to_message",
      [
        "React/tapback to a message in a session — the latest inbound message by default, or a specific one via `match`.",
        "",
        "Use for lightweight acknowledgements like liking, loving, laughing at, emphasizing, questioning, or removing a reaction from a message.",
        "",
        "The target is normally the current Session key from the system prompt. For another conversation, pass an identity name or session key. Without `match`, the tool reacts to the latest inbound provider message recorded for that session since Tomo started.",
        "",
        "`match` is a case-insensitive substring of the target message's text, searched over the chat's recent messages (newest first, seen since Tomo started). If nothing matches, the tool errors and nothing is sent.",
        "",
        "Reactions: `love`, `like`, `dislike`, `laugh`, `emphasize`, `question`. Telegram maps these to close emoji reactions; iMessage sends native tapbacks and requires the imsg IMCore bridge (`imsg launch`).",
      ].join("\n"),
      {
        target: z.string().describe(
          "Current session key, identity name, or session key to react in. Usually use the current Session key.",
        ),
        reaction: z.enum(["love", "like", "dislike", "laugh", "emphasize", "question"]).describe(
          "Cross-channel reaction/tapback to apply.",
        ),
        match: z.string().optional().describe(
          "Case-insensitive substring of the target message's text. Omit to react to the latest inbound message.",
        ),
        remove: z.boolean().default(false).describe(
          "Set true to remove Tomo's existing reaction/tapback of this type from the message.",
        ),
      },
      async ({ target, reaction, match, remove }) => {
        const result = await agent.reactToMessage(target, reaction, remove, match);

        if (result.ok) {
          // `Target:` names the message for the chat views (src/web/activity.ts toolOutcome), which show the
          // reaction on it. Only for a message in this conversation's own transcript: another one's words
          // never come back into this one (a group reacting in the owner's chat learns nothing of it). And
          // on a turn that is not the session's own (a group summoned into the owner's chat), only for that
          // group's own messages: the owner's private ones there are not the group's to read.
          const reacted = result.reacted?.session === callerSessionKey && (isOwnAudience() || fromTurnGroup(result.reacted))
            ? result.reacted : undefined;
          const target = reacted ? `\nTarget: ${JSON.stringify({ channel: reacted.channel, at: reacted.at, text: reacted.text })}` : "";
          return {
            content: [{ type: "text" as const, text: (remove ? "OK. Reaction removed." : "OK. Reaction sent.") + target }],
          };
        }
        return {
          content: [{ type: "text" as const, text: `react_to_message failed: ${result.error}` }],
          isError: true,
        };
      },
      {
        searchHint: "react reaction tapback latest message match telegram imessage imsg like love laugh",
      },
    ),
    defineTool(
      "edit_message",
      [
        "Edit the text of a message Tomo already sent — the most recent own message by default, or a specific one via `match`.",
        "",
        "Use when the user asks to fix or reword something Tomo just sent, or right after catching your own mistake (typo, wrong detail) in a delivered message.",
        "",
        "The target is normally the current Session key from the system prompt. `match` is a case-insensitive substring of the message's current text, searched over Tomo's own recent messages in the chat (newest first). Without `match`, the most recent message Tomo sent there is edited. Only messages sent since Tomo started are targetable. Long replies ship as multiple provider messages — each is edited separately, so use `match` to pick the right one.",
        "",
        "Platform limits: Telegram bots can edit their own messages for ~48 hours; the message shows an \"edited\" label. iMessage edits go through the imsg IMCore bridge (`imsg launch`) and are refused outright on macOS 26, where Apple removed the edit selectors OS-wide; where they do work, Apple allows edits only within 15 minutes of sending (max 5 edits, recipients can view the edit history), and pre-iOS 16 recipients see the edit as a separate \"Edited to: ...\" message. Telegram edits are capped at 4096 characters.",
      ].join("\n"),
      {
        target: z.string().describe(
          "Current session key, identity name, or session key of the conversation the message was sent in. Usually use the current Session key.",
        ),
        new_text: z.string().min(1).max(4000).describe(
          "Replacement text for the whole message (not a diff — the full new content).",
        ),
        match: z.string().optional().describe(
          "Case-insensitive substring of the message's current text, matched over Tomo's own recent messages only. Omit to edit the most recent message Tomo sent in the chat.",
        ),
      },
      async ({ target, new_text, match }) => {
        const result = await agent.editSentMessage(target, new_text, match);

        if (result.ok) {
          return {
            content: [{ type: "text" as const, text: "OK. Message edited." }],
          };
        }
        return {
          content: [{ type: "text" as const, text: `edit_message failed: ${result.error}` }],
          isError: true,
        };
      },
      {
        searchHint: "edit sent message fix typo correct reword change text telegram imessage imsg",
      },
    ),
    defineTool(
      "unsend_message",
      [
        "Unsend/delete a message Tomo already sent — the most recent own message by default, or a specific one via `match`.",
        "",
        "Use when the user asks to retract something Tomo sent, or right after an accidental or clearly wrong send. For fixing a typo or detail, prefer edit_message — unsending is more disruptive.",
        "",
        "Targeting works like edit_message: `match` is a case-insensitive substring searched over Tomo's own recent messages in the chat (newest first); without it, the most recent message Tomo sent there is unsent. Only messages sent since Tomo started are targetable, and long replies ship as multiple provider messages that must be unsent one by one.",
        "",
        "Platform limits: Telegram bots can delete their own messages for ~48 hours; deletion is silent (no placeholder). iMessage unsend goes through the imsg IMCore bridge (`imsg launch`), Apple allows unsend only within 2 minutes of sending, recipients see a \"message was unsent\" notice, and pre-iOS 16 recipients keep the original text.",
      ].join("\n"),
      {
        target: z.string().describe(
          "Current session key, identity name, or session key of the conversation the message was sent in. Usually use the current Session key.",
        ),
        match: z.string().optional().describe(
          "Case-insensitive substring of the message's text, matched over Tomo's own recent messages only. Omit to unsend the most recent message Tomo sent in the chat.",
        ),
      },
      async ({ target, match }) => {
        const result = await agent.unsendMessage(target, match);

        if (result.ok) {
          return {
            content: [{ type: "text" as const, text: "OK. Message unsent." }],
          };
        }
        return {
          content: [{ type: "text" as const, text: `unsend_message failed: ${result.error}` }],
          isError: true,
        };
      },
      {
        searchHint: "unsend delete retract undo sent message telegram imessage imsg",
      },
    ),
    // Scoped to the caller, like buildPeopleTools/buildRecallTools below:
    // the cron store is one table shared by every session, and a group
    // chat must not be able to read, remove, aim, or re-enable the owner's
    // DM jobs.
    // A getter, not the key: a summoned group's turns run on the owner's
    // dm: session, so the key alone would give the group the owner's scope.
    // A `groupFullAccess` group summoned in works with the owner's own jobs
    // and todos, as the owner's turn does; in its own chat, with the group's.
    ...buildCronTools(undefined, () => scheduleScope()),
    ...buildTodoTools({ caller: () => scheduleScope() }),
    // Per call, like the people tools below: a summoned group's turn on the
    // owner's dm: session gets the group's reach (no private/, no MEMORY.md),
    // decided by the same rule as the private-memory guard.
    ...buildMemoryTools({
      store: memoryStore,
      // The ledger's origin is resolved with the rest: the owner's own turn,
      // unless the turn in flight is a memory job's (the rollup runner marks
      // it when it dispatches the nudge, Agent.memoryOriginFor); a group's
      // turn is the group's, whatever runs beside it.
      access: () => {
        const bar = barFor();
        if (!bar) {
          // A full-access group's turn has the owner's reach; its writes are still the group's in the ledger.
          const fullGroup = agent.fullAccessGroup(callerSessionKey);
          return { privateBarred: false, canWrite: true, canWriteCore: true, contentFiles: true, origin: fullGroup ? groupOrigin(fullGroup) : agent.memoryOriginFor(callerSessionKey) ?? TURN_ORIGIN };
        }
        // The one group the turn belongs to (as for request_permission):
        // its folder under groups/ is the only place it writes. None for a
        // batch spanning several chats.
        const groupKey = groupKeyFor(bar, callerSessionKey, () => agent.scopedCallerKey(callerSessionKey));
        // The shared memory that group sees (its `memory` policy); a batch of several chats, what all of them see.
        const view = agent.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory;
        return { privateBarred: true, canWrite: true, canWriteCore: false, origin: groupOrigin(groupKey), view, ...(groupKey ? { groupDir: groupMemoryDir(groupKey) } : {}) };
      },
      askOwner,
    }),
    // Closing the nightly memory check's findings: the owner's DM session
    // only, and only once the loop acts (memory.verify.act; off, the tool
    // list is shadow mode's). Per call it refuses any turn that is not the
    // owner's own on the full prompt, before reading anything.
    ...(ownerSession && memoryLoopActs() ? buildMemoryCheckTools({
      db: () => sharedTomoDb(config.dbPath),
      historyDir: () => memoryHistoryDir(config.tomoHome),
      allowed: () => agent.canResolveMemoryChecks(callerSessionKey),
      acts: memoryLoopActs,
    }) : []),
    // The owner's DM spawns and steers sub-sessions; a summoned group's turn
    // on it may not by itself (scope undefined): task_spawn becomes a
    // request to the owner in that group (askOwner), and runs as the
    // owner's own once allowed. The others stay refused: their answers
    // would show the owner's tasks to the group. A `groupFullAccess` group's own session gets
    // them too, scoped to the group: its tasks report back to it. So does a
    // group whose policy has `subsessions` on, for its own turns only; its
    // tasks get the group's limits (group-policy.ts taskAccess), and no
    // message of its chat counts as the owner's own words (`groupScope`).
    ...((ownerSession || fullAccessSession || taskGroupSession) && agent.subsessions ? buildTaskOwnerTools({
      service: () => agent.subsessions,
      scope: () => (taskGroupSession ? agent.groupTaskScope(callerSessionKey)
        : (ownerSession ? isOwnAudience() : fullAccessTurn()) ? callerSessionKey : undefined),
      ...(taskGroupSession ? { groupScope: true } : {}),
      ownerMessages: () => agent.turnOwnerMessages(callerSessionKey),
      managedReady: () => agent.managedReady(),
      managedRepo: (repo, branch) => agent.managedRepo(repo, branch),
      acpAgents: () => (config.acp.enabled ? config.acp.agents : undefined),
      // A summoned group's turn asks the owner in that group; allowed, the call runs as the owner's own.
      // Not for a `subsessions` group: a turn it may not manage them on is refused.
      ...(taskGroupSession ? {} : { askOwner, ownerScope: callerSessionKey }),
      // A group's task runs on Claude only (runtime/select.ts): no OpenCode model is offered to it.
      providerModels: config.runtimes.opencode.enabled && !taskGroupSession ? config.runtimes.opencode.models : [],
    }) : []),
    ...buildPetTools(),
    ...buildLcmTools({
      sdkSessionIdFor: () => agent.sdkSessionIdFor(callerSessionKey),
      sdkSessionsDir: config.sdkSessionsDir,
      workspaceDir: config.workspaceDir,
      sessionsDir: config.sessionsDir,
      sessionKey: callerSessionKey,
      reserveCompact: (sdkSessionId) => agent.reserveCompact(callerSessionKey, sdkSessionId),
      finishCompact: (reservation) => agent.finishCompact(reservation),
    }),
    // Group sessions never see private people records through these tools —
    // same boundary as the private memory subtree they live in.
    //
    // A getter, for the same reason as the cron tools above: the session key
    // alone says "private DM" for a turn a SUMMONED GROUP is steering, since
    // that group's messages run on the owner's dm: session. `isOwnAudience`
    // resolves the turn's real audience and fails closed on a mixed batch.
    ...buildPeopleTools({
      includePrivate: () => (isOwnAudience() && !isGroupSessionKey(callerSessionKey)) || fullAccessTurn(),
      // A group whose `memory.visible` does not name people/ sees no record at all (as its prompt's roster).
      hidden: () => {
        const bar = barFor();
        if (!bar) return false;
        const groupKey = groupKeyFor(bar, callerSessionKey, () => agent.scopedCallerKey(callerSessionKey));
        return !isMemoryPathVisible("people", agent.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory);
      },
    }),
    // Bound to the calling session's key: recall can only read the caller's
    // own transcript, so group sessions cannot search DM history.
    //
    // Binding the key is not enough during a summon: the caller's own
    // transcript IS the owner's private DM history, and the turn asking for
    // it belongs to a group. Rather than silently searching a narrower
    // slice, recall refuses for the duration of such a turn — the owner can
    // ask again in their own DM, or dismiss the summon.
    ...buildRecallTools({
      search: (opts) => agent.searchSessionTranscript(callerSessionKey, opts),
      recall: (opts) => agent.recallSessionTranscript(callerSessionKey, opts),
      // Counted so the share of searches that find nothing can be watched
      // (tomo_recall_searches_total). The outcome only: never the query.
      onSearch: ({ matched, stopped }) => watchBus.publish({
        type: "recall", sessionKey: callerSessionKey, matched, stopped,
      }),
      canSearch: isOwnAudience,
      // scope "all" (this conversation and every group chat): the owner's
      // DM session only, and there only on a turn that is the owner's alone
      // and runs on the full prompt (Agent.canRecallGroupChats). One way:
      // no session gets a way to search the owner's DM from elsewhere.
      ...(ownerSession ? {
        scopeAll: {
          allowed: () => agent.canRecallGroupChats(callerSessionKey),
          groups: () => agent.groupRecallSources(),
          recallGroup: (key: string, opts: Parameters<Agent["recallGroupTranscript"]>[1]) => agent.recallGroupTranscript(key, opts),
        },
      } : {}),
    }),
    // Tomo's home: the owner's DM session only (a group never gets the
    // tool), and even there refused while a summoned group steers the turn.
    ...(ownerSession || fullAccessSession ? buildHomeTools({
      workspaceDir: config.workspaceDir,
      allowed: ownerSession ? isOwnAudience : fullAccessTurn,
      service: homeService,
    }) : []),
    // Absent while the broker is off. On a group session they are listed and
    // refuse, so the model can say why.
    ...(agent.credentialBroker
      ? buildCredentialTools({
        broker: agent.credentialBroker,
        sessionKey: callerSessionKey,
        // Never a group's, full access or not: the value is typed as the next
        // message in the chat the turn came from, which for a group is the group.
        canUse: () => isOwnAudience() && isDmSessionKey(callerSessionKey) && !fullAccessTurn(),
        origin: () => agent.turnOrigin(callerSessionKey),
      })
      : []),
    // On every session: a group's own, and the owner's dm: session for a
    // summoned group's turns. It refuses on a turn that is not sandboxed
    // (the owner's own) and on one no single group can be held to.
    ...buildPermissionTools({
      broker: agent.permissionBroker,
      sessionKey: callerSessionKey,
      scope: () => {
        const bar = barFor();
        if (!bar) return { refusal: PERMISSION_NOT_SANDBOXED };
        const groupKey = groupKeyFor(bar, callerSessionKey, () => agent.scopedCallerKey(callerSessionKey));
        if (!groupKey) return { refusal: PERMISSION_NO_GROUP };
        return agent.mayAskOwner(callerSessionKey, groupKey) ? { groupKey } : { refusal: PERMISSION_NOT_ASKED };
      },
    }),
  ], denied);
}

/** `tools` without those named in `denied`. */
function withoutDenied(tools: RuntimeTool[], denied: readonly string[]): RuntimeTool[] {
  return denied.length === 0 ? tools : tools.filter((tool) => !denied.includes(tool.name));
}

/**
 * A sub-session's tools: a whitelist, not the main set minus a few. It
 * reports through its task_* tools, schedules check-backs on its own key,
 * reads the people roster and memory, and (the owner's tasks) writes under
 * memory/projects/. No send_message (it speaks only to its owning scope,
 * through task_reply and task_ask), no other memory writes, no people writes,
 * no todos, no home, no credentials.
 */
/**
 * The tools of an owner's task as a host that registers one catalog for
 * every session needs them (runtime/opencode): names, descriptions and
 * schemas of the owner-scoped set, whatever any record says. Not for calling:
 * each session runs the handlers of its own key's set.
 */
export function ownerTaskToolCatalog(agent: Agent): RuntimeTool[] {
  return buildSubsessionTools(agent, taskSessionKey("s1"), { ownerScoped: true });
}

function buildSubsessionTools(agent: Agent, taskKey: string, catalog?: { ownerScoped: true }): RuntimeTool[] {
  // Privacy follows the owning scope; unknown fails closed (as a group).
  const groupScope = (): boolean => (catalog ? false : agent.isPrivateMemoryBarred(taskKey));
  return [
    ...buildTaskSelfTools({ service: () => agent.subsessions, key: taskKey }),
    // Bound to the task key: a task schedules check-backs on itself only.
    ...buildCronTools(undefined, taskKey),
    // No recall: a task's turns are not recorded in a Tomo transcript (its
    // output never reaches a chat), so there is nothing to search; its
    // record (task_status) and the SDK's own context are what it has.
    ...buildPeopleTools({
      includePrivate: () => !groupScope(),
      hidden: () => groupScope() && !isMemoryPathVisible("people", agent.barredGroupAccess(taskKey, taskKey, { once: false }).memory),
    }).filter((t) => t.name === "list_people"),
    // The owner's task writes whole files and appends, under projects/ only,
    // marked with its id (MemoryStore holds it to that); the rest of what
    // should be saved goes in its report. A group-scoped task reads only.
    ...buildMemoryTools({
      store: memoryStore,
      access: () => {
        if (!groupScope()) {
          const id = taskIdFromSessionKey(taskKey);
          return id
            ? { privateBarred: false, canWrite: true, canWriteCore: false, contentFiles: true, subsession: id, origin: taskOrigin(id) }
            : { privateBarred: false, canWrite: false, canWriteCore: false };
        }
        // A group-scoped task sees its own group's folder, no other's.
        const parent = agent.subsessions?.parentKeyOf(taskKey);
        const view = agent.barredGroupAccess(taskKey, taskKey, { once: false }).memory;
        return { privateBarred: true, canWrite: false, canWriteCore: false, view, ...(parent && isGroupSessionKey(parent) ? { groupDir: groupMemoryDir(parent) } : {}) };
      },
      ...(groupScope() ? { readOnly: true } : { subsession: true }),
    }),
  ];
}
