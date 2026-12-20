import { z } from "zod";
import { config } from "../config.js";
import { isGroupSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import { defineTool } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import type { CallerScope } from "./caller-scope.js";

/**
 * The messaging tools of the `tomo-internal` server: the conversations Tomo
 * can reach, and sending, reacting to, editing and unsending messages there.
 * Delegate-to-self is not blocked (see ProactiveSendService.delegateToSession).
 */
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

function listSessionsTool({ agent }: CallerScope): RuntimeTool {
  return defineTool(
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
  );
}

function sendMessageTool({ agent, key: callerSessionKey }: CallerScope): RuntimeTool {
  const identityHint = config.owner
    ? `The owner's DM: target "${config.owner.name}" (or "owner").`
    : `No owner is configured — use a session key form instead.`;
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
  );
}

function renameGroupChatTool({ agent }: CallerScope): RuntimeTool {
  return defineTool(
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
  );
}

function reactToMessageTool({ agent, key: callerSessionKey, isOwnAudience }: CallerScope): RuntimeTool {
  /** A message from the group the turn in flight answers (scopedCallerKey: a summoned group's own key). */
  const fromTurnGroup = (message: { channel: string; chatId: string }): boolean => {
    const scoped = agent.scopedCallerKey(callerSessionKey);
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
  );
}

function editMessageTool({ agent }: CallerScope): RuntimeTool {
  return defineTool(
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
  );
}

function unsendMessageTool({ agent }: CallerScope): RuntimeTool {
  return defineTool(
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
  );
}
