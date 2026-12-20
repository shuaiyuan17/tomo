export function isSilentReply(text: string): boolean {
  return /^\s*NO_REPLY\s*$/i.test(text);
}

/**
 * Peel trailing bare-NO_REPLY lines off a response and report whether any
 * were present. Only trailing lines count, so prose that mentions NO_REPLY
 * inline never trips the flag. Delivery paths treat `hadTrailingNoReply` as
 * "suppress the whole response"; the watch TUI shows `visible` so housekeeping
 * narration stays readable locally.
 */
export function stripTrailingNoReply(response: string): { visible: string; hadTrailingNoReply: boolean } {
  const lines = response.split("\n");
  let hadTrailingNoReply = false;

  while (lines.length > 0) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    if (!isSilentReply(lines[lines.length - 1] ?? "")) break;
    lines.pop();
    hadTrailingNoReply = true;
  }

  return {
    visible: hadTrailingNoReply ? lines.join("\n").trim() : response,
    hadTrailingNoReply,
  };
}

/**
 * True iff the text's final non-empty line(s) are bare NO_REPLY: the response
 * is not for the channel and is suppressed whole. False for inline mentions and
 * for an empty or whitespace-only string.
 */
export function endsWithTrailingNoReply(text: string): boolean {
  return stripTrailingNoReply(text).hadTrailingNoReply;
}

export const MEDIA_RE = /\bMEDIA:\s*(?:"([^"\n]+)"|([^\s\n"]+))/gi;
export const STICKER_RE = /\bSTICKER:\s*(?:"([^"\n]+)"|([^\s\n"]+))/gi;

/** Does the text hold a tag that attaches a file or sends a sticker? One with nothing after it counts: words added later would be its value. */
export function hasAttachmentTag(text: string): boolean {
  return /\b(?:MEDIA|STICKER):/i.test(text);
}

/** The same words with no attachment tag left in them ("MEDIA:/a.png" → "MEDIA - /a.png"). Nothing is dropped: "social media: …" is prose. */
export function defuseAttachmentTags(text: string): string {
  return text.replace(/\b(MEDIA|STICKER):[^\S\n]*/gi, "$1 - ");
}

/**
 * Stands in for a removed attachment tag until the text is cleaned up, to tell
 * a line that held nothing but a tag (dropped, or the caption grows a blank
 * line) from one with a tag at the end of a sentence (line kept, tag dropped).
 */
const TAG_PLACEHOLDER = "\u0000";

function dropTagOnlyLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !(line.includes(TAG_PLACEHOLDER) && line.replaceAll(TAG_PLACEHOLDER, "").trim() === ""))
    .join("\n")
    .replaceAll(TAG_PLACEHOLDER, "")
    .trim();
}

export function extractAttachments(text: string): { cleanText: string; mediaPaths: string[]; stickerIds: string[] } {
  const mediaPaths: string[] = [];
  const stickerIds: string[] = [];
  const withoutMedia = text.replace(MEDIA_RE, (_match, quotedPath, unquotedPath) => {
    mediaPaths.push(String(quotedPath ?? unquotedPath).trim());
    return TAG_PLACEHOLDER;
  });
  const withoutStickers = withoutMedia.replace(STICKER_RE, (_match, quotedId, unquotedId) => {
    stickerIds.push(String(quotedId ?? unquotedId).trim());
    return TAG_PLACEHOLDER;
  });
  return { cleanText: dropTagOnlyLines(withoutStickers), mediaPaths, stickerIds };
}

/**
 * The one meaning of a relative attachment path: relative to the workspace
 * (the agent's cwd, so what the model means), never to the daemon's own cwd
 * (launchd starts it in the user's home). An absolute path and one with a
 * leading `~` come back unchanged.
 *
 * The senders anchor a `MEDIA:` path right after extraction, so the string the
 * guards judge is the string a channel opens. Plain concatenation on purpose:
 * `path.join`/`resolve` fold `..` before any symlink is followed, and the
 * guards resolve in kernel order from the spelling they are given.
 */
export function anchorAttachmentPath(p: string, workspaceDir: string): string {
  if (p.startsWith("/") || p.startsWith("~")) return p;
  return `${workspaceDir.replace(/\/+$/, "")}/${p}`;
}
