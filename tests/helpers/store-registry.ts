import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../../src/sessions/store.js";
import { dmSessionKeyForIdentity, rawSessionKey } from "../../src/sessions/keys.js";
import { transcriptFileStem } from "../../src/sessions/transcript-names.js";
import type { SessionEntry } from "../../src/sessions/types.js";
import { advance, list, readFailed, wroteAfterFailedRead, type OpOutcome, type Scenario, type StoreWorld } from "./store-harness.js";
import { checkCleanup, checkReference, checkRegistry, checkRekey, checkSeed, checkStemRecorded, linkSignature, parseRegistry } from "./store-checker.js";

/**
 * The session registry's scenarios (`docs/store-invariants.md`): each link
 * mutator, the bookkeeping writes, a re-key across the registry, the
 * transcripts, the ledger and the notes database, and the three things a
 * start does (expiry cleanup, recovery from `.bak`, seeding `.bak`). The
 * fixture is written through the store itself, as a daemon that has run a
 * while leaves it.
 */

export const OWNER = dmSessionKeyForIdentity("alex");
export const BOB = dmSessionKeyForIdentity("bob");
const GROUP = rawSessionKey("telegram", "-100");
export const STUB = rawSessionKey("telegram", "-300");
export const OLD_DM = rawSessionKey("telegram", "777");
const EXPIRED = rawSessionKey("telegram", "-500");
const CAROL = dmSessionKeyForIdentity("carol");
const DANA = dmSessionKeyForIdentity("dana");

const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const S0 = id(0);
export const S1 = id(1);
const S2 = id(2);
const S3 = id(3);
const S4 = id(4);
const S7 = id(7);
export const N1 = id(5);
export const N2 = id(6);
export const X1 = id(9);

export function newStore(w: StoreWorld, opts: { cleanup?: boolean } = {}): SessionStore {
  return new SessionStore(w.sessionsDir, 20, w.sdkDir, { dbPath: w.dbPath, dbMaintenance: true, ...opts });
}

export function registryPath(w: StoreWorld): string {
  return join(w.sessionsDir, "_sessions.json");
}

function readOrNull(path: string): string | null {
  try { return readFileSync(path, "utf-8"); } catch { return null; }
}

function sdkFile(w: StoreWorld, sid: string): string {
  return join(w.sdkDir, `${sid}.jsonl`);
}

export function sdkIds(w: StoreWorld): string[] {
  return list(w.sdkDir).filter((n) => n.endsWith(".jsonl")).map((n) => n.slice(0, -".jsonl".length));
}

export function entries(w: StoreWorld): SessionEntry[] {
  const parsed = parseRegistry(readOrNull(registryPath(w)));
  return Array.isArray(parsed) ? parsed : [];
}

export function activeId(list: SessionEntry[], key: string): string | undefined {
  return list.find((e) => e.channelKey === key && e.unlinkedAt === null)?.sdkSessionId;
}

/**
 * The owner linked to S1 (S0 retired before it), a group linked to S2 with a
 * participant, a group stub with a title, and an SDK file for every id a
 * scenario names (the SDK writes its file before Tomo links it).
 */
export function registryFixture(w: StoreWorld): void {
  // Built once per test process and copied after: writing it through the store is most of a run's time.
  if (template && template.at === Date.now()) {
    for (const [from, to] of [[template.sessions, w.sessionsDir], [template.sdk, w.sdkDir]] as const) {
      rmSync(to, { recursive: true, force: true });
      cpSync(from, to, { recursive: true });
    }
    return;
  }
  buildRegistryFixture(w);
  const root = mkdtempSync(join(w.root, "template-"));
  template = { at: Date.now(), sessions: join(root, "sessions"), sdk: join(root, "sdk") };
  cpSync(w.sessionsDir, template.sessions, { recursive: true });
  cpSync(w.sdkDir, template.sdk, { recursive: true });
}

/** The fixture's copy, and the clock it was built at (a run at another start time builds its own). */
let template: { at: number; sessions: string; sdk: string } | null = null;

function buildRegistryFixture(w: StoreWorld): void {
  for (const sid of [S0, S1, S2, S3, N1, N2, X1]) writeFileSync(sdkFile(w, sid), `{"type":"user","sessionId":"${sid}"}\n`);
  const store = newStore(w);
  store.setSdkSessionId(OWNER, S0);
  store.setSdkSessionId(OWNER, S1);
  store.setReplyTarget(OWNER, { channelName: "telegram", chatId: "1" });
  store.setSdkSessionId(GROUP, S2);
  store.addParticipant(GROUP, "Bea", "u-bea");
  store.setChatTitle(STUB, "Book club");
}

export interface RegCtx {
  daemon: SessionStore | null;
  before: string | null;
  sdkBefore: string[];
  afterOp: string | null;
  memory?: { key: string; answered: string | undefined; onDisk: string | undefined };
  /** Another process wrote meanwhile: the link signature is judged by `mustHold` alone. */
  cli: boolean;
  /** What that process's write left, which must still be on disk after recovery. */
  cliHolds: Array<{ what: string; holds: (list: SessionEntry[]) => boolean }>;
  extra: string[];
}

interface RegistrySpec {
  name: string;
  /** The key whose link a throw must not leave answered from memory. */
  key: string;
  /** More fixture, after the shared one. */
  setup?: (w: StoreWorld) => void;
  /** The operation, on the daemon's store (null for a start: the operation builds its own). */
  op: (store: SessionStore | null, w: StoreWorld) => unknown;
  /** The operation is a start: no daemon store is built for it. */
  start?: boolean;
  /** Run in recovery after the restart (the caller's retry); then only the new state is allowed. */
  retry?: (store: SessionStore, w: StoreWorld) => void;
  /** What the operation's own change looks like on disk (with another process writing, checked instead of the signature). */
  landed?: (list: SessionEntry[]) => boolean;
  /** More checks, by code. */
  extra?: (w: StoreWorld, ctx: RegCtx, out: OpOutcome) => string[];
}

const references = new Map<string, string>();

/** A scenario of the registry, checked by `checkRegistry`. */
function registryScenario(spec: RegistrySpec): Scenario<RegCtx> {
  return {
    name: spec.name,
    setup(w) {
      registryFixture(w);
      spec.setup?.(w);
      return {
        daemon: spec.start ? null : newStore(w),
        before: readOrNull(registryPath(w)),
        sdkBefore: sdkIds(w),
        afterOp: null,
        cli: false,
        cliHolds: [],
        extra: [],
      };
    },
    op: (c, w) => spec.op(c.daemon, w),
    recover(c, w, out) {
      c.afterOp = readOrNull(registryPath(w));
      if (out.error !== undefined && c.daemon) {
        const disk = parseRegistry(c.afterOp);
        c.memory = {
          key: spec.key,
          answered: c.daemon.getSessionLink(spec.key)?.id,
          onDisk: Array.isArray(disk) ? activeId(disk, spec.key) || undefined : undefined,
        };
      }
      // The next start, two hours on (the temp sweep's hour has passed).
      advance(2 * 3_600_000);
      const next = newStore(w);
      if (spec.retry) { try { spec.retry(next, w); } catch { /* refused again: the state it leaves is what is checked */ } }
    },
    check(c, w, out) {
      const after = readOrNull(registryPath(w));
      const parsed = parseRegistry(after);
      const sig = Array.isArray(parsed) ? linkSignature(parsed) : "";
      if (!out.planned) references.set(spec.name, sig);
      const expected = references.get(spec.name);
      if (expected === undefined) throw new Error(`${spec.name}: run the scenario once without a plan first (the reference state)`);
      const beforeParsed = parseRegistry(c.before);
      const beforeSig = Array.isArray(beforeParsed) ? linkSignature(beforeParsed) : "";
      const allowed = c.cli ? [sig] : spec.retry ? [expected] : [beforeSig, expected];
      const v = checkRegistry({
        before: c.before,
        afterOp: c.afterOp,
        after,
        bak: readOrNull(`${registryPath(w)}.bak`),
        allowed,
        expected: c.cli ? sig : expected,
        // A start that threw is started again by recovery: its throw claims nothing.
        out: { ok: out.ok, killed: out.killed, threw: out.error !== undefined && !spec.start },
        rewroteUnreadable: wroteAfterFailedRead(out, "registry"),
        sdkBefore: c.sdkBefore,
        sdkAfter: sdkIds(w),
        ...(c.memory ? { memory: c.memory } : {}),
        dirNames: list(w.sessionsDir),
        mustHold: [...(c.cli && spec.landed && out.ok ? [{ what: "daemon", holds: spec.landed }] : []), ...c.cliHolds],
        now: Date.now(),
      });
      // The reference itself must be right: a change of behaviour the dry run shares with every run would otherwise pass as "expected".
      const wrong = checkReference({ undisturbed: !out.planned, landed: spec.landed && Array.isArray(parsed) ? spec.landed(parsed) : null });
      return [...v, ...wrong, ...(spec.extra?.(w, c, out) ?? []), ...c.extra];
    },
  };
}

// ---------------------------------------------------------------------------
// The scenarios

/** `checkStemRecorded` over the run's ledger, for a key the operation may have removed. */
function stemRecorded(w: StoreWorld, key: string): string[] {
  return checkStemRecorded({ key, gone: !entries(w).some((e) => e.channelKey === key), ledger: readOrNull(join(w.sessionsDir, "_legacy_stems.json")) });
}

const retiredHolds = (list: SessionEntry[], key: string, sid: string) =>
  list.some((e) => e.channelKey === key && e.sdkSessionId === sid && e.unlinkedAt !== null);

/** A new conversation over a linked one: the old link retired (its own save), then the new one linked (a second save). */
const LINK_NEW = registryScenario({
  name: "link over a linked session",
  key: OWNER,
  op: (s) => s!.setSdkSessionId(OWNER, N1),
  landed: (l) => activeId(l, OWNER) === N1 && retiredHolds(l, OWNER, S1),
});

/** A group's first session over its metadata-only stub: one save, the title kept. */
const LINK_STUB = registryScenario({
  name: "link a stub",
  key: STUB,
  op: (s) => s!.setSdkSessionId(STUB, N2),
  landed: (l) => activeId(l, STUB) === N2 && l.some((e) => e.channelKey === STUB && e.chatTitle === "Book club"),
});

const RETIRE = registryScenario({
  name: "retire",
  key: OWNER,
  op: (s) => s!.retireSdkSessionId(OWNER),
  landed: (l) => activeId(l, OWNER) === "" && retiredHolds(l, OWNER, S1),
});

/** A stub removed outright: its legacy stem recorded in the ledger first. */
const CLEAR_STUB = registryScenario({
  name: "clear a stub",
  key: STUB,
  op: (s) => s!.clearSdkSessionId(STUB),
  landed: (l) => activeId(l, STUB) === undefined,
  extra: (w) => stemRecorded(w, STUB),
});

const REWIND = registryScenario({
  name: "rewind",
  key: OWNER,
  op: (s) => s!.replaceSdkSessionId(OWNER, S1, N1),
  landed: (l) => activeId(l, OWNER) === N1 && retiredHolds(l, OWNER, S1),
});

const SWITCH = registryScenario({
  name: "switch runtime",
  key: OWNER,
  op: (s) => s!.switchRuntimeLink(OWNER, "opencode", 3, "oc-0001"),
  landed: (l) => activeId(l, OWNER) === "oc-0001",
});

/** Per-message bookkeeping: five mutators, each its own save, none a link change. */
const BOOKKEEPING = registryScenario({
  name: "bookkeeping",
  key: OWNER,
  op: (s) => {
    s!.updateStats(OWNER, { costUsd: 0.5, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 100, contextMax: 1000 });
    s!.setChatTitle(GROUP, "Renamed");
    s!.addParticipant(GROUP, "Cy", "u-cy");
    s!.setLastSource(OWNER, "web");
    s!.noteReply(OWNER, 1_700_000_000_000);
  },
  // On the entry the group had when the title landed: a clear from elsewhere may retire it after.
  landed: (l) => l.some((e) => e.channelKey === GROUP && e.chatTitle === "Renamed")
    && l.some((e) => e.channelKey === OWNER && e.unlinkedAt === null && e.lastSource === "web"),
});

const TRANSCRIPT_RECORDS = [1, 2, 3].map((seq) => ({ role: "user", content: `message ${seq}`, channel: "telegram", timestamp: seq * 1000, seq }));

/**
 * A legacy per-channel DM folded into the owner's unified key: the
 * transcript family moved (link, unlink), the old stem recorded in the
 * ledger, the notes re-keyed in one SQLite transaction, then the registry
 * saved. The owner adoption retries it after a restart.
 */
const REKEY = registryScenario({
  name: "re-key",
  key: BOB,
  setup: (w) => {
    const store = newStore(w);
    store.setSdkSessionId(OLD_DM, S3);
    store.setPendingNotes(OLD_DM, ["note a", "note b"]);
    writeFileSync(join(w.sessionsDir, `${transcriptFileStem(OLD_DM)}.jsonl`), TRANSCRIPT_RECORDS.map((r) => JSON.stringify(r)).join("\n") + "\n");
  },
  op: (s) => s!.migrateSessionKey(OLD_DM, BOB),
  retry: (s) => s.migrateSessionKey(OLD_DM, BOB),
  landed: (l) => activeId(l, BOB) === S3,
  extra: (w) => {
    const store = newStore(w, { cleanup: false });
    const seqCounts = new Map<number, number>();
    for (const name of list(w.sessionsDir).filter((n) => n.endsWith(".jsonl"))) {
      const text = readOrNull(join(w.sessionsDir, name)) ?? "";
      for (const line of text.split("\n").filter(Boolean)) {
        try { const seq = (JSON.parse(line) as { seq?: number }).seq; if (seq) seqCounts.set(seq, (seqCounts.get(seq) ?? 0) + 1); } catch { /* not a record */ }
      }
    }
    return checkRekey({
      notes: store.getPendingNotes(BOB),
      expectedNotes: ["note a", "note b"],
      oldNotes: store.getPendingNotes(OLD_DM),
      seqCounts,
      expectedSeqs: TRANSCRIPT_RECORDS.map((r) => r.seq),
      readable: store.get(BOB).messages.length,
    });
  },
});

/** An expired entry holding `sid`, as the fixture adds it by hand (X1's SDK file is the fixture's). */
function addExpired(w: StoreWorld, sid = X1): void {
  const path = registryPath(w);
  const data = JSON.parse(readFileSync(path, "utf-8")) as { version: number; sessions: SessionEntry[] };
  const past = Date.now() - 31 * 86_400_000;
  data.sessions.push({ sdkSessionId: sid, channelKey: EXPIRED, createdAt: past, lastActiveAt: past, unlinkedAt: past, expiresAt: past + 86_400_000 } as SessionEntry);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

/** A start that finds an expired entry: its SDK file deleted, its stem recorded, the entry forgotten. */
const CLEANUP = registryScenario({
  name: "expiry cleanup at start",
  key: EXPIRED,
  start: true,
  setup: addExpired,
  op: (_s, w) => { newStore(w); },
  extra: (w, c, out) => [
    ...checkCleanup({
      registryUnreadable: readFailed(out, "registry"),
      sdkBefore: c.sdkBefore,
      sdkAfter: sdkIds(w),
      expiredId: X1,
      expiredNamed: entries(w).some((e) => e.sdkSessionId === X1),
    }),
    ...stemRecorded(w, EXPIRED),
  ],
});

/** A start that finds an expired entry naming the group's live session: the entry goes, the file stays. */
const CLEANUP_SHARED = registryScenario({
  name: "expiry cleanup of a shared id",
  key: EXPIRED,
  start: true,
  setup: (w) => addExpired(w, S2),
  op: (_s, w) => { newStore(w); },
  extra: (w) => stemRecorded(w, EXPIRED),
});

/** Hand-added entries (the store makes them only through runtime switches), with an SDK file for each Claude id. */
function addEntries(w: StoreWorld, added: SessionEntry[], files: string[]): void {
  const path = registryPath(w);
  const data = JSON.parse(readFileSync(path, "utf-8")) as { version: number; sessions: SessionEntry[] };
  data.sessions.push(...added);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  for (const sid of files) writeFileSync(sdkFile(w, sid), `{"type":"user","sessionId":"${sid}"}\n`);
}

const liveEntry = (key: string, sid: string, extra: Partial<SessionEntry> = {}): SessionEntry => {
  const now = Date.now();
  return { sdkSessionId: sid, channelKey: key, createdAt: now, lastActiveAt: now, unlinkedAt: null, expiresAt: null, ...extra } as SessionEntry;
};

/** A key with an OpenCode session parked beside its Claude link, retired: the parked link stays with the key's new stub. */
const RETIRE_PARKED = registryScenario({
  name: "retire with a parked link",
  key: CAROL,
  setup: (w) => addEntries(w, [liveEntry(CAROL, S4, { parked: { opencode: { id: "oc-p1", seenSeq: 3 } } } as Partial<SessionEntry>)], [S4]),
  op: (s) => s!.retireSdkSessionId(CAROL),
  landed: (l) => activeId(l, CAROL) === "" && retiredHolds(l, CAROL, S4)
    && l.some((e) => e.channelKey === CAROL && e.unlinkedAt === null && JSON.stringify(e.parked) === JSON.stringify({ opencode: { id: "oc-p1", seenSeq: 3 } })),
});

/** A start that finds an expired entry naming a Claude session another key holds parked: the entry goes, the file stays. */
const CLEANUP_PARKED = registryScenario({
  name: "expiry cleanup of a parked id",
  key: EXPIRED,
  start: true,
  setup: (w) => {
    addEntries(w, [liveEntry(DANA, "oc-live", { runtime: "opencode", parked: { claude: { id: S7, seenSeq: 1 } } } as Partial<SessionEntry>)], [S7]);
    addExpired(w, S7);
  },
  op: (_s, w) => { newStore(w); },
  extra: (w) => stemRecorded(w, EXPIRED),
});

/** A start that finds `_sessions.json` empty (a crash right after a write) and a good `.bak`. */
const RECOVER_BAK = registryScenario({
  name: "recovery from .bak",
  key: OWNER,
  start: true,
  setup: (w) => { writeFileSync(registryPath(w), ""); },
  op: (_s, w) => { newStore(w); },
  retry: () => {},
});

/** A start that finds no `.bak` beside a registry with links. */
const SEED_BAK = registryScenario({
  name: "seed .bak at start",
  key: OWNER,
  start: true,
  setup: (w) => { rmSync(`${registryPath(w)}.bak`); },
  op: (_s, w) => { newStore(w); },
  extra: (w) => checkSeed({ holdsLinks: entries(w).some((e) => !!e.sdkSessionId), bak: readOrNull(`${registryPath(w)}.bak`) }),
});

export const REGISTRY_SCENARIOS = { LINK_NEW, LINK_STUB, RETIRE, RETIRE_PARKED, CLEAR_STUB, REWIND, SWITCH, BOOKKEEPING, REKEY, CLEANUP, CLEANUP_SHARED, CLEANUP_PARKED, RECOVER_BAK, SEED_BAK };

/** The registry's locks: another process placed inside one would wait there. */
export function registryLocks(w: StoreWorld): string[] {
  return [`${registryPath(w)}.lock`, join(w.sessionsDir, "_legacy_stems.json.lock"), join(w.sessionsDir, "_transcripts.lock")];
}

/**
 * `tomo config sessions` clearing the group while the daemon runs: a CLI
 * process whose store starts (sweep, `.bak` seed, expiry cleanup), then
 * unlinks the group's session.
 */
export const CLI_CLEAR_GROUP = {
  actor: "cli",
  run: (c: RegCtx, w: StoreWorld): void => {
    c.cli = true;
    newStore(w).clearSdkSessionId(GROUP);
    // A message from the group may make it a fresh stub after; S2 itself stays retired.
    c.cliHolds.push({ what: "cli", holds: (l) => retiredHolds(l, GROUP, S2) && activeId(l, GROUP) !== S2 });
  },
};
