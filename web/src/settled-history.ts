import { useEffect, useRef, useState } from "react";
import type { HistoryPage } from "../../src/web/protocol.js";
import { blockKey, messageKey } from "./inline-tools.js";
import { ENTER_MS, reducedMotion } from "./motion.js";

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
  for (const message of [...next.messages].reverse()) {
    if (known.has(message.id)) break;
    const at = message.role === "assistant" ? cameAt.get(messageKey(message)) : undefined;
    if (at !== undefined) wait = Math.max(wait, at + ENTER_MS - now);
  }
  return wait;
}

/**
 * The history to show: the one read, but never before the blocks it takes over from have finished coming in.
 * A read with a new `caughtUp` (`useHistory`) is shown at once: what it brings is there at first sight, with no
 * entrance, and held back it would come in after entrances start again.
 */
export function useSettledHistory(history: HistoryPage, blocks: ReadonlyArray<{ id: string; requestId: string; turnId?: string }>, caughtUp = 0): HistoryPage {
  const shown = useRef({ history, caughtUp });
  const came = useRef({ ids: new Set<string>(), at: new Map<string, number>() });
  const [tick, again] = useState(0);
  const wait = shown.current.history === history || shown.current.caughtUp !== caughtUp || document.hidden || reducedMotion() ? 0
    : holdFor(shown.current.history, history, came.current.at, performance.now());
  if (wait <= 0) shown.current = { history, caughtUp };
  const held = wait > 0;
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => again((n) => n + 1), Math.ceil(wait));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wait` shrinks with every render: the timer set first is the right one, and sets another if a block came since
  }, [held, history, tick]);
  useEffect(() => {
    const { ids, at } = came.current, now = performance.now();
    const keys = blocks.filter((block) => !ids.has(block.id)).map(blockKey);
    for (const key of keys) at.set(key, now);
    came.current.ids = new Set(blocks.map((block) => block.id));
    if (!blocks.length) at.clear();
    // A block's fade starts with the frame that first paints it, which a long task can hold back. Not cancelled
    // when the blocks change before it: it only writes into this ref.
    if (keys.length) requestAnimationFrame(() => { const painted = performance.now(); for (const key of keys) if (at.get(key) === now) at.set(key, painted); });
  }, [blocks]);
  return shown.current.history;
}
