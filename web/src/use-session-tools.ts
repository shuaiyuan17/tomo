import { useEffect, useRef, useState } from "react";
import type { SessionTools } from "../../src/web/protocol.js";
import { api, ApiError } from "./api.js";
import { mergeTools, missingPictures, NO_TOOLS, picturesFrom, type ToolsState } from "./inline-tools.js";

/** While a turn runs, read the transcript's new lines this often (tool events also trigger a read). */
export const TOOLS_POLL_MS = 1_500;
/** After a tool event: the SDK may write its line just after the event, so the read waits this long. */
const AFTER_EVENT_MS = 120;

/** Calls whose pictures are kept but whose result was not read yet, at most. */
const MAX_LATE = 100;
/** Pages read, at most, for the pictures asked for at one time. */
const MAX_LATE_PAGES = 5;

/** Subscribes to the event stream's tool events (by session id; `picturesOf`: that call's pictures are kept now); returns the unsubscribe. */
export type ToolEvents = (listener: (sessionId: string, picturesOf?: string) => void) => () => void;

/**
 * The inline tool calls of one conversation: a scan back to `since` whenever
 * the conversation changes or an older message is loaded, then tail reads
 * (`after`) on every tool event and `revision` change, and on a timer while a
 * turn runs. A reset (the transcript was replaced) rescans; so does a tail read
 * with nothing to continue from (the scan failed, or the conversation had no
 * transcript yet, as right after /new). The state changes only when a read
 * finds something new. A later `since` (use-history.ts, `letGo`) reads
 * nothing: every call it needs is here. A result's pictures are kept some time
 * after it is written: told so (or, having maybe missed that, on a reconnect),
 * the hook reads that result once more.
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
  /** The calls whose pictures to ask for (picturesFrom), and what asks for them once a scan is done. */
  const late = useRef(new Set<string>());
  const refreshAfterScan = useRef(false);
  const readSoon = useRef<() => void>(() => {});
  const set = (next: ToolsState) => { ref.current = next; setState(next); };

  useEffect(() => () => { scanning.current?.abort(); scanning.current = null; covered.current = { since: Infinity, rescan: 0 }; late.current.clear(); refreshAfterScan.current = false; }, [sessionId]);
  // Run before starting a scan: only one already in flight can predate this invalidation.
  useEffect(() => {
    if (scanning.current) refreshAfterScan.current = true;
  }, [revision]);

  useEffect(() => {
    if (!sessionId || since === null) return;
    if (scope.current !== sessionId) { scope.current = sessionId; set(NO_TOOLS); }
    if (since >= covered.current.since && rescan === covered.current.rescan) return;
    const before = covered.current.since;
    covered.current = { since, rescan };
    scanning.current?.abort();
    const controller = scanning.current = new AbortController();
    const done = () => {
      if (scanning.current !== controller) return;
      scanning.current = null;
      if (refreshAfterScan.current || (late.current.size && ref.current.transcript)) readSoon.current();
      refreshAfterScan.current = false;
    };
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
    // Only suppress the speculative second scan. A turn, event or reconnect may have created a transcript.
    let initialScan = !!scanning.current && !active;
    const schedule = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => void read(), ms); };
    const newer = (after: number, transcript: string) =>
      api<SessionTools>(`/sessions/${sessionId}/tools?after=${after}&transcript=${encodeURIComponent(transcript)}`, { signal: controller.signal });
    const readLate = async (transcript: string) => {
      if (!late.current.size || controller.signal.aborted || ref.current.transcript !== transcript) return;
      const { from, results } = picturesFrom(ref.current.items, new Set(late.current));
      const last = Math.max(...results.values());
      // A page stops at the server's cap: on from there, as long as it gets further, and never past the last result.
      let at = from;
      for (let pages = 0; at !== undefined && at <= last && pages < MAX_LATE_PAGES; pages++) {
        const page = await newer(at, transcript);
        if (controller.signal.aborted || ref.current.transcript !== transcript) return;
        set(mergeTools(ref.current, page, "newer"));
        if (page.end <= at) break;
        at = page.end;
      }
      // Asked once, found or not: nothing here may keep the page asking.
      for (const id of results.keys()) late.current.delete(id);
    };
    const read = async () => {
      reading = true; again = false;
      const current = ref.current;
      try {
        if (current.transcript && !scanning.current) {
          const page = await newer(current.end, current.transcript);
          if (!controller.signal.aborted && ref.current.transcript === current.transcript) set(mergeTools(ref.current, page, "newer"));
          await readLate(current.transcript);
        } else if (!scanning.current && (!initialScan || current.unreadable || covered.current.since > since)) setRescan((value) => value + 1);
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
    for (const id of missingPictures(ref.current.items, Date.now())) late.current.add(id);
    readSoon.current = () => { initialScan = false; soon(); };
    soon();
    const stop = onToolEvent((id, picturesOf) => {
      if (id !== sessionId) return;
      if (scanning.current) refreshAfterScan.current = true;
      if (picturesOf) { late.current.add(picturesOf); if (late.current.size > MAX_LATE) late.current.delete(late.current.values().next().value!); }
      readSoon.current();
    });
    return () => { controller.abort(); clearTimeout(timer); stop(); readSoon.current = () => {}; };
  }, [sessionId, since, revision, active, onToolEvent]);

  return scope.current === sessionId ? state : NO_TOOLS;
}
