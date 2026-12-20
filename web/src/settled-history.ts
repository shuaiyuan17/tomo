import { useEffect, useRef, useState } from "react";
import type { HistoryPage } from "../../src/web/protocol.js";
import { stillMotion } from "./chat-glide.js";
import { blockKey, messageKey } from "./inline-tools.js";
import { ENTER_MS } from "./motion.js";

/**
 * How long (ms) a newly read history waits because it records a reply whose
 * last streamed block is still fading in (`cameAt`: when each turn's latest
 * block came, by blockKey). The recorded message is another element: swapped
 * in at once it would cut that fade short, so whether a reply's last words
 * faded in would hang on how quickly the turn was written down.
 */
export function holdFor(shown: HistoryPage, next: HistoryPage, cameAt: ReadonlyMap<string, number>, now: number): number {
  if (shown === next || shown.revision !== next.revision || !cameAt.size) return 0;
  const known = new Set(shown.messages.map((m) => m.id));
  let wait = 0;
  for (let i = next.messages.length - 1; i >= 0 && !known.has(next.messages[i].id); i--) {
    const at = next.messages[i].role === "assistant" ? cameAt.get(messageKey(next.messages[i])) : undefined;
    if (at !== undefined) wait = Math.max(wait, at + ENTER_MS - now);
  }
  return wait;
}

/** The history to show: the one read, but never before the blocks it takes over from have finished coming in. */
export function useSettledHistory(history: HistoryPage, blocks: ReadonlyArray<{ id: string; requestId: string; turnId?: string }>): HistoryPage {
  const shown = useRef(history);
  const came = useRef({ ids: new Set<string>(), at: new Map<string, number>() });
  const [tick, again] = useState(0);
  const wait = shown.current === history || document.hidden || stillMotion() ? 0 : holdFor(shown.current, history, came.current.at, performance.now());
  if (wait <= 0) shown.current = history;
  const held = wait > 0;
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => again((n) => n + 1), Math.ceil(wait));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wait` shrinks with every render: the timer set first is the right one, and sets another if a block came since
  }, [held, history, tick]);
  useEffect(() => {
    const { ids, at } = came.current, now = performance.now();
    for (const block of blocks) if (!ids.has(block.id)) at.set(blockKey(block), now);
    came.current.ids = new Set(blocks.map((block) => block.id));
    if (!blocks.length) at.clear();
  }, [blocks]);
  return shown.current;
}
