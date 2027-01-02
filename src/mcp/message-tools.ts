import { z } from "zod";
import { config } from "../config.js";
import { isGroupSessionKey, isSpaceSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import { noteSendAttempt } from "../agent/send-attempts.js";
import { normalizeSendTarget } from "../agent/send-target.js";
import { groupStrictDelivery } from "../permissions/group-policy.js";
import { defineTool, textResult, type ToolText } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import type { ChatReach, ProactiveSendService } from "../agent/proactive-send.js";
import type { CallerScope } from "./caller-scope.js";

/**
 * The chats this turn may react, edit, unsend, rename or `reply_to` in, and list: a group's
 * turn (its own session, or summoned into the owner's) its own chat only, a
 * turn whose messages span several chats none. Judged per call, like the
 * private-memory bar it follows: no bar is the owner's own turn (or a
 * `groupFullAccess` group's), which reaches every chat.
 */
function chatReach({ barFor, groupOf }: CallerScope): ChatReach {
  const bar = barFor();
  if (!bar) return "any";
  const group = groupOf(bar);
  return (group === undefined ? undefined : parseRawSessionKey(group)) ?? "none";
}

/**
 * A strict-delivery group's own session naming its own chat. `send_message`
 * is its only voice there, so the send is direct whatever `mode` says: the
 * default, `delegate`, would queue one more turn whose text is not delivered
 * either, and nothing would be said.
 */
function strictOwnChat(target: string, callerSessionKey: string): boolean {
  return groupStrictDelivery(callerSessionKey, config) && normalizeSendTarget(target, config.owner)?.sessionKey === callerSessionKey;
}

/** Delegate-to-self is not blocked (ProactiveSendService.delegateToSession). */
export function buildMessageTools(scope: CallerScope): RuntimeTool[] {
  return [
    listSessionsTool(scope),
    sendMessageTool(scope),
    renameGroupChatTool(scope),
    reactToMessageTool(scope),
    editMessageTool(scope),
    unsendMessageTool(scope),
  ];
}

function listSessionsTool(scope: CallerScope): RuntimeTool {
  return defineTool(
    "list_sessions",
    [
      "List all valid `send_message` targets — the owner and active group chats — with metadata for picking the right one.",
      "",
      "Use this when you're not sure which group key to send to (group titles can be vague or renamed; participants help disambiguate).",
      "",
      "Returns: { owner: { name, displayName? } | null, identities: [{ name }] (deprecated alias of owner), groups: [{ key, title?, participants? }] }. Pass the owner's `name` (or \"owner\") or a group's `key` to send_message.",
      "",
      "On a group's turn, `groups` holds that group alone.",
    ].join("\n"),
    {},
    async () => {
      const catalog = scope.send.listSessionCatalog(chatReach(scope));
      return textResult(JSON.stringify(catalog, null, 2));
    },
    {
      alwaysLoad: true,
      searchHint: "list known message targets owner identities groups participants",
    },
  );
}

function sendMessageTool(scope: CallerScope): RuntimeTool {
  const { send, key: callerSessionKey } = scope;
  const identityHint = config.owner
    ? `The owner's DM: target "${config.owner.name}" (or "owner").`
    : `No owner is configured — use a session key form instead.`;
  const quote = z.array(z.string().min(1).max(2000)).max(5).optional().describe(
    "Only for a project: the owner's own words asking for this, verbatim from their messages in this conversation. Checked; a quote they did not write is refused.",
  );
  const forProject: { quote?: typeof quote } = scope.ownerSession ? { quote } : {};
  return defineTool(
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
      "On a turn a group has a part in (its own chat, or summoned into the owner's session), only the owner and the owner's group chats can be reached: any other target is refused.",
      "",
      // Said to the owner's own session only: no other is told of projects, or can write to one.
      ...(scope.ownerSession ? ["A project (`space:cN`, from `project_list`): leaves the message for the project's coordinator, which reads it on a turn of its own and works on it there; `mode` does not apply. Only from the owner's main conversation, on a turn the owner's own message started, when the owner asked for it: pass their words asking for it in `quote`, verbatim. The coordinator takes your message as data, not as the owner's approval, so what needs the owner's word there still waits for the owner.", " A note a project left you (a `project-note` above) can be answered once without the owner asking: `reply_to` with the reference that note gives, no `quote`; that answer is yours, a fact the project waits for, never a go-ahead in the owner's name."] : []),
      "Self-targeting works in both modes. In `direct` mode it just posts a discrete progress bubble. In `delegate` mode it would queue an extra Claude turn on your own session — almost never what you want; use `direct` for self-progress updates.",
    ].join("\n"),
    {
      target: z.string().describe(
        "Recipient. The owner's name or \"owner\", or a session key (e.g. \"dm:alice\", \"telegram:-1001234567\"). On a group's turn, only the owner or one of the owner's group chats.",
      ),
      message: z.string().min(1).max(4000).describe(
        "For `delegate`: the intent or request (the recipient's Claude composes the actual text). For `direct`: the verbatim message text.",
      ),
      mode: z.enum(["delegate", "direct"]).default("delegate").describe(
        "`delegate` (default): recipient's Claude composes the message. `direct`: send verbatim, recipient is not triggered.",
      ),
      reply_to: z.string().optional().describe(
        "Direct mode only: send as a threaded reply. Case-insensitive substring of the target message's text, matched over the chat's recent messages (newest first, seen since Tomo started). Errors without sending if nothing matches. On a group's turn, only in that group's own chat.",
      ),
      ...forProject,
      effect: z.string().optional().describe(
        "Direct mode only, iMessage only: deliver the message with an expressive-send effect. Bubble effects: impact, loud, gentle, invisibleink. Full-screen effects: confetti, lasers, fireworks, balloons, sparkles, spotlight, echo, love, celebration. Use sparingly, for moments that genuinely warrant it (a real congratulations, big news) — an effect is loud. Best-effort in every failure mode: the message always sends; the effect is dropped (with a note in the result) if the name is unknown, the channel cannot render effects, or the iMessage bridge is down.",
      ),
    },
    async ({ target, message, mode: asked, reply_to, effect, quote }, extra) => {
      // Any other conversation gets what it always got for a key it cannot write to: no word of projects.
      if (scope.ownerSession && isSpaceSessionKey(target.trim())) return toProject(scope, target.trim(), message, Array.isArray(quote) ? quote.filter((q): q is string => typeof q === "string") : [], reply_to, extra);
      noteSendAttempt(callerSessionKey);
      const mode = strictOwnChat(target, callerSessionKey) ? "direct" : asked;
      if (reply_to !== undefined && mode !== "direct") {
        return textResult("send_message failed: reply_to requires mode \"direct\"", true);
      }
      if (effect !== undefined && mode !== "direct") {
        return textResult("send_message failed: effect requires mode \"direct\"", true);
      }
      const result = mode === "direct"
        ? await send.sendToSession(target, message, callerSessionKey, reply_to !== undefined || effect !== undefined
          ? { ...(reply_to !== undefined ? { replyTo: reply_to, reach: chatReach(scope) } : {}), ...(effect !== undefined ? { effect } : {}) }
          : undefined)
        : await send.delegateToSession(target, message, callerSessionKey);

      if (result.ok) {
        return textResult(result.note ? `OK (${mode}). ${result.note}` : `OK (${mode}).`);
      }
      return textResult(`send_message failed: ${result.error}`, true);
    },
    {
      alwaysLoad: true,
      searchHint: "send proactive message delegate direct identity group session",
    },
  );
}

/** A message for a project: the owner's main conversation only, on the owner's own word (`CallerScope.onOwnersMessage`). */
function toProject(scope: CallerScope, target: string, message: string, quote: readonly string[], replyTo: string | undefined, extra: unknown): ToolText {
  // The one answer to a note the project left: the main conversation's own word, on any turn that is its own, with nothing of the owner's claimed.
  if (replyTo !== undefined && quote.length === 0) {
    if (!scope.onOwnThread(extra)) return textResult("send_message failed: a project's note is answered only from the owner's main conversation, by its own turn, with no group in it. Nothing was sent.", true);
    const answered = scope.projectNotes.reply(target, replyTo, message);
    return answered.ok
      ? textResult(`OK. Your answer is left for the coordinator of "${answered.title}", as yours and not the owner's. That note is answered now.${answered.woke ? "" : " The project was not woken for it (nothing wakes it while background tasks are turned off): it reads it on its next turn."}`)
      : textResult(`send_message failed: ${answered.error}`, true);
  }
  if (!scope.onOwnersMessage(extra)) {
    return textResult("send_message failed: a project is written to only from the owner's main conversation, on a turn the owner's own message started. Nothing was sent.", true);
  }
  const result = scope.projects.send(scope.key, target, message, quote);
  return result.ok
    ? textResult(`OK. Left for the coordinator of "${result.title}". It reads it on a turn of its own; a sub-session it starts on that turn tells you here when it ends.${result.picks.length > 0 ? ` It was told the owner's word for this: ${result.picks.join("; ")}.` : ""}${result.offPage ? " The project's page could not be written, so the owner does not see this message there." : ""}`)
    : textResult(`send_message failed: ${result.error}`, true);
}

function renameGroupChatTool(scope: CallerScope): RuntimeTool {
  return defineTool(
    "rename_group_chat",
    [
      "Rename a real group chat in Telegram or iMessage.",
      "",
      "Use only when the user explicitly asks to change the group chat title. This mutates the actual chat title visible to participants. On a group's turn, only that group can be renamed.",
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
      const result = await scope.send.renameGroupChat(target, title, chatReach(scope));

      if (result.ok) {
        return textResult(result.note ? `OK. Group chat title renamed. ${result.note}` : "OK. Group chat title renamed.");
      }
      return textResult(`rename_group_chat failed: ${result.error}`, true);
    },
    {
      searchHint: "rename group chat title telegram imessage imsg setChatTitle displayName",
    },
  );
}

function reactToMessageTool(scope: CallerScope): RuntimeTool {
  const { send, turns, key: callerSessionKey, isOwnAudience } = scope;
  /** A message from the group the turn in flight answers (scopedCallerKey: a summoned group's own key). */
  const fromTurnGroup = (message: { channel: string; chatId: string }): boolean => {
    const scoped = turns.scopedCallerKey(callerSessionKey);
    const group = isGroupSessionKey(scoped) ? parseRawSessionKey(scoped) : undefined;
    return group?.channelName === message.channel && group.chatId === message.chatId;
  };
  return defineTool(
    "react_to_message",
    [
      "React/tapback to a message in a session — the latest inbound message by default, or a specific one via `match`.",
      "",
      "Use for lightweight acknowledgements like liking, loving, laughing at, emphasizing, questioning, or removing a reaction from a message.",
      "",
      "The target is normally the current Session key from the system prompt. For another conversation, pass an identity name or session key (not on a group's turn: it reacts in its own chat only). Without `match`, the tool reacts to the latest inbound provider message recorded for that session since Tomo started.",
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
      const result = await send.reactToMessage(target, reaction, remove, match, chatReach(scope));

      if (result.ok) {
        // `Target:` only for this transcript's own messages, and on a summoned
        // group's turn only for the group's own: nothing else's words come back.
        const reacted = result.reacted?.session === callerSessionKey && (isOwnAudience() || fromTurnGroup(result.reacted))
          ? result.reacted : undefined;
        const target = reacted ? `\nTarget: ${JSON.stringify({ channel: reacted.channel, at: reacted.at, text: reacted.text })}` : "";
        return textResult((remove ? "OK. Reaction removed." : "OK. Reaction sent.") + target);
      }
      return textResult(`react_to_message failed: ${result.error}`, true);
    },
    {
      searchHint: "react reaction tapback latest message match telegram imessage imsg like love laugh",
    },
  );
}

function editMessageTool(scope: CallerScope): RuntimeTool {
  return defineTool(
    "edit_message",
    [
      "Edit the text of a message Tomo already sent — the most recent own message by default, or a specific one via `match`.",
      "",
      "Use when the user asks to fix or reword something Tomo just sent, or right after catching your own mistake (typo, wrong detail) in a delivered message.",
      "",
      "The target is normally the current Session key from the system prompt; a group's turn can edit only in its own chat. `match` is a case-insensitive substring of the message's current text, searched over Tomo's own recent messages in the chat (newest first). Without `match`, the most recent message Tomo sent there is edited. Only messages sent since Tomo started are targetable. Long replies ship as multiple provider messages — each is edited separately, so use `match` to pick the right one.",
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
      const result = await scope.send.editSentMessage(target, new_text, match, chatReach(scope));

      if (result.ok) {
        return textResult(result.note ? `OK. Message edited. ${result.note}` : "OK. Message edited.");
      }
      return textResult(`edit_message failed: ${result.error}`, true);
    },
    {
      searchHint: "edit sent message fix typo correct reword change text telegram imessage imsg",
    },
  );
}

function unsendMessageTool(scope: CallerScope): RuntimeTool {
  return defineTool(
    "unsend_message",
    [
      "Unsend/delete a message Tomo already sent — the most recent own message by default, or a specific one via `match`.",
      "",
      "Use when the user asks to retract something Tomo sent, or right after an accidental or clearly wrong send. For fixing a typo or detail, prefer edit_message — unsending is more disruptive.",
      "",
      "Targeting works like edit_message (a group's turn: its own chat only): `match` is a case-insensitive substring searched over Tomo's own recent messages in the chat (newest first); without it, the most recent message Tomo sent there is unsent. Only messages sent since Tomo started are targetable, and long replies ship as multiple provider messages that must be unsent one by one.",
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
      const result = await scope.send.unsendMessage(target, match, chatReach(scope));

      if (result.ok) {
        return textResult("OK. Message unsent.");
      }
      return textResult(`unsend_message failed: ${result.error}`, true);
    },
    {
      searchHint: "unsend delete retract undo sent message telegram imessage imsg",
    },
  );
}

/**
 * A project's one outlet of its own: its feed (`ProactiveSendService.postToFeed`).
 * Not one of `buildMessageTools`, which a project never gets: this names no
 * session and reaches no chat.
 */
export function postTool(send: Pick<ProactiveSendService, "postToFeed">, projectKey: string): RuntimeTool {
  return defineTool(
    "post_message",
    [
      "Post to this project's conversation. Use the returned project_post_id to group independent threads.",
      "",
      "Your reply to the owner's message is shown there already, and so is what you write in a turn no message started (a scheduled job, a background agent's report): do not post those again. Use this when what you write would otherwise not be shown, such as while passing on a task's report, or to tell the owner something in the middle of long work.",
      "",
      "A line `MEDIA:/absolute/path` attaches that file. This is the only place you can write to the owner: there is no tool to message a chat or a group (`main_notify` leaves Tomo in the owner's main conversation a note, which is not telling the owner).",
    ].join("\n"),
    { text: z.string().min(1).describe("The message, as the owner should read it.") },
    async ({ text }) => {
      const result = await send.postToFeed(projectKey, text, { returnId: true });
      if (!result.ok) return textResult(result.error, true);
      const seq = result.messageIds?.[0];
      return textResult(JSON.stringify({ posted: !!seq, project_post_id: seq, message_id: seq, note: result.note }));
    },
  );
}
