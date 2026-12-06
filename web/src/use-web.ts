import { useCallback, useEffect, useRef, useState } from "react";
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

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
export function useWeb() {
  const [bootstrap, setBootstrap] = useState<WebBootstrap>();
  const [connection, setConnection] = useState<"connecting" | "live" | "reconnecting" | "locked">("connecting");
  const [blocks, setBlocks] = useState<WebSnapshot["blocks"]>([]);
  const [requests, setRequests] = useState<WebRequest[]>([]);
  /** Tomo's reactions on the owner's web messages, by request id. */
  const [reactions, setReactions] = useState<Record<string, WebReaction>>({});
  const [activity, setActivity] = useState<Record<string, string>>({});
  /**
   * Tool events, per session. They only make the chat re-read its inline tool
   * calls, so they go to listeners, not state: a turn's burst of them does not
   * re-render the whole page.
   */
  const toolListeners = useRef(new Set<(sessionId: string) => void>());
  const onToolEvent = useCallback((listener: (sessionId: string) => void) => {
    toolListeners.current.add(listener);
    return () => { toolListeners.current.delete(listener); };
  }, []);
  const [tasks, setTasks] = useState<WebTask[]>([]);
  const [compact, setCompact] = useState<WebCompactState>();
  /** The open credential request (the password card); null: none. Never a value. */
  const [credentialRequest, setCredentialRequest] = useState<WebCredentialRequest | null>(null);
  /** Every group's open permission request (one card each); empty: none. */
  const [permissionRequests, setPermissionRequests] = useState<WebPermissionRequest[]>([]);
  /** What the SDK last reported about each conversation's turn (retry, tool progress, refusal, error, stopped). */
  const [turns, setTurns] = useState<Record<string, TurnStatus>>({});
  /** The subscription's live rate-limit state, on the local clock. */
  const [rateLimit, setRateLimit] = useState<WebRateLimit>();
  /** The SDK's predicted next message per conversation. */
  const [suggestions, setSuggestions] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  /** Bumped whenever the daemon reports a cron run; Study / Scheduled re-read /cron. */
  const [cronRevision, setCronRevision] = useState(0);
  /** Bumped whenever the daemon reports a sub-session change (and on every (re)connect); the rail re-reads /subsessions. */
  const [subsessionRevision, setSubsessionRevision] = useState(0);
  const [home, setHome] = useState<HomeEvents>({ revision: 0 });
  const refreshBootstrap = useCallback(async () => {
    try { const value = await readBootstrap(); setBootstrap(value); return value; }
    catch (error) { if (error instanceof ApiError && error.status === 401) setConnection("locked"); throw error; }
  }, []);
  /** Drops live blocks the canonical history now records. A block belongs to
   *  the turn that wrote it (`turnId`), which differs from its request when the
   *  request joined a running turn. */
  const discardRecordedBlocks = useCallback((recordedIds: Set<string>) => {
    setBlocks((old) => old.some((block) => recordedIds.has(block.turnId ?? block.requestId))
      ? old.filter((block) => !recordedIds.has(block.turnId ?? block.requestId)) : old);
  }, []);
  /** The POST answer for a message this tab sent: its bubble shows at once,
   *  before the request event or the transcript catches up (#381). */
  const acceptRequest = useCallback((request: WebRequest) => {
    setRequests((old) => {
      const known = old.find((r) => r.requestId === request.requestId);
      return trimRequests([...old.filter((r) => r.requestId !== request.requestId), { ...request, ...known, text: known ? known.text : request.text }]);
    });
  }, []);
  /** The daemon's answer to a mutation of an existing request (dismiss): it replaces the local copy. */
  const applyRequest = useCallback((request: WebRequest) => {
    setRequests((old) => trimRequests([...old.filter((r) => r.requestId !== request.requestId), request]));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let cursor = "";
    let epoch = "";
    let invalidation: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(invalidation);
      invalidation = setTimeout(() => {
        setRevision((r) => r + 1);
        void api<Pick<WebBootstrap, "sessions" | "ownerId" | "setupRequired">>("/sessions", { signal: controller.signal })
          .then((catalog) => setBootstrap((old) => old && { ...old, ...catalog })).catch(() => {});
      }, 100);
    };
    const snapshot = (value: WebSnapshot) => {
      setBlocks(value.blocks); setRequests(value.requests); setReactions(value.reactions ?? {}); setActivity({}); setTasks(value.tasks ?? []); setCompact(value.compact); setCredentialRequest(value.credentialRequest ?? null); setPermissionRequests(value.permissionRequests ?? []);
      // Turn statuses are of the moment: a (re)connect starts without them.
      setTurns({}); setSuggestions(value.suggestions ?? {});
      setRateLimit(value.rateLimit);
      // A (re)connect may have missed cron events while the stream was down.
      setConnection("live"); refresh(); setCronRevision((r) => r + 1); setSubsessionRevision((r) => r + 1);
      // Home events may have been missed too: the page re-reads /home.
      setHome((old) => ({ ...old, revision: old.revision + 1 }));
    };
    // Content or a tool boundary means the turn moved on: a retry or a tool's progress no longer describes it.
    const turnMovedOn = (sessionId: string) =>
      setTurns((old) => old[sessionId] && isTransient(old[sessionId].status) ? without(old, sessionId) : old);
    // One case per event type; `never` below makes a new type a compile error until it is handled here.
    const update = (event: WebEvent) => {
      switch (event.type) {
        case "block":
          setBlocks((old) => [...old.filter((b) => b.id !== event.id), event]);
          turnMovedOn(event.sessionId);
          break;
        case "tool":
          turnMovedOn(event.sessionId);
          // Tool calls show inline in the chat (the running one in its group's
          // summary), not as a separate line above the composer.
          for (const listener of toolListeners.current) listener(event.sessionId);
          break;
        case "turn": {
          const { sessionId, status } = event;
          setTurns((old) => status ? { ...old, [sessionId]: { status, at: Date.now() } } : old[sessionId] ? without(old, sessionId) : old);
          break;
        }
        case "rate-limit": setRateLimit(event.limit); break;
        case "suggestion": {
          const { sessionId, text } = event;
          setSuggestions((old) => text ? { ...old, [sessionId]: text } : old[sessionId] ? without(old, sessionId) : old);
          break;
        }
        case "request":
          setRequests((old) => trimRequests([...old.filter((r) => r.requestId !== event.request.requestId), event.request]));
          if (!["queued", "running"].includes(event.request.state)) refresh();
          break;
        case "invalidate": refresh(); break;
        case "cron": setCronRevision((value) => value + 1); break;
        case "subsessions": setSubsessionRevision((value) => value + 1); break;
        case "home": setHome((old) => ({ ...old, revision: old.revision + 1 })); break;
        case "home-status": { const status = localizeHomeStatus(event.status, Date.now()); setHome((old) => ({ ...old, status: newerStatus(old.status, status) })); break; }
        case "home-look": { const { requestId } = event; setHome((old) => ({ ...old, look: { requestId, seq: (old.look?.seq ?? 0) + 1 } })); break; }
        case "compact": setCompact(event.request); break;
        case "credential-request": setCredentialRequest(event.request); break;
        case "permission-requests": setPermissionRequests(event.requests); break;
        case "tasks": setTasks((old) => replaceSessionTasks(old, event.sessionId, event.tasks)); break;
        case "reaction": {
          const { requestId, reaction } = event;
          setReactions((old) => reaction ? { ...old, [requestId]: reaction } : old[requestId] ? without(old, requestId) : old);
          break;
        }
        case "typing": setActivity((old) => ({ ...old, [event.sessionId]: event.active ? TYPING_ACTIVITY : "" })); break;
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
        if (epoch !== value.epoch) { cursor = value.cursor; epoch = value.epoch; }
        setBootstrap(value);
        snapshot(value);
        delay = 1_000;
        await stream(cursor || value.cursor, own.signal, { snapshot, update, cursor: (value) => { cursor = value; } });
      } catch (error) {
        if (own.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) { locked = true; setConnection("locked"); return; }
        setConnection("reconnecting");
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
  }, []);
  return { bootstrap, connection, blocks, requests, reactions, activity, onToolEvent, tasks, compact, credentialRequest, permissionRequests, turns, rateLimit, suggestions, revision, cronRevision, subsessionRevision, home, discardRecordedBlocks, refreshBootstrap, acceptRequest, applyRequest };
}
