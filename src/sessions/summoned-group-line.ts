/**
 * A summoned group's message as the owner's apps show it: from that group,
 * by its sender, with the `[group …] <name>: ` head the model reads taken off.
 *
 * Only the owner's conversation (`dm:` keys) has such lines, and the history
 * route is the only reader. The head is rebuilt with the formatters that wrote
 * it and must match the record's text exactly, so a line whose text does not
 * start with it (rewritten, or typed to look like one) stays a plain message.
 * A record from before `groupOrigin` was written (dated before
 * LEGACY_LINES_BEFORE) is read from its head alone: its title and name are
 * there, but whether the owner said it and which chat it came from are not.
 * A later record without `groupOrigin` is a plain message whatever its text
 * says: the owner could have typed a head into their own private chat.
 */

import { formatGroupLineHead, formatGroupTag } from "../agent/inbound-markers.js";
import { isGroupSessionKey } from "./keys.js";
import type { SessionMessage, SummonedGroupOrigin } from "./types.js";

/**
 * Records dated from here on are written by a Tomo that records
 * `groupOrigin`, or by an older one whose summoned lines then show as they
 * did before (with their head). Never moved later: it bounds how long a typed
 * head can pass for a group's line.
 */
export const LEGACY_LINES_BEFORE = Date.UTC(2026, 11, 21);

export interface SummonedGroupLine {
  /** The group's title; absent when it was not known. */
  title?: string;
  /** Who said it: the people-registry name, else the name the group shows. */
  sender: string;
  /** The owner said it, as the channel verified. Absent: someone else, or not known. */
  owner?: true;
  /** The message without its head. */
  text: string;
}

/**
 * The line, and the group's session key when the record names one: whose
 * files the line's attachment markers may name. The key is for the history
 * route only and is not sent.
 */
export interface SummonedGroupRead { line: SummonedGroupLine; chat?: string }

/** Long enough for any title or name a channel gives; a longer one is not ours. */
const FIELD_LIMIT = 1024;

/** `[group "Title"] ` / `[group] `: formatGroupTag's output, then the space formatGroupText puts after it. */
const TAG_RE = /^\[group(?: ("(?:[^"\\]|\\.)*"))?\] /;

export function summonedGroupLine(
  record: Pick<SessionMessage, "role" | "channel" | "content" | "senderName" | "groupOrigin" | "timestamp">,
): SummonedGroupRead | undefined {
  if (record.role !== "user" || record.channel === "web") return undefined;
  const senderName = record.senderName;
  if (typeof senderName !== "string" || !senderName || senderName.length > FIELD_LIMIT) return undefined;
  if (record.groupOrigin !== undefined) {
    const origin = validOrigin(record.groupOrigin);
    if (!origin) return undefined;
    const head = `${formatGroupTag(origin.title)} ${formatGroupLineHead(senderName, origin.canonical)}`;
    if (!record.content.startsWith(head)) return undefined;
    return {
      line: {
        ...(origin.title !== undefined ? { title: origin.title } : {}),
        sender: origin.canonical ?? senderName,
        ...(origin.owner ? { owner: true } : {}),
        text: record.content.slice(head.length),
      },
      ...(origin.chat !== undefined ? { chat: origin.chat } : {}),
    };
  }
  if (!(record.timestamp < LEGACY_LINES_BEFORE)) return undefined;
  const line = legacyLine(record.content, senderName);
  return line && { line };
}

function validOrigin(value: unknown): SummonedGroupOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { title, canonical, owner, chat } = value as Record<string, unknown>;
  const field = (v: unknown) => v === undefined || (typeof v === "string" && v.length > 0 && v.length <= FIELD_LIMIT);
  if (!field(title) || !field(canonical) || !field(chat) || (owner !== undefined && owner !== true)) return undefined;
  if (typeof chat === "string" && !isGroupSessionKey(chat)) return undefined;
  return {
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof canonical === "string" ? { canonical } : {}),
    ...(owner === true ? { owner: true } : {}),
    ...(typeof chat === "string" ? { chat } : {}),
  };
}

function legacyLine(content: string, senderName: string): SummonedGroupLine | undefined {
  const tag = TAG_RE.exec(content);
  if (!tag) return undefined;
  let title: string | undefined;
  if (tag[1] !== undefined) {
    try { title = JSON.parse(tag[1]) as string; } catch { return undefined; }
    if (typeof title !== "string" || !title) return undefined;
  }
  const rest = content.slice(tag[0].length);
  const plain = formatGroupLineHead(senderName);
  if (rest.startsWith(plain)) return { ...(title ? { title } : {}), sender: senderName, text: rest.slice(plain.length) };
  // `<label> (<canonical>): `: the name ends at the first `): `, as a
  // people-registry name with that in it is not one anybody has.
  const open = plain.slice(0, -2) + " (";
  if (!rest.startsWith(open)) return undefined;
  const close = rest.indexOf("): ", open.length);
  if (close <= open.length) return undefined;
  const canonical = rest.slice(open.length, close);
  if (canonical.length > FIELD_LIMIT || /[\n\r]/.test(canonical)) return undefined;
  return { ...(title ? { title } : {}), sender: canonical, text: rest.slice(close + 3) };
}
