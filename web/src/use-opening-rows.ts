import { useEffect, useState } from "react";
import type { ChatRow } from "./chat-rows.js";

const BATCH = 30;

/** Only defer mounting. Quotes, reactions, entrance tracking and tool placement need the whole page. */
export function useOpeningRows(scope: string, ready: boolean, rows: readonly ChatRow[], reveal: boolean) {
  const [opening, setOpening] = useState<{ scope: string; first?: string; skip: number }>();
  const initial = ready && opening?.scope !== scope;
  const first = rows[0]?.id;
  const skip = initial ? Math.max(0, rows.length - BATCH)
    : opening?.scope === scope && opening.first === first && !reveal ? Math.min(opening.skip, Math.max(0, rows.length - BATCH)) : 0;
  if (initial || (opening?.scope === scope && opening.skip !== skip)) setOpening({ scope, first, skip });

  useEffect(() => {
    if (!skip) return;
    const next = () => setOpening((old) => old?.scope === scope ? { ...old, skip: Math.max(0, old.skip - BATCH) } : old);
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(next, { timeout: 150 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(next, 32);
    return () => clearTimeout(timer);
  }, [scope, skip]);
  return skip;
}
