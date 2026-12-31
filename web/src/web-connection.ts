import { api, ApiError, readBootstrap, stream, type WebBootstrap } from "./api.js";
import type { WebCatalog, WebEvent, WebSnapshot } from "../../src/web/protocol.js";
import { replaceSessionTasks } from "./tasks.js";
import { putRequest } from "./pending.js";
import { isTransient, TYPING_ACTIVITY, type TurnStatus } from "./composer-status.js";
import { onResume } from "./resume.js";
import { localizeHomeStatus, newerStatus } from "./home/caption.js";
import type { WebState } from "./use-web.js";

const RESUME_RECONNECT_MS = 5_000;

/** What the connection reads and writes of the store. */
interface ConnectableStore {
  getState(): WebState;
  setState(updater: (old: WebState) => WebState): void;
  emitToolEvent(sessionId: string, picturesOf?: string): void;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function applySnapshotState(old: WebState, value: WebSnapshot, extra?: Partial<WebState>): WebState {
  return {
    ...old,
    ...extra,
    blocks: value.blocks,
    requests: value.requests,
    reactions: value.reactions ?? {},
    activity: {},
    tasks: value.tasks ?? [],
    compact: value.compact,
    credentialRequest: value.credentialRequest ?? null,
    permissionRequests: value.permissionRequests ?? [],
    decisions: Object.fromEntries((value.decisions ?? []).map((decision) => [decision.id, decision])),
    takeovers: value.takeovers ?? [],
    // Turn statuses are of the moment: a (re)connect starts without them.
    turns: {},
    suggestions: value.suggestions ?? {},
    rateLimit: value.rateLimit,
    connection: "live",
    // A (re)connect may have missed cron, subsession, settings, or home events while the stream was down.
    cronRevision: old.cronRevision + 1,
    subsessionRevision: old.subsessionRevision + 1,
    settingsRevision: old.settingsRevision + 1,
    home: { ...old.home, revision: old.home.revision + 1 },
  };
}

// Content or a tool boundary means the turn moved on: a retry or a tool's progress no longer describes it.
function dropTransientTurn(turns: Record<string, TurnStatus>, sessionId: string): Record<string, TurnStatus> {
  return turns[sessionId] && isTransient(turns[sessionId].status) ? without(turns, sessionId) : turns;
}

/** Events with no payload: what they name changed, and whoever shows it reads it again. */
const REVISION_OF = { cron: "cronRevision", subsessions: "subsessionRevision", settings: "settingsRevision" } as const;
type RevisionEvent = Extract<WebEvent, { type: keyof typeof REVISION_OF }>;
const isRevisionEvent = (event: WebEvent): event is RevisionEvent => Object.hasOwn(REVISION_OF, event.type);

// One case per event type; `never` below makes a new type a compile error until it is handled here.
function applyEvent(event: WebEvent, store: ConnectableStore, refresh: () => void): void {
  const { setState, emitToolEvent } = store;
  if (isRevisionEvent(event)) {
    const revision = REVISION_OF[event.type];
    setState((old) => ({ ...old, [revision]: old[revision] + 1 }));
    return;
  }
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
      emitToolEvent(event.sessionId);
      break;
    case "tool-pictures": emitToolEvent(event.sessionId, event.toolUseId); break;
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
      setState((old) => ({ ...old, requests: putRequest(old.requests, event.request) }));
      if (!["queued", "running"].includes(event.request.state)) refresh();
      break;
    case "invalidate": refresh(); break;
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
    case "decision": setState((old) => ({ ...old, decisions: { ...old.decisions, [event.decision.id]: event.decision } })); break;
    case "takeovers": setState((old) => ({ ...old, takeovers: event.takeovers })); break;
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
}

/**
 * Keeps the store in step with the daemon: bootstrap, then the event stream, reconnecting with backoff
 * (and on resume from the background) until the returned function closes it.
 */
export function connectWebStore(store: ConnectableStore): () => void {
  let catalogRequest: AbortController | undefined;
  let cursor = "";
  let epoch = "";
  let invalidation: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const { setState } = store;

  const refresh = () => {
    clearTimeout(invalidation);
    invalidation = setTimeout(() => {
      setState((old) => ({ ...old, revision: old.revision + 1 }));
      catalogRequest?.abort();
      const request = catalogRequest = new AbortController();
      const bootstrap = store.getState().bootstrap;
      void api<WebCatalog>("/sessions", { signal: request.signal })
        .then((catalog) => {
          if (request.signal.aborted || !bootstrap || store.getState().bootstrap !== bootstrap) return;
          // Absent once the spaces can be read again: a merge alone would keep the last failure for good.
          setState((old) => ({ ...old, bootstrap: { ...bootstrap, ...catalog, spacesUnreadable: catalog.spacesUnreadable } }));
        }).catch(() => {});
    }, 100);
  };

  const snapshot = (value: WebSnapshot) => {
    setState((old) => applySnapshotState(old, value));
    refresh();
  };

  const applyBootstrapSnapshot = (value: WebBootstrap) => {
    // On reconnect, bump revision once so history re-syncs without re-fetching /sessions (bootstrap carries them).
    setState((old) => applySnapshotState(old, value, {
      bootstrap: value,
      revision: old.bootstrap ? old.revision + 1 : old.revision,
    }));
  };

  // What the stream would have said meanwhile may have gone unseen: the next history read is first sight. Not before a
  // first bootstrap: that one bumps no revision, so no read would follow to end the catch-up.
  const behind = () => setState((old) => old.bootstrap ? { ...old, catchUp: old.catchUp + 1 } : old);

  let delay = 1_000;
  let attempt: AbortController | undefined;
  let locked = false;
  let lastSnapshotCursor = "";
  const connect = async () => {
    clearTimeout(retryTimer);
    clearTimeout(invalidation);
    catalogRequest?.abort();
    attempt?.abort();
    const own = attempt = new AbortController();
    try {
      const value = await readBootstrap(own.signal);
      if (own.signal.aborted) return;
      if (epoch !== value.epoch) { cursor = value.cursor; epoch = value.epoch; }
      applyBootstrapSnapshot(value);
      lastSnapshotCursor = value.cursor;
      delay = 1_000;
      await stream(cursor || value.cursor, own.signal, {
        // A stream aborted by a reconnect or unmount may still deliver a frame it already read: drop it.
        snapshot: (next) => {
          if (own.signal.aborted) return;
          // Follows bootstrap at once: no refetch when the cursor has not moved and no resync was asked.
          if (lastSnapshotCursor && next.cursor === lastSnapshotCursor && !next.resync) {
            setState((old) => old.connection === "live" ? old : { ...old, connection: "live" });
            return;
          }
          lastSnapshotCursor = next.cursor;
          snapshot(next);
        },
        update: (next) => { if (!own.signal.aborted) applyEvent(next, store, refresh); },
        cursor: (nextCursor) => { if (!own.signal.aborted) cursor = nextCursor; },
      });
    } catch (error) {
      if (own.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { locked = true; setState((old) => old.connection === "locked" ? old : { ...old, connection: "locked" }); return; }
      behind();
      setState((old) => old.connection === "reconnecting" ? old : { ...old, connection: "reconnecting" });
      retryTimer = setTimeout(() => { void connect(); }, delay);
      delay = Math.min(delay * 2, 10_000);
    }
  };
  void connect();
  // Back from the background or the bfcache the stream may be dead without knowing it: reconnect, unless the tab switch was brief.
  const stopResume = onResume((hiddenFor) => {
    if (locked || hiddenFor < RESUME_RECONNECT_MS) return;
    behind();
    delay = 1_000;
    void connect();
  });
  return () => { attempt?.abort(); catalogRequest?.abort(); stopResume(); clearTimeout(invalidation); clearTimeout(retryTimer); };
}
