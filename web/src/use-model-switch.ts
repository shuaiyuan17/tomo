import { useCallback, useState } from "react";
import type { WebModelChangeResult, WebModelView } from "../../src/web/protocol.js";
import { ApiError, mutate, type WebBootstrap } from "./api.js";
import { modelErrorRefreshes, type ModelTarget } from "./model-picker.js";

/** Save a model choice for the conversation `view` shows. `error`: the refusal code (worded at render); null: none. */
export function useModelSwitch(view: WebModelView | undefined, bootstrap: WebBootstrap | undefined, refresh: () => Promise<WebBootstrap>, refetch: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (target: ModelTarget): Promise<WebModelChangeResult | undefined> => {
    if (!view || !bootstrap || busy) return undefined;
    setBusy(true); setError(null);
    try {
      const value = await mutate<WebModelChangeResult>("/models", "POST",
        { sessionId: view.sessionId, model: target.follow ? null : target.id, from: view.model.id, confirm: true }, bootstrap, refresh);
      refetch();
      return value;
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "unavailable";
      setError(code);
      if (modelErrorRefreshes(code)) refetch();
      return undefined;
    } finally { setBusy(false); }
  };
  const clearError = useCallback(() => { setError(null); }, []);
  return { save, busy, error, clearError };
}
