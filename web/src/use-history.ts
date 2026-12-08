import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import type { HistoryMessage, HistoryPage } from "../../src/web/protocol.js";

export type HistoryStatus = "loading" | "loading-older" | "ready" | "error";
const EMPTY: HistoryPage = { messages: [], nextCursor: null };

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  return !!a && !!b && a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Every field of a message but `toolsUsed` (a list). A record, so a field added to the protocol does not compile until it is compared here. */
const SCALARS = Object.keys({ id: 0, role: 0, content: 0, timestamp: 0, channel: 0, requestId: 0, turnId: 0, mediaRef: 0, senderName: 0, seq: 0,
  sdkMessageUuid: 0, toolCallCount: 0 } satisfies Record<Exclude<keyof HistoryMessage, "toolsUsed">, 0>) as Exclude<keyof HistoryMessage, "toolsUsed">[];

/** Field-level equality for HistoryMessage (avoids per-message JSON.stringify on every history poll). */
function sameMessage(a: HistoryMessage, b: HistoryMessage): boolean {
  return SCALARS.every((key) => a[key] === b[key]) && sameStringList(a.toolsUsed, b.toolsUsed);
}

/** The earlier copy of a message when nothing in it changed, so rows that read it can skip re-rendering. */
function keep(old: HistoryMessage | undefined, next: HistoryMessage): HistoryMessage {
  return old && sameMessage(old, next) ? old : next;
}

/**
 * The latest page, read again (after a turn, an invalidation, a reconnect),
 * merged into what is loaded. A rewritten history (new revision) replaces it,
 * and so does a latest page that shares no message with it: what lies between
 * the two was never read, so the page starts afresh with its own cursor rather
 * than leaving a gap no cursor leads back to. Messages that did not change
 * keep their identity, and a read that changed nothing returns `old` itself.
 */
export function mergeLatest(old: HistoryPage, page: HistoryPage): HistoryPage {
  if (old.revision !== page.revision) return page;
  const known = new Map(old.messages.map((m) => [m.id, m]));
  if (page.nextCursor !== null && old.messages.length > 0 && !page.messages.some((m) => known.has(m.id))) return page;
  const fresh = page.messages.map((m) => keep(known.get(m.id), m));
  const ids = new Set(fresh.map((m) => m.id));
  const messages = [...old.messages.filter((m) => !ids.has(m.id)), ...fresh];
  // The merged list starts where the loaded one did, unless the page reaches
  // further back: the cursor belongs to whichever holds its first message.
  const nextCursor = old.messages.length === 0 || ids.has(old.messages[0].id) ? page.nextCursor : old.nextCursor;
  const same = nextCursor === old.nextCursor && messages.length === old.messages.length && messages.every((m, i) => m === old.messages[i]);
  return same ? old : { revision: page.revision, messages, nextCursor };
}

/**
 * An older page ("Load earlier messages", read from `cursor`), put in front of
 * what is loaded. A page that comes back after the loaded history moved on (a
 * new revision, or a reconnect that replaced it and its cursor) belongs to a
 * history no longer shown: it is dropped, and `old` returned as it is.
 */
export function mergeOlder(old: HistoryPage, page: HistoryPage, cursor: string): HistoryPage {
  if (old.nextCursor !== cursor || old.revision !== page.revision) return old;
  const known = new Set(old.messages.map((m) => m.id));
  return { revision: page.revision, messages: [...page.messages.filter((m) => !known.has(m.id)), ...old.messages], nextCursor: page.nextCursor };
}

/**
 * One conversation's recorded history: its latest page, read again whenever
 * `revision` (the event stream's invalidations) changes or `reload` is called,
 * and older pages on demand. Switching conversations starts afresh.
 */
export function useHistory(sessionId: string, revision: number) {
  // One state, so a response decides against what is loaded at the moment it
  // is applied (an updater), never against a render that may lag behind it.
  // `restarts` counts the times an updater dropped everything to start again
  // from the latest page; the read below follows it.
  const [{ history, status, restarts }, setState] = useState<{ history: HistoryPage; status: HistoryStatus; restarts: number }>(
    { history: EMPTY, status: "loading", restarts: 0 });
  const [reloads, setReloads] = useState(0);
  const loaded = useRef("");
  // The older-page request in flight: its number (a later one supersedes it) and the cursor it reads from.
  const olderRequest = useRef<{ id: number; cursor: string | null }>({ id: 0, cursor: null });
  const reload = useCallback(() => setReloads((value) => value + 1), []);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    if (loaded.current !== sessionId) {
      loaded.current = sessionId;
      setState((old) => ({ ...old, history: EMPTY, status: "loading" }));
    }
    void api<HistoryPage>(`/sessions/${sessionId}/messages`, { signal: controller.signal }).then((page) => {
      if (controller.signal.aborted) return;
      setState((old) => {
        const next = mergeLatest(old.history, page);
        // An older page still on its way for what is shown keeps "Load
        // earlier" disabled until it settles; one for a history this page
        // replaced no longer matters.
        const pending = old.status === "loading-older" && olderRequest.current.cursor !== null && olderRequest.current.cursor === next.nextCursor;
        return { ...old, history: next, status: pending ? "loading-older" : "ready" };
      });
    }).catch(() => { if (!controller.signal.aborted) setState((old) => ({ ...old, status: "error" })); });
    return () => controller.abort();
  }, [sessionId, revision, reloads, restarts]);

  const loadOlder = async () => {
    const cursor = history.nextCursor;
    if (!cursor || status === "loading-older") return;
    const target = sessionId;
    const id = olderRequest.current.id + 1;
    olderRequest.current = { id, cursor };
    setState((old) => ({ ...old, status: "loading-older" }));
    const current = () => {
      if (loaded.current !== target || olderRequest.current.id !== id) return false;
      olderRequest.current = { id, cursor: null };
      return true;
    };
    try {
      const page = await api<HistoryPage>(`/sessions/${target}/messages?cursor=${encodeURIComponent(cursor)}`);
      if (!current()) return;
      // A failed read of the latest page meanwhile stays on screen (its retry is what clears it).
      setState((old) => ({ ...old, history: mergeOlder(old.history, page, cursor), status: old.status === "error" ? "error" : "ready" }));
    } catch (error) {
      if (!current()) return;
      const rotated = error instanceof ApiError && error.status === 409 && error.code === "history_changed";
      setState((old) =>
        // About a history no longer shown (a new revision or a reconnect
        // replaced it meanwhile): what is shown stays.
        old.history.nextCursor !== cursor ? { ...old, status: old.status === "error" ? "error" : "ready" }
        // The transcript rotated under the cursor: start again from the latest page.
        : rotated ? { history: EMPTY, status: "loading", restarts: old.restarts + 1 }
        : { ...old, status: "error" });
    }
  };

  return { history, status, reload, loadOlder };
}
