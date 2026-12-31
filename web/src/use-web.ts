import { useEffect, useRef, useSyncExternalStore } from "react";
import { ApiError, readBootstrap, reportPresence, type WebBootstrap } from "./api.js";
import type { WebCompactState, WebCredentialRequest, WebDecision, WebPermissionRequest, WebRateLimit, WebReaction, WebRequest, WebSnapshot, WebTask } from "../../src/web/protocol.js";
import type { WebTakeover } from "../../src/web/takeover-protocol.js";
import { putRequest } from "./pending.js";
import type { TurnStatus } from "./composer-status.js";
import type { LocalHomeStatus } from "./home/caption.js";
import { connectWebStore } from "./web-connection.js";
import { watchPresence } from "./presence.js";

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
  /** Never carries the secret value. */
  credentialRequest: WebCredentialRequest | null;
  permissionRequests: WebPermissionRequest[];
  /** The owner's questions as last told, by id: newer than what the history says of the same one. */
  decisions: Record<number, WebDecision>;
  /** The open browser takeover (at most one). */
  takeovers: WebTakeover[];
  turns: Record<string, TurnStatus>;
  /** On the local clock. */
  rateLimit?: WebRateLimit;
  suggestions: Record<string, string>;
  revision: number;
  /**
   * Bumped when what the next reads bring may have come while the page was not
   * looked at: back from a suspension or the back/forward cache, or the stream
   * down. The history read that follows is first sight (`useHistory`'s `caughtUp`).
   */
  catchUp: number;
  /** Bumped whenever the daemon reports a cron run; Study / Scheduled re-read /cron. */
  cronRevision: number;
  /** Also bumped on every (re)connect; the rail re-reads /subsessions. */
  subsessionRevision: number;
  /** Bumped when Tomo changed a setting, and on every (re)connect; the Study's Config page re-reads. */
  settingsRevision: number;
  home: HomeEvents;
}

export interface WebStore {
  getState(): WebState;
  subscribe(listener: () => void): () => void;
  /** Listeners, not state: a turn's burst of tool events must not re-render the whole page. */
  onToolEvent(listener: (sessionId: string, picturesOf?: string) => void): () => void;
  /** By `turnId`, which differs from the request id when the request joined a running turn. */
  discardRecordedBlocks(recordedIds: Set<string>): void;
  refreshBootstrap(): Promise<WebBootstrap>;
  /** The bubble shows before the request event or the transcript catches up. */
  acceptRequest(request: WebRequest): void;
  applyRequest(request: WebRequest): void;
  applyDecision(decision: WebDecision): void;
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
    decisions: {},
    takeovers: [],
    turns: {},
    rateLimit: undefined,
    suggestions: {},
    revision: 0,
    catchUp: 0,
    cronRevision: 0,
    subsessionRevision: 0,
    settingsRevision: 0,
    home: { revision: 0 },
  };
}

export function createWebStore(): WebStore & {
  setState: (updater: (old: WebState) => WebState) => void;
  emitToolEvent: (sessionId: string, picturesOf?: string) => void;
} {
  let state = initialState();
  const listeners = new Set<() => void>();
  const toolListeners = new Set<(sessionId: string, picturesOf?: string) => void>();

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
    emitToolEvent: (sessionId, picturesOf) => {
      for (const listener of toolListeners) listener(sessionId, picturesOf);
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
        return { ...old, requests: putRequest(old.requests, { ...request, ...known, text: known ? known.text : request.text }) };
      });
    },
    applyRequest: (request) => {
      setState((old) => ({ ...old, requests: putRequest(old.requests, request) }));
    },
    applyDecision: (decision) => {
      setState((old) => ({ ...old, decisions: { ...old.decisions, [decision.id]: decision } }));
    },
  };
}

/** So volatile SSE events only re-render the components that read them. */
export function useWebSelector<T>(store: WebStore, selector: (state: WebState) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

/** The handle's identity never changes across SSE updates. */
export function useWebStore(): WebStore {
  const storeRef = useRef<ReturnType<typeof createWebStore> | null>(null);
  if (!storeRef.current) storeRef.current = createWebStore();
  const store = storeRef.current;

  useEffect(() => connectWebStore(store), [store]);

  useEffect(() => watchPresence((active) => {
    const { bootstrap, connection } = store.getState();
    // It only decides about notifications: nothing to say on a Tomo that sends none.
    if (!bootstrap?.push?.available || connection === "locked") return;
    // Lost, it is made up for by the next report or runs out on its own.
    reportPresence(active, bootstrap, () => store.refreshBootstrap()).catch(() => {});
  }), [store]);

  return store;
}
