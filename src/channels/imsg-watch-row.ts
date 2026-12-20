import { CHAT_COMMAND_NAMES, parseTasksCommand, TASKS_COMMAND } from "./chat-commands.js";

/**
 * The pure parts of handling one `imsg` watch row: reading its loosely typed
 * fields, recognizing a slash command, and joining markers with the text.
 * Everything with a side effect or an ordering constraint (cursor, dedupe,
 * dispatch, generation checks) stays in `ImsgChannel.processWatchRow`.
 */

/** Slash commands recognized by all channels. */
const KNOWN_COMMANDS = new Set(CHAT_COMMAND_NAMES);

/** The scalar fields of a watch row, with a wrong-typed field read as absent. */
export interface ImsgWatchRowFields {
  /** chat.db chat GUID, verbatim; "" for a malformed/unjoined row. */
  chatGuid: string;
  /** chat.db message GUID; "" when the row carries none. */
  guid: string;
  text: string;
  isFromMe: boolean;
  /** The sender's handle as reported (not normalized); "" when absent. */
  sender: string;
  /** The address this Mac's account received the row at (sent from, for our own rows); "" when absent. */
  destination: string;
  /** Display name, falling back to the handle, then "Unknown". */
  senderName: string;
  /** `created_at` in ms, or the current time when missing or unparseable. */
  timestampMs: number;
  /** Flagged by imsg, or a group GUID (contains ";+;", e.g. "any;+;<hex>"). */
  isGroup: boolean;
  chatTitle: string | undefined;
  /**
   * Set only on genuine long-press → Reply rows; "" otherwise. `reply_to_guid`
   * is deliberately not read: chat.db sets it on virtually every message.
   */
  threadOriginatorGuid: string;
}

export function readWatchRowFields(data: Record<string, unknown>): ImsgWatchRowFields {
  const chatGuid = typeof data.chat_guid === "string" ? data.chat_guid : "";
  const sender = typeof data.sender === "string" ? data.sender : "";
  const timestamp = typeof data.created_at === "string" ? Date.parse(data.created_at) : NaN;
  return {
    chatGuid,
    guid: typeof data.guid === "string" ? data.guid : "",
    text: typeof data.text === "string" ? data.text : "",
    isFromMe: data.is_from_me === true,
    sender,
    destination: typeof data.destination_caller_id === "string" ? data.destination_caller_id : "",
    senderName: (typeof data.sender_name === "string" && data.sender_name) || sender || "Unknown",
    timestampMs: Number.isFinite(timestamp) ? timestamp : Date.now(),
    isGroup: data.is_group === true || chatGuid.includes(";+;"),
    chatTitle: (typeof data.chat_name === "string" && data.chat_name) || undefined,
    threadOriginatorGuid: typeof data.thread_originator_guid === "string" ? data.thread_originator_guid : "",
  };
}

/**
 * Did a row arrive over iMessage, chat.db's `message.service`? iMessageLite is
 * iMessage relayed by satellite. Only iMessage vouches for its sender: an SMS
 * or RCS sender number is whatever the sending network claims, so anyone can
 * send one "from" the owner's number. Anything else, unknown values included,
 * is not iMessage.
 */
export function isImessageService(service: string): boolean {
  return service === "iMessage" || service === "iMessageLite";
}

/**
 * The known slash command a message text is, if any. `/task` / `/tasks` also
 * match in any case, with surrounding whitespace (the phone may capitalize or
 * pad it); every other command must start the text, lower-case. An unknown
 * `/word` is not a command: the caller treats it as an ordinary message.
 */
export function parseWatchRowCommand(text: string): { command: string; args: string } | undefined {
  const tasksCommand = parseTasksCommand(text);
  if (!tasksCommand && !text.startsWith("/")) return undefined;
  const [first = "", ...rest] = text.slice(1).split(/\s+/);
  const command = tasksCommand ? TASKS_COMMAND : first;
  if (!KNOWN_COMMANDS.has(command)) return undefined;
  return { command, args: tasksCommand ? tasksCommand.args : rest.join(" ") };
}

/** The non-empty markers, space-joined, in front of the text (if any). */
export function composeInboundText(text: string, markers: readonly string[]): string {
  const joined = markers.filter(Boolean).join(" ");
  if (!text) return joined;
  return joined ? `${joined} ${text}` : text;
}
