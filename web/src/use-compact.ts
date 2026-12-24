import { useEffect, useRef, useState } from "react";
import { ApiError, requestCompact, type WebBootstrap } from "./api.js";
import { COMPACT_DONE_MS, COMPACT_NOTICE_MS, compactButton, compactError, type CompactButton } from "./compact.js";
import type { WebCompactState } from "../../src/web/protocol.js";

/** The latest state of a request the owner's conversation showed, and since when (local clock). Outside the component: it is mounted anew for each conversation. */
let shown: { key: string; at: number } | undefined;
function shownSince(key: string): number {
  if (shown?.key !== key) shown = { key, at: Date.now() };
  return shown.at;
}

/**
 * Asks Tomo to compact the owner's session (Tomo runs the lcm compact skill
 * itself). Refused while tasks run, by the server too. `notice`: what came of
 * the last request, for the few seconds it is news.
 */
export function useCompact({ bootstrap, refresh, ownerSession, running, request }:
  { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>; ownerSession: boolean; running: number; request?: WebCompactState }): { button: CompactButton; notice?: string; ask: () => Promise<void> } {
  /** The refusal code (worded at render); null: none. */
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // In another conversation nothing is shown, so nothing counts as seen: what comes meanwhile is news on the way back.
  const seenAt = ownerSession && request ? shownSince(`${request.requestId}:${request.state}`) : 0;
  const errorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(errorTimer.current), []);
  useEffect(() => { setNow(Date.now()); }, [request?.requestId, request?.state]);
  const button = compactButton({ ownerSession, running, request, seenAt, now });
  // Only schedule a one-shot wake-up while a timed state ("done" or a refusal/failure notice) is active. From the
  // request, not the button: running tasks hide a notice (the button is "busy"), and its time must pass meanwhile.
  const holds = request?.state === "done" ? COMPACT_DONE_MS : request && request.state !== "accepted" ? COMPACT_NOTICE_MS : 0;
  const expiresIn = now - seenAt < holds ? holds - (now - seenAt) : null;
  useEffect(() => {
    if (expiresIn === null) return;
    const t = setTimeout(() => setNow(Date.now()), expiresIn + 20);
    return () => clearTimeout(t);
  }, [expiresIn, seenAt]);
  const ask = async () => {
    if (!bootstrap || button.state === "hidden" || button.state === "busy" || button.state === "requested") return;
    setError(null);
    try { await requestCompact(bootstrap, refresh); }
    catch (err) {
      setError(err instanceof ApiError ? err.code : "");
      clearTimeout(errorTimer.current);
      errorTimer.current = setTimeout(() => setError(null), COMPACT_NOTICE_MS);
    }
  };
  const notice = button.state === "hidden" ? undefined : error !== null ? compactError(error)
    : button.state === "done" ? button.label : button.state === "ready" ? button.note : undefined;
  return { button, notice, ask };
}
