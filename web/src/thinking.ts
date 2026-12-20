/** With `showThinking`, a thinking block arrives as reply text starting with THINKING_MARKER (src/agent/block-render.ts; a test keeps the two equal). */
export const THINKING_MARKER = "💭 ";

export interface ReplySegment { kind: "thinking" | "reply"; text: string }

/**
 * - `block`: a live block, thinking exactly when it starts with the marker.
 * - `joined`: a recorded turn, whose blocks were trimmed and joined by one "\n" (renderResponseBlocks), so
 *   a thinking block's end is not recorded. It ends at the first single line break between two non-blank
 *   lines; one with its own single break ends early and the rest shows as reply (the safe direction).
 */
export function splitThinking(body: string, mode: "block" | "joined"): ReplySegment[] {
  if (!body.includes(THINKING_MARKER)) return [{ kind: "reply", text: body }];
  if (mode === "block") {
    if (!body.startsWith(THINKING_MARKER)) return [{ kind: "reply", text: body }];
    const text = body.slice(THINKING_MARKER.length).trim();
    return text ? [{ kind: "thinking", text }] : [];
  }
  const lines = body.split("\n");
  const segments: ReplySegment[] = [];
  const push = (kind: ReplySegment["kind"], text: string) => {
    if (!text.trim()) return;
    const last = segments.at(-1);
    if (last && last.kind === kind && kind === "reply") last.text += `\n${text}`;
    else segments.push({ kind, text: kind === "thinking" ? text.trim() : text });
  };
  let reply: string[] = [];
  let i = 0;
  let line: string | undefined;
  while ((line = lines[i++]) !== undefined) {
    if (!line.startsWith(THINKING_MARKER)) { reply.push(line); continue; }
    if (reply.length) { push("reply", reply.join("\n")); reply = []; }
    const thought = [line.slice(THINKING_MARKER.length)];
    while (i < lines.length && !lines[i]?.trim()) {
      // A blank-line break: the next paragraph is still this block's, unless it opens another thinking block.
      let next = i;
      while (next < lines.length && !lines[next]?.trim()) next++;
      const opener = lines[next];
      if (opener === undefined || opener.startsWith(THINKING_MARKER)) break;
      thought.push(...lines.slice(i, next + 1));
      i = next + 1;
    }
    push("thinking", thought.join("\n"));
  }
  if (reply.length) push("reply", reply.join("\n"));
  return segments;
}
