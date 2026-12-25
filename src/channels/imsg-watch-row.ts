import { CHAT_COMMAND_NAMES, parseTasksCommand, TASKS_COMMAND } from "./chat-commands.js";

/** The pure parts of one watch row; anything with a side effect or ordering stays in `ImsgChannel.processWatchRow`. */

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
  /** Long-press Reply rows only; `reply_to_guid` is set on nearly every message, so not read. */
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

/** Only iMessage vouches for its sender: an SMS or RCS number is whatever the network claims. Unknown is not iMessage. */
export function isImessageService(service: string): boolean {
  return service === "iMessage" || service === "iMessageLite";
}

/** A slash command a row carries: its name and the rest of the text. */
export interface WatchRowCommand { command: string; args: string }

/** `/task(s)` in any case and padding; every other command starts the text, lower-case. Unknown `/word` is a message. */
export function parseWatchRowCommand(text: string): WatchRowCommand | undefined {
  const tasksCommand = parseTasksCommand(text);
  if (!tasksCommand && !text.startsWith("/")) return undefined;
  const [first = "", ...rest] = text.slice(1).split(/\s+/);
  const command = tasksCommand ? TASKS_COMMAND : first;
  if (!KNOWN_COMMANDS.has(command)) return undefined;
  return { command, args: tasksCommand ? tasksCommand.args : rest.join(" ") };
}

/** Without the U+FFFC iMessage puts in the text where each attachment sits. */
export function withoutAttachmentPlaceholders(text: string): string {
  return text.includes("\uFFFC") ? text.replaceAll("\uFFFC", "").trim() : text;
}

/** The non-empty markers, space-joined, in front of the text (if any). */
export function composeInboundText(text: string, markers: readonly string[]): string {
  const joined = markers.filter(Boolean).join(" ");
  if (!text) return joined;
  return joined ? `${joined} ${text}` : text;
}
