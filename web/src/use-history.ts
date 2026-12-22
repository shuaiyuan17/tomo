import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import type { HistoryMessage, HistoryPage } from "../../src/web/protocol.js";

export type HistoryStatus = "loading" | "loading-older" | "ready" | "error";
const EMPTY: HistoryPage = { messages: [], nextCursor: null };

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  return !!a && !!b && a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Every field of a message but `toolsUsed` (a list), `group` and `pictureSizes` (objects). A record, so a field added to the protocol does not compile until it is compared here. */
const SCALARS = Object.keys({ id: 0, role: 0, content: 0, timestamp: 0, channel: 0, requestId: 0, turnId: 0, mediaRef: 0, senderName: 0, seq: 0,
  sdkMessageUuid: 0, toolCallCount: 0 } satisfies Record<Exclude<keyof HistoryMessage, "toolsUsed" | "group" | "pictureSizes">, 0>) as Exclude<keyof HistoryMessage, "toolsUsed" | "group" | "pictureSizes">[];

function sameGroup(a?: HistoryMessage["group"], b?: HistoryMessage["group"]): boolean {
  if (a === b) return true;
  return !!a && !!b && a.title === b.title && a.sender === b.sender && a.owner === b.owner && a.text === b.text;
}

/** By which are known: a picture's size never changes. */
function sameSizes(a?: HistoryMessage["pictureSizes"], b?: HistoryMessage["pictureSizes"]): boolean {
  return a === b || sameStringList(Object.keys(a ?? {}), Object.keys(b ?? {}));
}

/** Avoids per-message JSON.stringify on every history poll. */
function sameMessage(a: HistoryMessage, b: HistoryMessage): boolean {
  return SCALARS.every((key) => a[key] === b[key]) && sameStringList(a.toolsUsed, b.toolsUsed) && sameGroup(a.group, b.group) && sameSizes(a.pictureSizes, b.pictureSizes);
}

/** So rows that read an unchanged message skip re-rendering. */
function keep(old: HistoryMessage | undefined, next: HistoryMessage): HistoryMessage {
  return old && sameMessage(old, next) ? old : next;
}

/**
 * A new revision, or a latest page sharing no message with what is loaded, replaces it (else there would
 * be a gap no cursor leads back to). Unchanged messages keep their identity; a no-op read returns `old`.
 */
export function mergeLatest(old: HistoryPage, page: HistoryPage): HistoryPage {
  if (old.revision !== page.revision) return page;
  const known = new Map(old.messages.map((m) => [m.id, m]));
  if (page.nextCursor !== null && old.messages.length > 0 && !page.messages.some((m) => known.has(m.id))) return page;
  const fresh = page.messages.map((m) => keep(known.get(m.id), m));
  const ids = new Set(fresh.map((m) => m.id));
  const messages = [...old.messages.filter((m) => !ids.has(m.id)), ...fresh];
  // The cursor belongs to whichever holds the first message.
  const [first] = old.messages;
  const nextCursor = !first || ids.has(first.id) ? page.nextCursor : old.nextCursor;
  const same = nextCursor === old.nextCursor && messages.length === old.messages.length && messages.every((m, i) => m === old.messages[i]);
  return same ? old : { revision: page.revision, messages, nextCursor };
}

/** A page arriving after the loaded history moved on (new revision, reconnect) is dropped. */
export function mergeOlder(old: HistoryPage, page: HistoryPage, cursor: string): HistoryPage {
  if (old.nextCursor !== cursor || old.revision !== page.revision) return old;
  const known = new Set(old.messages.map((m) => m.id));
  return { revision: page.revision, messages: [...page.messages.filter((m) => !known.has(m.id)), ...old.messages], nextCursor: page.nextCursor };
}

/** Re-reads the latest page whenever `revision` changes or `reload` is called. */
export function useHistory(sessionId: string, revision: number) {
  // One state, so a response is judged in an updater against what is loaded then, not a lagging render.
  // `restarts`: an updater dropped everything to start again from the latest page.
  const [state, setState] = useState<{ sessionId: string; history: HistoryPage; status: HistoryStatus; restarts: number }>(
    { sessionId, history: EMPTY, status: "loading", restarts: 0 });
  // Reset before the children render; a later visit to the same session is a new generation too.
  const { history, status, restarts } = state;
  if (state.sessionId !== sessionId) setState({ sessionId, history: EMPTY, status: "loading", restarts: restarts + 1 });
  const [reloads, setReloads] = useState(0);
  const olderRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { olderRequest.current?.abort(); }, [sessionId, restarts]);
  const reload = useCallback(() => setReloads((value) => value + 1), []);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void api<HistoryPage>(`/sessions/${sessionId}/messages`, { signal: controller.signal }).then((page) => {
      if (controller.signal.aborted) return;
      setState((old) => {
        if (old.restarts !== restarts) return old;
        const next = mergeLatest(old.history, page);
        // An older page still on its way for what is shown keeps "Load
        // earlier" disabled until it settles; one for a history this page
        // replaced no longer matters.
        const pending = old.status === "loading-older" && old.history.nextCursor === next.nextCursor;
        const status = pending ? "loading-older" : "ready";
        return old.history === next && old.status === status ? old : { ...old, history: next, status };
      });
    }).catch(() => { if (!controller.signal.aborted) setState((old) => old.restarts === restarts ? { ...old, status: "error" } : old); });
    return () => controller.abort();
  }, [sessionId, revision, reloads, restarts]);

  const cursor = history.nextCursor;
  const loadOlder = useCallback(async () => {
    if (!cursor || status === "loading-older") return;
    olderRequest.current?.abort();
    const controller = olderRequest.current = new AbortController();
    setState((old) => ({ ...old, status: "loading-older" }));
    try {
      const page = await api<HistoryPage>(`/sessions/${sessionId}/messages?cursor=${encodeURIComponent(cursor)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      // A failed read of the latest page meanwhile stays on screen (its retry is what clears it).
      setState((old) => old.restarts !== restarts || old.history.nextCursor !== cursor ? old : {
        ...old, history: mergeOlder(old.history, page, cursor), status: old.status === "error" ? "error" : "ready",
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const rotated = error instanceof ApiError && error.status === 409 && error.code === "history_changed";
      setState((old) => old.restarts !== restarts || old.history.nextCursor !== cursor ? old
        : rotated ? { sessionId, history: EMPTY, status: "loading", restarts: old.restarts + 1 }
        : { ...old, status: "error" });
    }
  }, [cursor, status, sessionId, restarts]);

  return useMemo(() => ({ history, status, reload, loadOlder }), [history, status, reload, loadOlder]);
}
