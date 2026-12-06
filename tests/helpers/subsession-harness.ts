import { DEFAULT_SUBSESSIONS, type SubsessionConfig } from "../../src/config.js";
import { SubsessionService, type SubsessionServiceDeps, type TaskTurnOutcome } from "../../src/agent/subsessions/service.js";
import { SubsessionStore } from "../../src/agent/subsessions/store.js";

/**
 * One SubsessionService over fakes for every dependency, shared by the
 * sub-session suites (the model test keeps its own crash/fault world). Each
 * fake records what it was asked into a field of the harness, and a few
 * fields make it fail. A suite passes its own overrides in `deps`.
 *
 * Notes behave like the real PendingNotesQueue: `notes` is what memory holds,
 * `disk` what was written (a harness built on the same `disk` reads it back,
 * as a restarted process does). A report goes through `queuePendingNoteWith`,
 * ONE transaction like the real one: the note and the companion write commit
 * together or neither does.
 */

export type Turn = { key: string; prompt: string; bare: boolean };
export type TurnHandler = (turn: Turn, h: SubsessionHarness) => TaskTurnOutcome | Promise<TaskTurnOutcome>;

export interface SubsessionHarness {
  service: SubsessionService;
  store: SubsessionStore;
  cfg: SubsessionConfig;
  onTurn: TurnHandler;
  turns: Turn[];
  /** The turns' prompts, in order. */
  readonly prompts: string[];
  /** Pending notes per session, as the queue holds them in memory. */
  notes: Map<string, string[]>;
  /** Pending notes per session, as written to disk. */
  disk: Map<string, string[]>;
  /** sendToScope: what reached a scope's chat. */
  sent: Array<{ parentKey: string; text: string }>;
  /** noticeToScope (`to` is the scope) and noticeOwner (`to` is "owner"). */
  notices: Array<{ to: string; text: string }>;
  /** wakeScope calls. */
  wakes: string[];
  /** For each wake: was any of that scope's reports already marked delivered when it was scheduled? */
  wakeSawDelivered: boolean[];
  messageWakes: string[];
  mirrorWakes: string[];
  /** Task keys the session registry links. */
  registry: Set<string>;
  /** Task keys with an SDK conversation (a turn makes one). */
  sdk: Set<string>;
  unlinked: string[];
  stopped: string[];
  /** stopTurn calls (task_message's interrupt), by task key. */
  turnStops: string[];
  /** stopTurn's answer: true once it stopped the turn in flight (default: no turn to stop). */
  onStopTurn?: (key: string) => boolean;
  closed: string[];
  context: Map<string, { used: number; estimated: boolean; max?: number }>;
  /** Enabled cron jobs per task key. */
  cron: Map<string, number>;
  /** The cron store is unreadable (its count is unknown). */
  cronUnknown: boolean;
  /** Runs inside every cron count, before it answers (to land input in a race window). */
  onCronCount?: (key: string) => void;
  /** Task keys whose own background work (subagents, background commands) is still running. */
  background: Set<string>;
  /** The next N note writes fail (a plain note stays in memory, like the real queue; a transactional one is dropped). */
  noteWriteFails: number;
  /** Runs inside a note write (to land something in that window). */
  duringNoteWrite?: () => void;
  /** Later re-writes of the held notes that fail. */
  persistFails: number;
  /** The next N sends to the owning scope fail. */
  sendFails: number;
  /** Sends that throw (a channel failure surfacing as an exception). */
  sendThrows: number;
  /** Message ids the next send answers with. */
  nextIds: string[];
  registryReadable: boolean;
  /** hasTurnInFlight's answer. */
  inFlight: boolean;
  /** The 5-hour window's share used; "throw": the samples cannot be read. */
  quota?: number | "throw" | { window: "five_hour" | "weekly"; percent: number; resetsAt?: number };
  /** Owner notices that do not go out: "throw" (the send failed), "unreachable" (no DM to send to). */
  ownerNotice?: "throw" | "unreachable";
  /** The clock the store and the service read, when the harness was given one. */
  clock: number;
}

export interface SubsessionHarnessOptions {
  /** The task table's path (its tomo.db sits beside it). */
  path: string;
  cfg?: Partial<SubsessionConfig>;
  onTurn?: TurnHandler;
  /** A fixed clock (`h.clock`, mutable) for the store and the service; Date.now otherwise. */
  clock?: number;
  /** Notes on disk, shared with an earlier harness (a restart). */
  disk?: Map<string, string[]>;
  /** SDK conversations, shared with an earlier harness. */
  sdk?: Set<string>;
  /** Registry links, shared with an earlier harness (pass `sdk` too for one set that is both). */
  registry?: Set<string>;
  unlinked?: string[];
  /** A store of the suite's own (the harness makes one with strict transitions otherwise). */
  store?: SubsessionStore;
  /** The suite's own fakes, in place of the harness's. */
  deps?: Partial<SubsessionServiceDeps>;
}

/** Let the drivers run to quiet. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
}

/** The owner's own message, as the harness copies it into a relay (task_message's attach_owner_message). */
export const said = (text: string) => [{ text, at: Date.now(), channel: "imessage" }];

export function subsessionHarness(opts: SubsessionHarnessOptions): SubsessionHarness {
  const fixedClock = opts.clock !== undefined;
  const h = {
    cfg: { ...DEFAULT_SUBSESSIONS, enabled: true, ...opts.cfg },
    onTurn: opts.onTurn ?? (() => ({ ok: true })),
    turns: [],
    get prompts(): string[] { return (this as unknown as SubsessionHarness).turns.map((t) => t.prompt); },
    notes: new Map(),
    disk: opts.disk ?? new Map(),
    sent: [],
    notices: [],
    wakes: [],
    wakeSawDelivered: [],
    messageWakes: [],
    mirrorWakes: [],
    registry: opts.registry ?? new Set(),
    sdk: opts.sdk ?? new Set(),
    unlinked: opts.unlinked ?? [],
    stopped: [],
    turnStops: [],
    closed: [],
    context: new Map(),
    cron: new Map(),
    cronUnknown: false,
    background: new Set(),
    noteWriteFails: 0,
    persistFails: 0,
    sendFails: 0,
    sendThrows: 0,
    nextIds: [],
    registryReadable: true,
    inFlight: false,
    clock: opts.clock ?? 0,
  } as unknown as SubsessionHarness;
  // A fresh process reads the notes from disk.
  for (const [k, v] of h.disk) h.notes.set(k, [...v]);
  const now = fixedClock ? { now: () => h.clock } : {};
  h.store = opts.store ?? new SubsessionStore(opts.path, { strictTransitions: true, ...now });
  const queued = (key: string) => h.notes.get(key) ?? [];
  const deps: SubsessionServiceDeps = {
    store: h.store,
    config: () => h.cfg,
    runTaskTurn: async (key, prompt, o) => {
      const turn = { key, prompt, bare: o.bare };
      h.turns.push(turn);
      h.sdk.add(key);
      await new Promise((r) => setImmediate(r));
      return h.onTurn(turn, h);
    },
    sendToScope: async (parentKey, text) => {
      if (h.sendFails > 0) { h.sendFails -= 1; return { ok: false, error: "channel down" }; }
      if (h.sendThrows > 0) { h.sendThrows -= 1; throw new Error("channel send threw"); }
      h.sent.push({ parentKey, text });
      return { ok: true, channel: "telegram", messageIds: h.nextIds.splice(0) };
    },
    noticeToScope: async (to, text) => { h.notices.push({ to, text }); },
    noticeOwner: async (text) => {
      if (h.ownerNotice === "throw") throw new Error("owner DM send failed");
      if (h.ownerNotice === "unreachable") return false;
      h.notices.push({ to: "owner", text });
      return true;
    },
    queuePendingNote: (key, note) => {
      h.notes.set(key, [...queued(key), note]);
      h.duringNoteWrite?.();
      if (h.noteWriteFails > 0) { h.noteWriteFails -= 1; return false; }
      h.disk.set(key, [...queued(key)]);
      return true;
    },
    // One transaction: a failed write or a companion write that throws keeps nothing.
    queuePendingNoteWith: (key, note, also) => {
      const prev = h.notes.get(key);
      h.notes.set(key, [...queued(key), note]);
      const undo = () => { if (prev === undefined) h.notes.delete(key); else h.notes.set(key, prev); return false; };
      h.duringNoteWrite?.();
      if (h.noteWriteFails > 0) { h.noteWriteFails -= 1; return undo(); }
      try { also(); } catch { return undo(); }
      h.disk.set(key, [...queued(key)]);
      return true;
    },
    withdrawPendingNote: (key, match) => {
      const list = queued(key);
      for (let i = list.length - 1; i >= 0; i--) {
        if (!match(list[i])) continue;
        list.splice(i, 1);
        h.disk.set(key, [...list]);
        return true;
      }
      return false;
    },
    hasPendingNote: (key, pred) => queued(key).some(pred),
    persistPendingNotes: (key) => {
      if (h.persistFails > 0) { h.persistFails -= 1; return false; }
      h.disk.set(key, [...queued(key)]);
      return true;
    },
    wakeScope: (parentKey) => {
      h.wakes.push(parentKey);
      h.wakeSawDelivered.push(h.store.list().some((t) => t.parentKey === parentKey && t.reportDelivered));
    },
    messageWake: (key) => { h.messageWakes.push(key); },
    mirrorWake: (key) => { h.mirrorWakes.push(key); },
    contextUsage: (key) => h.context.get(key),
    cronJobCount: (key) => { h.onCronCount?.(key); return h.cronUnknown ? undefined : h.cron.get(key) ?? 0; },
    removeCronJobs: (key) => { h.cron.delete(key); },
    stopSession: async (key) => { h.stopped.push(key); },
    stopTurn: async (key) => { h.turnStops.push(key); return h.onStopTurn?.(key) ?? false; },
    hasTurnInFlight: () => h.inFlight,
    closeSession: (key) => { h.closed.push(key); },
    hasBackgroundWork: (key) => h.background.has(key),
    registryReadable: () => h.registryReadable,
    hasSdkSession: (key) => h.sdk.has(key),
    ensureRegistryEntry: (key) => { h.registry.add(key); },
    unlinkRegistryEntry: (key) => { h.unlinked.push(key); h.registry.delete(key); h.sdk.delete(key); },
    registryTaskKeys: () => [...h.registry],
    isStopping: () => false,
    quotaReading: () => {
      if (h.quota === "throw") throw new Error("limits.ndjson unreadable");
      if (h.quota === undefined) return undefined;
      return typeof h.quota === "number" ? { window: "five_hour" as const, percent: h.quota } : h.quota;
    },
    ...now,
    ...opts.deps,
  };
  h.service = new SubsessionService(deps);
  return h;
}

/** Spawn a task (from the owner's DM unless told otherwise), or throw. */
export function spawnTask(h: SubsessionHarness, o: { parentKey?: string; title?: string; brief?: string; quote?: string[] } = {}) {
  const r = h.service.spawn(o.parentKey ?? "dm:owner", { title: o.title ?? "Fix CI", brief: o.brief ?? "b", ...(o.quote ? { quote: o.quote } : {}) });
  if (!r.ok) throw new Error(r.error);
  return r.record;
}
