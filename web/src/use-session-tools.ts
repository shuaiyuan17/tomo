import { useEffect, useRef, useState } from "react";
import type { SessionTools } from "../../src/web/protocol.js";
import { api, ApiError } from "./api.js";
import { mergeTools, NO_TOOLS, type ToolsState } from "./inline-tools.js";

/** While a turn runs, read the transcript's new lines this often (tool events also trigger a read). */
export const TOOLS_POLL_MS = 1_500;
/** After a tool event: the SDK may write its line just after the event, so the read waits this long. */
const AFTER_EVENT_MS = 120;

/** Subscribes to the event stream's tool events (by session id); returns the unsubscribe. */
export type ToolEvents = (listener: (sessionId: string) => void) => () => void;

/**
 * The inline tool calls of one conversation: a scan back to `since` whenever
 * the conversation changes or an older message is loaded, then tail reads
 * (`after`) on every tool event and `revision` change, and on a timer while a
 * turn runs. A reset (the transcript was replaced) rescans; so does a tail read
 * with nothing to continue from (the scan failed, or the conversation had no
 * transcript yet, as right after /new). The state changes only when a read
 * finds something new. A later `since` (use-history.ts, `letGo`) reads
 * nothing: a scan has a cap, so it could take away calls already shown.
 */
export function useSessionTools(sessionId: string, since: number | null, revision: number, active: boolean, onToolEvent: ToolEvents): ToolsState {
  const [state, setState] = useState<ToolsState>(NO_TOOLS);
  const ref = useRef(state);
  const scope = useRef("");
  const [rescan, setRescan] = useState(0);
  /** The scan still being read, if any: a rescan would only start it over. */
  const scanning = useRef<AbortController | null>(null);
  /** How far back the last scan read, and the `rescan` it answered. */
  const covered = useRef({ since: Infinity, rescan: 0 });
  const set = (next: ToolsState) => { ref.current = next; setState(next); };

  useEffect(() => () => { scanning.current?.abort(); scanning.current = null; covered.current = { since: Infinity, rescan: 0 }; }, [sessionId]);
  useEffect(() => {
    if (!sessionId || since === null) return;
    if (scope.current !== sessionId) { scope.current = sessionId; set(NO_TOOLS); }
    if (since >= covered.current.since && rescan === covered.current.rescan) return;
    const before = covered.current.since;
    covered.current = { since, rescan };
    scanning.current?.abort();
    const controller = scanning.current = new AbortController();
    const done = () => { if (scanning.current === controller) scanning.current = null; };
    void api<SessionTools>(`/sessions/${sessionId}/tools?from=${Math.max(0, Math.floor(since))}`, { signal: controller.signal })
      .then((page) => { if (!controller.signal.aborted) set(mergeTools(ref.current, page, "full")); }, () => { if (!controller.signal.aborted) covered.current = { since: before, rescan }; })
      .finally(done);
  }, [sessionId, since, rescan]);

  useEffect(() => {
    if (!sessionId || since === null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One read at a time; an event during a read asks for another right after it.
    let reading = false, again = false;
    const schedule = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => void read(), ms); };
    const read = async () => {
      reading = true; again = false;
      const current = ref.current;
      try {
        if (current.transcript && !scanning.current) {
          const page = await api<SessionTools>(`/sessions/${sessionId}/tools?after=${current.end}&transcript=${encodeURIComponent(current.transcript)}`, { signal: controller.signal });
          if (!controller.signal.aborted && ref.current.transcript === current.transcript) set(mergeTools(ref.current, page, "newer"));
        } else if (!scanning.current) setRescan((value) => value + 1);
      } catch (error) {
        if (controller.signal.aborted) return;
        // Keep the active poll timer alive across a reset. A slow rescan
        // must finish before another tail read can use its cursor.
        if (error instanceof ApiError && error.status === 409) setRescan((value) => value + 1);
      } finally { reading = false; }
      if (controller.signal.aborted) return;
      if (again) schedule(AFTER_EVENT_MS);
      else if (active) schedule(TOOLS_POLL_MS);
    };
    const soon = () => { if (reading) again = true; else schedule(AFTER_EVENT_MS); };
    soon();
    const stop = onToolEvent((id) => { if (id === sessionId) soon(); });
    return () => { controller.abort(); clearTimeout(timer); stop(); };
  }, [sessionId, since, revision, active, onToolEvent]);

  return scope.current === sessionId ? state : NO_TOOLS;
}
