/**
 * The checker of the transcript-rewrite harness: what one run left on disk,
 * compared with what was there and what was appended meanwhile, as stable
 * violation codes (`docs/transcript-rewrite-invariants.md` lists them). Pure:
 * it reads only the facts the harness collected, so its own tests feed it
 * hand-made traces.
 */

export type RewriteMode = "compact" | "prune" | "relink" | "cap" | "repair";

export interface RewriteFacts {
  mode: RewriteMode;
  /** Other rewriters that ran on the file meanwhile: their own changes are allowed too. */
  others?: RewriteMode[];
  /** Several rewrites in one operation that clears the reload trigger itself: no trigger or outcome checks. */
  compound?: boolean;
  /** The session file before the operation. */
  original: string;
  /** Complete lines (no newline) another writer appended while the operation ran, in order. */
  appended: string[];
  /** A line another writer left unfinished at the end of the file, if one did. */
  partialLeft?: string;
  /** Right after the operation, before any recovery. */
  afterOp: {
    session: string | null;
    triggered: boolean;
    outcome: "ok" | "refused" | "threw" | "killed";
    /** The operation's own rename over the session file completed. */
    published: boolean;
    /** A staging file is in the SDK dir right after the operation returned. */
    tmpLeft?: boolean;
  };
  /** After recovery (the next resume, the sweeps, a rerun). */
  final: {
    session: string | null;
    archive: string;
    /** File names left in the SDK project dir, the projects dir and Tomo's sessions dir. */
    files: { sdk: string[]; projects: string[]; sessions: string[] };
    /** The uuids the SDK's own loader resumes from, oldest first; null when not loaded. */
    chain: string[] | null;
  };
  /** Records the operation means to take out of the session (a compact's range); empty for the others. */
  range: ReadonlySet<string>;
  /** A compact's block tag. */
  tag?: string;
  /** The operation's contract says it never throws (the repair and relink before a resume, the usage cap). */
  neverThrows?: boolean;
}

interface Line {
  text: string;
  rec?: Record<string, unknown>;
  key?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseLine(text: string): Line {
  try {
    const v: unknown = JSON.parse(text);
    if (!isObj(v)) return { text };
    return { text, rec: v, key: keyOf(v) };
  } catch {
    return { text };
  }
}

/** A record's identity: its uuid, else type and timestamp (every fixture record without a uuid has its own timestamp). */
function keyOf(r: Record<string, unknown>): string {
  if (typeof r.uuid === "string") return r.uuid;
  return `${String(r.type)}@${String(r.timestamp)}`;
}

/** Complete lines and the unfinished tail. */
function splitFile(text: string): { lines: Line[]; tail: string } {
  const parts = text.split("\n");
  const tail = parts.pop() ?? "";
  return { lines: parts.filter((p) => p !== "").map(parseLine), tail };
}

const textBlocks = (r: Record<string, unknown>): string[] => {
  const m = r.message;
  if (!isObj(m)) return [];
  const c = m.content;
  if (typeof c === "string") return [c];
  if (!Array.isArray(c)) return [];
  return c.filter((b): b is Record<string, unknown> => isObj(b) && b.type === "text").map((b) => String(b.text));
};

const blockIds = (r: Record<string, unknown>): string[] => {
  const m = r.message;
  if (!isObj(m) || !Array.isArray(m.content)) return [];
  return m.content.filter(isObj).flatMap((b) =>
    b.type === "tool_use" ? [`use:${String(b.id)}:${String(b.name)}`] : b.type === "tool_result" ? [`result:${String(b.tool_use_id)}`] : []);
};

/** Fields a rewrite of these modes may change on a record it keeps. */
function allowedChange(modes: ReadonlySet<RewriteMode>, field: string): boolean {
  if (field === "parentUuid") return true; // checked on its own (reparented:)
  if (field === "message") return true; // checked through its parts
  if (modes.has("prune") && field === "toolUseResult") return true;
  if (modes.has("cap") && field === "tomoUsageCapped") return true;
  return false;
}

/** Stable codes for every way `facts` breaks the invariants; empty when it holds them all. */
export function checkRewrite(facts: RewriteFacts): string[] {
  const out = new Set<string>();
  const add = (code: string) => out.add(code);
  const modes = new Set<RewriteMode>([facts.mode, ...(facts.others ?? [])]);

  if (facts.final.session === null) {
    add("missing-session");
    return [...out];
  }
  const final = splitFile(facts.final.session);
  if (final.tail !== "" && final.tail !== facts.partialLeft && !(facts.partialLeft ?? "").startsWith(final.tail)) add("torn-session");

  if (facts.partialLeft !== undefined && !facts.final.session.includes(facts.partialLeft)) add("lost-partial");
  const before = [...splitFile(facts.original).lines, ...facts.appended.map(parseLine)];
  const archive = splitFile(facts.final.archive).lines;

  // Where each record now is.
  const positions = new Map<string, number[]>();
  final.lines.forEach((l, i) => {
    if (l.key === undefined) return;
    const list = positions.get(l.key) ?? [];
    list.push(i);
    positions.set(l.key, list);
  });
  const archived = new Map<string, number>();
  // Each archived record as its JSON text without the marks, by key: a prune's stub is kept only if its original is here exactly.
  const archivedAs = new Map<string, string[]>();
  // An older archive's pre-prune whole-file snapshot copies records as they were, unmarked (as their JSON text, by key).
  const snapshot = new Map<string, string[]>();
  for (const l of archive) {
    if (l.rec && l.rec._archived !== true && l.rec._superseded !== true && l.key !== undefined) snapshot.set(l.key, [...(snapshot.get(l.key) ?? []), JSON.stringify(l.rec)]);
    if (l.rec?._archived !== true) continue;
    const event: Record<string, unknown> = { ...l.rec };
    for (const mark of ["_archived", "_archivedAt", "_originalIdx"]) delete event[mark];
    const k = keyOf(event);
    archived.set(k, (archived.get(k) ?? 0) + 1);
    archivedAs.set(k, [...(archivedAs.get(k) ?? []), JSON.stringify(event)]);
  }
  const finalByKey = new Map<string, Record<string, unknown>>();
  for (const l of final.lines) if (l.key !== undefined && l.rec) finalByKey.set(l.key, l.rec);
  const summaries = final.lines.filter((l) => l.rec?.isCompactSummary === true && (facts.tag === undefined || l.rec.blockTag === facts.tag));
  const summaryUuids = new Set(final.lines.filter((l) => l.rec?.isCompactSummary === true).map((l) => String(l.rec!.uuid)));
  const hasBlock = summaries.length > 0;
  if (facts.mode === "compact" && facts.tag !== undefined && summaries.length > 1) add("summary-dup");

  const beforeKeys = new Set(before.flatMap((l) => (l.key === undefined ? [] : [l.key])));
  for (const l of before) {
    if (l.key === undefined) continue;
    const at = positions.get(l.key) ?? [];
    const inArchive = archived.get(l.key) ?? 0;
    // A compact's dedupe counts a snapshot copy as archived, by uuid only; nothing else removes a record.
    const inSnapshot = modes.has("compact") && typeof l.rec?.uuid === "string" && snapshot.has(l.key);
    if (at.length === 0 && inArchive === 0 && !inSnapshot) add(`lost:${l.key}`);
    if (at.length > 1) add(`dup:${l.key}`);
    if (inArchive > 1) add(`archived-twice:${l.key}`);
    if (facts.mode === "compact" && hasBlock && facts.range.has(l.key) && at.length > 0) add(`stale:${l.key}`);
    const now = finalByKey.get(l.key);
    if (now && l.rec) {
      for (const f of new Set([...Object.keys(l.rec), ...Object.keys(now)])) {
        if (allowedChange(modes, f)) continue;
        if (JSON.stringify(l.rec[f]) !== JSON.stringify(now[f])) add(`altered:${l.key}:${f}`);
      }
      const mWas = isObj(l.rec.message) ? l.rec.message : {};
      const mNow = isObj(now.message) ? now.message : {};
      for (const f of new Set([...Object.keys(mWas), ...Object.keys(mNow)])) {
        if (f === "content" || (f === "usage" && modes.has("cap"))) continue;
        if (JSON.stringify(mWas[f]) !== JSON.stringify(mNow[f])) add(`altered:${l.key}:message.${f}`);
      }
      const contentChanged = JSON.stringify(mWas.content) !== JSON.stringify(mNow.content);
      if (!modes.has("prune") && !modes.has("repair")) {
        if (contentChanged) add(`altered:${l.key}:content`);
      } else {
        // Content a prune or a repair may change: its text only by their own stubs and fills, its tool blocks never.
        const was = textBlocks(l.rec);
        const is = textBlocks(now);
        const textOk = JSON.stringify(was) === JSON.stringify(is)
          || (modes.has("prune") && is.every((t, i) => t === was[i] || t.startsWith("[pruned")))
          || (modes.has("repair") && was.some((t) => t === ""));
        if (!textOk) add(`altered:${l.key}:text`);
        if (JSON.stringify(blockIds(l.rec)) !== JSON.stringify(blockIds(now))) add(`altered:${l.key}:blocks`);
      }
      // What a prune stubbed is in the archive, as it was before the stub.
      const stubbed = modes.has("prune") && (contentChanged || JSON.stringify(l.rec.toolUseResult) !== JSON.stringify(now.toolUseResult));
      if (stubbed && !modes.has("repair") && !(archivedAs.get(l.key) ?? []).includes(JSON.stringify(l.rec))) add(`pruned-unkept:${l.key}`);
      const pWas = l.rec.parentUuid;
      const pNow = now.parentUuid;
      if (pWas !== pNow && !(typeof pNow === "string" && summaryUuids.has(pNow))) add(`reparented:${l.key}`);
      if (typeof pNow === "string" && !finalByKey.has(pNow) && beforeKeys.has(pNow)) add(`dangling:${l.key}`);
    }
  }

  // Unparseable lines: every one still in the session, byte for byte, between the same kept neighbours.
  const rawFinal = new Map<string, number>();
  for (const l of final.lines) if (!l.rec) rawFinal.set(l.text, (rawFinal.get(l.text) ?? 0) + 1);
  const rawSeen = new Map<string, number>();
  let rawN = 0;
  for (const [i, l] of before.entries()) {
    if (l.rec) continue;
    const n = (rawSeen.get(l.text) ?? 0) + 1;
    rawSeen.set(l.text, n);
    const tag = rawN++;
    if ((rawFinal.get(l.text) ?? 0) < n) { add(`lost-raw:${tag}`); continue; }
    const at = final.lines.findIndex((f) => f.text === l.text);
    const prev = before.slice(0, i).reverse().find((b) => b.key !== undefined && positions.has(b.key));
    const next = before.slice(i + 1).find((b) => b.key !== undefined && positions.has(b.key));
    const prevAt = prev?.key === undefined ? -1 : positions.get(prev.key)![0]!;
    const nextAt = next?.key === undefined ? Infinity : positions.get(next.key)![0]!;
    if (!(prevAt < at && at < nextAt)) add(`raw-moved:${tag}`);
  }

  // A rebuilt block: the one it replaced is archived as superseded.
  const blocksIn = (text: string | null) => splitFile(text ?? "").lines
    .filter((l) => l.rec?.isCompactSummary === true && typeof l.rec.blockTag === "string" && typeof l.rec.uuid === "string")
    .map((l) => ({ tag: String(l.rec!.blockTag), uuid: String(l.rec!.uuid) }));
  const finalBlocks = blocksIn(facts.final.session);
  const supersededUuids = new Set(archive.filter((l) => l.rec?._superseded === true).map((l) => String(l.rec!.supersededUuid)));
  for (const b of [...blocksIn(facts.original), ...blocksIn(facts.afterOp.session)]) {
    const replaced = !finalBlocks.some((f) => f.uuid === b.uuid) && finalBlocks.some((f) => f.tag === b.tag);
    if (replaced && !supersededUuids.has(b.uuid)) add("no-superseded");
  }

  // Order of what was kept.
  const kept = before.filter((l) => l.key !== undefined && positions.has(l.key));
  for (let i = 1; i < kept.length; i++) {
    const a = kept[i - 1]!.key!;
    const b = kept[i]!.key!;
    if (positions.get(a)![0]! > positions.get(b)![0]!) add(`order:${a}:${b}`);
  }

  // What the SDK resumes from.
  if (facts.final.chain !== null) {
    const chain = new Set(facts.final.chain);
    const leaf = [...final.lines].reverse().find((l) => (l.rec?.type === "user" || l.rec?.type === "assistant") && l.rec.isSidechain !== true);
    if (leaf?.key !== undefined && facts.final.chain.at(-1) !== leaf.key) add("chain-leaf");
    if (facts.mode === "compact" && hasBlock && !summaries.some((s) => chain.has(String(s.rec!.uuid)))) add("chain-summary");
  }

  // Leftovers a later step could mistake or that nobody removes.
  for (const name of facts.final.files.sdk) if (/\.tmp$/.test(name)) add("orphan-tmp");
  for (const name of facts.final.files.projects) if (/-lcm-verify-/.test(name)) add("orphan-verify");
  for (const name of facts.final.files.sessions) if (/\.rotate-tmp\.|\.tmp$/.test(name)) add("orphan-tmp");

  // A process that lived removes its own staging file; only a dead one leaves it for the sweep.
  if (facts.afterOp.tmpLeft && facts.afterOp.outcome !== "killed") add("tmp-left");

  // What the operation said, and whether the live session is told to reload.
  const { published, outcome, triggered } = facts.afterOp;
  if (facts.neverThrows && outcome === "threw") add("threw");
  if (facts.compound) return [...out].sort();
  if ((facts.mode === "compact" || facts.mode === "prune") && published && !triggered) add("no-trigger");
  if (outcome === "ok" && facts.mode === "compact" && !published) add("false-ok");
  if ((outcome === "refused" || outcome === "threw") && published) add("false-fail");

  return [...out].sort();
}

export interface RotationFacts {
  /** The active transcript before the rotation. */
  original: string;
  /** Complete lines appended meanwhile, in order. */
  appended: string[];
  partialLeft?: string;
  final: {
    active: string | null;
    /** Month archive contents by month (`YYYY-MM`). */
    archives: Record<string, string>;
    files: string[];
  };
  /** The month the clock is in: records of earlier months belong in archives. */
  currentMonth: string;
  /** The month at the recovery's rotation, two hours on: the next one, when the run started in a month's last hours. */
  recoveryMonth: string;
}

/** Stable codes for every way a transcript rotation broke its invariants. */
export function checkRotation(facts: RotationFacts): string[] {
  const out = new Set<string>();
  const add = (c: string) => out.add(c);
  if (facts.final.active === null) return ["missing-transcript"];
  const active = splitFile(facts.final.active);
  if (active.tail !== "" && active.tail !== facts.partialLeft && !(facts.partialLeft ?? "").startsWith(active.tail)) add("torn-transcript");
  if (facts.partialLeft !== undefined && !facts.final.active.includes(facts.partialLeft)) add("lost-partial");
  const where = new Map<number, string[]>();
  const note = (seq: number, file: string) => where.set(seq, [...(where.get(seq) ?? []), file]);
  const seqsOf = (lines: Line[]) => lines.flatMap((l) => (typeof l.rec?.seq === "number" ? [l.rec.seq] : []));
  for (const s of seqsOf(active.lines)) note(s, "active");
  for (const [month, text] of Object.entries(facts.final.archives)) for (const s of seqsOf(splitFile(text).lines)) note(s, month);
  const before = [...splitFile(facts.original).lines, ...facts.appended.map(parseLine)];
  for (const l of before) {
    if (!l.rec || typeof l.rec.seq !== "number") continue;
    const seq = l.rec.seq;
    const files = where.get(seq) ?? [];
    if (files.length === 0) add(`lost:${seq}`);
    if (files.length > 1) add(`dup:${seq}`);
    const month = new Date(Number(l.rec.timestamp)).toISOString().slice(0, 7);
    // A month that ended before the recovery may be archived by it, or still wait for the next rotation.
    const homes = month < facts.currentMonth ? [month] : month < facts.recoveryMonth ? [month, "active"] : ["active"];
    if (files.length > 0 && !files.some((f) => homes.includes(f))) add(`misfiled:${seq}`);
  }
  const rawActive = active.lines.filter((l) => !l.rec).map((l) => l.text);
  before.filter((l) => !l.rec).forEach((l, n) => { if (!rawActive.includes(l.text)) add(`lost-raw:${n}`); });
  const ordered = (lines: Line[], file: string) => {
    const seqs = seqsOf(lines);
    for (let i = 1; i < seqs.length; i++) if (seqs[i]! <= seqs[i - 1]!) add(`order:${file}`);
  };
  ordered(active.lines, "active");
  for (const [month, text] of Object.entries(facts.final.archives)) ordered(splitFile(text).lines, month);
  for (const name of facts.final.files) {
    if (/\.rotate-tmp\./.test(name)) add("orphan-tmp");
    if (/\.rotate-lock$/.test(name)) add("lock-left");
  }
  return [...out].sort();
}
