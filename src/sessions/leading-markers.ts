import { REDACTED_OPENS } from "../credentials/redactor.js";

/**
 * The markers the server puts ahead of what a person wrote in their message:
 * what it replies to, the Shelf file or todo it asks about, what it carries.
 * Each opens with one of OPENS, which its writer takes from here, and ends at
 * the first "]": every writer keeps brackets out of what it puts inside
 * (channels/text-utils.ts neutralizeMarkerDelimiters, or a name already
 * sanitised). So where the person's own words start can be read back, and no
 * text quoted in a marker passes for them. Only the credential broker writes
 * into a marker afterwards: the "]" of a value it took out is not the end.
 */
export const OPENS = {
  reply: "[replying to",
  reaction: "[reacting to",
  tapback: "[tapback:",
  shelf: "[Asking about a Shelf file",
  todo: "[Asking about a todo",
  satellite: "[via satellite",
  sent: "[Sent ",
  earlierAttachments: "[Attachments from an earlier message",
  toTask: "[The owner sent this to sub-session",
  voice: "[Voice message, transcribed on-device",
} as const;
type LeadingMarkerKind = keyof typeof OPENS;

const KINDS = Object.entries(OPENS) as Array<[LeadingMarkerKind, string]>;
const skipSpace = (text: string, at: number): number => at + /^\s*/.exec(text.slice(at))![0].length;

interface LeadingMarker { kind: LeadingMarkerKind; start: number; /** Past its "]"; the whole text's length when it never closes. */ end: number }

/** Past the "]" that closes the marker at `start`; the text's length when none does. */
function endOf(text: string, start: number): number {
  let open = 1;
  let at = start;
  while (open > 0) {
    const close = text.indexOf("]", at);
    if (close < 0) return text.length;
    const taken = text.slice(at, close).indexOf(REDACTED_OPENS);
    open += taken < 0 ? -1 : 1;
    at = taken < 0 ? close + 1 : at + taken + REDACTED_OPENS.length;
  }
  return at;
}

/** The markers `text` opens with, in order, and where what follows them starts. */
function leadingMarkers(text: string): { markers: LeadingMarker[]; rest: number } {
  const markers: LeadingMarker[] = [];
  let rest = skipSpace(text, 0);
  for (;;) {
    const kind = KINDS.find(([, opening]) => text.startsWith(opening, rest))?.[0];
    if (!kind) return { markers, rest };
    const end = endOf(text, rest);
    markers.push({ kind, start: rest, end });
    rest = skipSpace(text, end);
  }
}

/** What the person did themselves in a marker: the words they spoke, or the reaction they chose. */
function ownIn(marker: string, kind: LeadingMarkerKind): string {
  if (kind === "tapback") return marker.endsWith("]") ? marker : "";
  return (kind === "voice" && /: "(.*)"\]$/s.exec(marker)?.[1]) || "";
}

/**
 * A recorded message without what the server put ahead of it: what they typed
 * or spoke, or the reaction they chose. Empty when they wrote nothing, and
 * when a marker does not read as one of ours (one that never closes takes
 * all that follows with it): words that may be someone
 * else's are never taken for theirs. `onlyOurs`: the channel lets no typed
 * text open with "[" (web-message.ts neutralizeMarker), so one that is not in
 * OPENS is a marker this build does not know, unless it is a value the
 * credential broker took out of what they typed.
 */
export function ownWords(content: string, onlyOurs: boolean): string {
  const { markers, rest } = leadingMarkers(content);
  if (onlyOurs && content[rest] === "[" && !content.startsWith(REDACTED_OPENS, rest)) return "";
  if (markers.length === 0) return content;
  return [...markers.map(({ kind, start, end }) => ownIn(content.slice(start, end), kind)), content.slice(rest)].filter(Boolean).join(" ");
}

const QUOTED: Partial<Record<LeadingMarkerKind, string>> = {
  reply: "quoted from the message they replied to",
  reaction: "quoted from the message they reacted to",
  shelf: "from the Shelf file they asked about, the file's own text and not their words",
  todo: "from the todo they asked about",
};

/** For a message shown from `start` on: whose text that is when it starts inside a marker that quotes some, so a cut does not pass it off as the sender's. */
export function cutInsideQuote(content: string, start: number): string {
  const inside = leadingMarkers(content).markers.find((marker) => marker.start < start && start < marker.end);
  const whose = inside && QUOTED[inside.kind];
  return whose ? `(${whose}, up to the "]" that closes the quote) ` : "";
}
