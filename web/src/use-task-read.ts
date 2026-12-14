import { useEffect, useRef } from "react";

/**
 * Task events can arrive faster than one round trip. Let a read finish and
 * merge all requests during it into one follow-up. A new task or connection
 * cancels instead: the old result no longer belongs to this view.
 *
 * `read` is stable within a resource (useCallback, keyed by task id). It
 * checks signal.aborted before publishing and returns an optional poll delay.
 */
export function useTaskRead(generation: number, revision: number, read: (signal: AbortSignal) => Promise<number | undefined>) {
  const trigger = useRef<() => void>(() => {});
  useEffect(() => {
    let current: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let again = false;
    let stopped = false;
    const run = async () => {
      if (stopped || !generation) return;
      if (current) { again = true; return; }
      clearTimeout(timer);
      const request = current = new AbortController();
      // Losing an event to a hung fetch would stall updates indefinitely.
      deadline = setTimeout(() => request.abort(), 15_000);
      const delay = await read(request.signal);
      clearTimeout(deadline);
      current = undefined;
      if (stopped) return;
      if (again) { again = false; void run(); }
      else if (request.signal.aborted || delay !== undefined) timer = setTimeout(() => void run(), delay ?? 5_000);
    };
    trigger.current = () => { void run(); };
    return () => { stopped = true; current?.abort(); clearTimeout(timer); clearTimeout(deadline); };
  }, [generation, read]);
  useEffect(() => { trigger.current(); }, [generation, read, revision]);
}
