import { useEffect, useRef, useSyncExternalStore } from "react";
import { api, ApiError, readBootstrap, stream, type WebBootstrap } from "./api.js";
import type { WebCompactState, WebCredentialRequest, WebEvent, WebPermissionRequest, WebRateLimit, WebReaction, WebRequest, WebSnapshot, WebTask } from "../../src/web/protocol.js";
import { replaceSessionTasks } from "./tasks.js";
import { trimRequests } from "./pending.js";
import { isTransient, TYPING_ACTIVITY, type TurnStatus } from "./composer-status.js";
import { onResume } from "./resume.js";
import { localizeHomeStatus, newerStatus, type LocalHomeStatus } from "./home/caption.js";

/** Hidden at least this long, the page reconnects its event stream when it shows again. */
export const RESUME_RECONNECT_MS = 5_000;

/** Tomo's home as the event stream reports it: the latest status, a counter to re-read /home on, and the latest request to look. */
export interface HomeEvents { status?: LocalHomeStatus; revision: number; look?: { requestId: string; seq: number } }

export type WebConnection = "connecting" | "live" | "reconnecting" | "locked";

export interface WebState {
  bootstrap?: WebBootstrap;
  connection: WebConnection;
  blocks: WebSnapshot["blocks"];
  requests: WebRequest[];
  /** Tomo's reactions on the owner's web messages, by request id. */
  reactions: Record<string, WebReaction>;
  activity: Record<string, string>;
  tasks: WebTask[];
  compact?: WebCompactState;
  /** The open credential request (the password card); null: none. Never a value. */
  credentialRequest: WebCredentialRequest | null;
  /** Every group's open permission request (one card each); empty: none. */
  permissionRequests: WebPermissionRequest[];
  /** What the SDK last reported about each conversation's turn (retry, tool progress, refusal, error, stopped). */
  turns: Record<string, TurnStatus>;
  /** The subscription's live rate-limit state, on the local clock. */
  rateLimit?: WebRateLimit;
  /** The SDK's predicted next message per conversation. */
  suggestions: Record<string, string>;
  revision: number;
  /** Catalog revisions are global; history and inline tools only follow their own conversation. */
  historyRevision: number;
  historyRevisions: ReadonlyMap<string, number>;
  /** A new authoritative snapshot supersedes in-flight task reads, unlike an ordinary task event. */
  taskGeneration: number;
  /** Bumped whenever the daemon reports a cron run; Study / Scheduled re-read /cron. */
  cronRevision: number;
  /** Bumped whenever the daemon reports a sub-session change (and on every (re)connect); the rail re-reads /subsessions. */
  subsessionRevision: number;
  home: HomeEvents;
}

export interface WebStore {
  getState(): WebState;
  subscribe(listener: () => void): () => void;
  /**
   * Tool events, per session. They only make the chat re-read its inline tool
   * calls, so they go to listeners, not state: a turn's burst of them does not
   * re-render the whole page.
   */
  onToolEvent(listener: (sessionId: string) => void): () => void;
  /** Drops live blocks the canonical history now records. A block belongs to
   *  the turn that wrote it (`turnId`), which differs from its request when the
   *  request joined a running turn. */
  discardRecordedBlocks(recordedIds: Set<string>): void;
  refreshBootstrap(): Promise<WebBootstrap>;
  /** The POST answer for a message this tab sent: its bubble shows at once,
   *  before the request event or the transcript catches up (#381). */
  acceptRequest(request: WebRequest): void;
  /** The daemon's answer to a mutation of an existing request (dismiss): it replaces the local copy. */
  applyRequest(request: WebRequest): void;
}

function initialState(): WebState {
  return {
    bootstrap: undefined,
    connection: "connecting",
    blocks: [],
    requests: [],
    reactions: {},
    activity: {},
    tasks: [],
    compact: undefined,
    credentialRequest: null,
    permissionRequests: [],
    turns: {},
    rateLimit: undefined,
    suggestions: {},
    revision: 0,
    historyRevision: 0,
    historyRevisions: new Map(),
    taskGeneration: 0,
    cronRevision: 0,
    subsessionRevision: 0,
    home: { revision: 0 },
  };
}

export function conversationRevision(state: WebState, sessionId: string): number {
  return state.historyRevisions.get(sessionId) ?? state.historyRevision;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function createWebStore(): WebStore & {
  setState: (updater: (old: WebState) => WebState) => void;
  emitToolEvent: (sessionId: string) => void;
} {
  let state = initialState();
  const listeners = new Set<() => void>();
  const toolListeners = new Set<(sessionId: string) => void>();

  const setState = (updater: (old: WebState) => WebState) => {
    const next = updater(state);
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onToolEvent: (listener) => {
      toolListeners.add(listener);
      return () => { toolListeners.delete(listener); };
    },
    emitToolEvent: (sessionId) => {
      for (const listener of toolListeners) listener(sessionId);
    },
    setState,
    refreshBootstrap: async () => {
      try {
        const value = await readBootstrap();
        setState((old) => ({ ...old, bootstrap: value }));
        return value;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) setState((old) => old.connection === "locked" ? old : { ...old, connection: "locked" });
        throw error;
      }
    },
    discardRecordedBlocks: (recordedIds) => {
      setState((old) => old.blocks.some((block) => recordedIds.has(block.turnId ?? block.requestId))
        ? { ...old, blocks: old.blocks.filter((block) => !recordedIds.has(block.turnId ?? block.requestId)) } : old);
    },
    acceptRequest: (request) => {
      setState((old) => {
        const known = old.requests.find((r) => r.requestId === request.requestId);
        return { ...old, requests: trimRequests([...old.requests.filter((r) => r.requestId !== request.requestId), { ...request, ...known, text: known ? known.text : request.text }]) };
      });
    },
    applyRequest: (request) => {
      setState((old) => ({ ...old, requests: trimRequests([...old.requests.filter((r) => r.requestId !== request.requestId), request]) }));
    },
  };
}

/**
 * Subscribe to a fine-grained slice of the WebStore so volatile SSE events
 * (streaming blocks, tool progress, home-status, rate limits, task counters)
 * only re-render the components that read them.
 */
export function useWebSelector<T>(store: WebStore, selector: (state: WebState) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

/**
 * Opens and maintains the daemon event stream in an external store, returning
 * a stable `WebStore` handle whose identity never changes across SSE updates.
 */
export function useWebStore(): WebStore {
  const storeRef = useRef<ReturnType<typeof createWebStore> | null>(null);
  if (!storeRef.current) storeRef.current = createWebStore();
  const store = storeRef.current;

  useEffect(() => {
    const controller = new AbortController();
    let cursor = "";
    let epoch = "";
    let invalidation: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const { setState, emitToolEvent } = store;

    let allSessions = false;
    const dirty = new Set<string>();
    let catalogRead = 0;
    const refresh = (sessionId?: string) => {
      if (sessionId) dirty.add(sessionId); else allSessions = true;
      clearTimeout(invalidation);
      invalidation = setTimeout(() => {
        setState((old) => {
          const revision = old.revision + 1;
          if (allSessions) return { ...old, revision, historyRevision: revision, historyRevisions: new Map() };
          const historyRevisions = new Map(old.historyRevisions);
          for (const id of dirty) historyRevisions.set(id, revision);
          return { ...old, revision, historyRevisions };
        });
        allSessions = false;
        dirty.clear();
        const read = ++catalogRead;
        void api<Pick<WebBootstrap, "sessions" | "ownerId" | "setupRequired">>("/sessions", { signal: controller.signal })
          .then((catalog) => setState((old) => read === catalogRead && old.bootstrap ? { ...old, bootstrap: { ...old.bootstrap, ...catalog } } : old)).catch(() => {});
      }, 100);
    };

    // Selecting the first bootstrap's session starts history. Don't abort it
    // with a synthetic revision when the stream confirms the same cursor.
    const snapshot = (value: WebSnapshot, mode: "first" | "same" | "refresh") => {
      const bump = mode === "same" ? 0 : 1;
      // Atomic update: one notification for the whole snapshot instead of a dozen renders.
      setState((old) => ({
        ...old,
        blocks: value.blocks,
        requests: value.requests,
        reactions: value.reactions ?? {},
        activity: {},
        tasks: value.tasks ?? [],
        compact: value.compact,
        credentialRequest: value.credentialRequest ?? null,
        permissionRequests: value.permissionRequests ?? [],
        // Turn statuses are of the moment: a (re)connect starts without them.
        turns: {},
        suggestions: value.suggestions ?? {},
        rateLimit: value.rateLimit,
        connection: "live",
        // A (re)connect may have missed cron, subsession, or home events while the stream was down.
        cronRevision: old.cronRevision + bump,
        subsessionRevision: old.subsessionRevision + bump,
        taskGeneration: old.taskGeneration + bump,
        home: bump ? { ...old.home, revision: old.home.revision + 1 } : old.home,
      }));
      if (mode === "refresh") refresh();
    };

    // Content or a tool boundary means the turn moved on: a retry or a tool's progress no longer describes it.
    const dropTransientTurn = (turns: Record<string, TurnStatus>, sessionId: string) =>
      turns[sessionId] && isTransient(turns[sessionId].status) ? without(turns, sessionId) : turns;

    // One case per event type; `never` below makes a new type a compile error until it is handled here.
    const update = (event: WebEvent) => {
      switch (event.type) {
        case "block":
          setState((old) => ({
            ...old,
            blocks: [...old.blocks.filter((b) => b.id !== event.id), event],
            turns: dropTransientTurn(old.turns, event.sessionId),
          }));
          break;
        case "block-retract":
          setState((old) => old.blocks.some((b) => b.id === event.id) ? { ...old, blocks: old.blocks.filter((b) => b.id !== event.id) } : old);
          break;
        case "tool":
          setState((old) => {
            const turns = dropTransientTurn(old.turns, event.sessionId);
            return turns === old.turns ? old : { ...old, turns };
          });
          // Tool calls show inline in the chat (the running one in its group's
          // summary), not as a separate line above the composer.
          emitToolEvent(event.sessionId);
          break;
        case "turn": {
          const { sessionId, status } = event;
          setState((old) => {
            if (status) return { ...old, turns: { ...old.turns, [sessionId]: { status, at: Date.now() } } };
            return old.turns[sessionId] ? { ...old, turns: without(old.turns, sessionId) } : old;
          });
          break;
        }
        case "rate-limit":
          setState((old) => ({ ...old, rateLimit: event.limit }));
          break;
        case "suggestion": {
          const { sessionId, text } = event;
          setState((old) => {
            if (text) return old.suggestions[sessionId] === text ? old : { ...old, suggestions: { ...old.suggestions, [sessionId]: text } };
            return old.suggestions[sessionId] ? { ...old, suggestions: without(old.suggestions, sessionId) } : old;
          });
          break;
        }
        case "request":
          setState((old) => ({ ...old, requests: trimRequests([...old.requests.filter((r) => r.requestId !== event.request.requestId), event.request]) }));
          if (!["queued", "running"].includes(event.request.state)) refresh(event.request.sessionId);
          break;
        case "invalidate": refresh(event.sessionId); break;
        case "cron": setState((old) => ({ ...old, cronRevision: old.cronRevision + 1 })); break;
        case "subsessions": setState((old) => ({ ...old, subsessionRevision: old.subsessionRevision + 1 })); break;
        case "home": setState((old) => ({ ...old, home: { ...old.home, revision: old.home.revision + 1 } })); break;
        case "home-status": {
          const status = localizeHomeStatus(event.status, Date.now());
          setState((old) => {
            const next = newerStatus(old.home.status, status);
            return next === old.home.status ? old : { ...old, home: { ...old.home, status: next } };
          });
          break;
        }
        case "home-look": {
          const { requestId } = event;
          setState((old) => ({ ...old, home: { ...old.home, look: { requestId, seq: (old.home.look?.seq ?? 0) + 1 } } }));
          break;
        }
        case "compact": setState((old) => ({ ...old, compact: event.request })); break;
        case "credential-request": setState((old) => ({ ...old, credentialRequest: event.request })); break;
        case "permission-requests": setState((old) => ({ ...old, permissionRequests: event.requests })); break;
        case "tasks": setState((old) => ({ ...old, tasks: replaceSessionTasks(old.tasks, event.sessionId, event.tasks) })); break;
        case "reaction": {
          const { requestId, reaction } = event;
          setState((old) => {
            if (reaction) return old.reactions[requestId] === reaction ? old : { ...old, reactions: { ...old.reactions, [requestId]: reaction } };
            return old.reactions[requestId] ? { ...old, reactions: without(old.reactions, requestId) } : old;
          });
          break;
        }
        case "typing": {
          const value = event.active ? TYPING_ACTIVITY : "";
          setState((old) => (old.activity[event.sessionId] ?? "") === value ? old : { ...old, activity: { ...old.activity, [event.sessionId]: value } });
          break;
        }
        default: {
          const unhandled: never = event;
          void unhandled;
        }
      }
    };

    let delay = 1_000;
    /** The current connection attempt: dropped on its own when the page comes back (see below). */
    let attempt: AbortController | undefined;
    let locked = false;
    const connect = async () => {
      clearTimeout(retryTimer);
      attempt?.abort();
      const own = attempt = new AbortController();
      try {
        const value = await readBootstrap(own.signal);
        if (own.signal.aborted) return;
        const first = !epoch;
        if (epoch !== value.epoch) { cursor = value.cursor; epoch = value.epoch; }
        catalogRead++;
        setState((old) => ({ ...old, bootstrap: value }));
        snapshot(value, first ? "first" : "refresh");
        delay = 1_000;
        // Always accept the SSE payload (e.g. receipts can age out). Only its
        // first matching envelope can omit the second round of dependent reads.
        let opening = true;
        await stream(cursor || value.cursor, own.signal, {
          snapshot: (next) => {
            if (own.signal.aborted) return;
            const same = opening && next.epoch === value.epoch && next.cursor === value.cursor && !next.resync;
            opening = false;
            snapshot(next, same ? "same" : "refresh");
          },
          update: (event) => { if (!own.signal.aborted) { opening = false; update(event); } },
          cursor: (nextCursor) => { if (!own.signal.aborted) cursor = nextCursor; },
        });
      } catch (error) {
        if (own.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) { locked = true; setState((old) => old.connection === "locked" ? old : { ...old, connection: "locked" }); return; }
        setState((old) => old.connection === "reconnecting" ? old : { ...old, connection: "reconnecting" });
        retryTimer = setTimeout(() => { void connect(); }, delay);
        delay = Math.min(delay * 2, 10_000);
      }
    };
    controller.signal.addEventListener("abort", () => attempt?.abort());
    void connect();
    // Back from the background (or the back/forward cache): the stream may
    // be dead without knowing it, and whatever it missed is missed. A fresh
    // connection re-reads the bootstrap and snapshot (and so /home). A brief
    // tab switch keeps a stream that is still flowing.
    const stopResume = onResume((hiddenFor) => {
      if (locked || hiddenFor < RESUME_RECONNECT_MS) return;
      delay = 1_000;
      void connect();
    });
    return () => { controller.abort(); stopResume(); clearTimeout(invalidation); clearTimeout(retryTimer); };
  }, [store]);

  return store;
}

/** Backwards-compatible whole-state hook (prefer `useWebStore` + `useWebSelector`). */
export function useWeb() {
  const store = useWebStore();
  const state = useWebSelector(store, (s) => s);
  return {
    ...state,
    onToolEvent: store.onToolEvent,
    discardRecordedBlocks: store.discardRecordedBlocks,
    refreshBootstrap: store.refreshBootstrap,
    acceptRequest: store.acceptRequest,
    applyRequest: store.applyRequest,
  };
}
