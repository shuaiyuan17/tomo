import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { selectOldestStretch, renderEventForSummary } from "../src/lcm/force-compact.js";
import { globalFreshTailStartIdx, localDateTag } from "../src/lcm/blocks.js";
import { estimateTokens } from "../src/lcm/stats.js";

/**
 * Property test of the stretch a forced compaction summarizes
 * (`selectOldestStretch`), over generated transcripts: user turns, assistant
 * replies split across records of one message, tool rounds, summary blocks,
 * SDK compact boundaries, abandoned branches interleaved in the file, and day
 * changes. Checked against an active chain this file computes itself
 * (docs/turn-dispatch-invariants.md, FC1–FC6).
 *
 * Reproducible: fixed seed (FC_SEED), FC_RUNS runs.
 */

const SEED = Number(process.env.FC_SEED ?? 20261223);
const RUNS = Number(process.env.FC_RUNS ?? 400);

interface Rec {
  type: string;
  uuid: string;
  parentUuid: string | null;
  timestamp: string;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  blockTag?: string;
  subtype?: string;
  message?: { role?: string; content?: unknown; id?: string };
  [k: string]: unknown;
}

/** One unit of conversation the generator lays down on the chain. */
type Piece =
  | { kind: "user"; chars: number }
  | { kind: "reply"; parts: number; chars: number }
  | { kind: "tool"; results: number; chars: number }
  | { kind: "summary"; sameDay: boolean }
  | { kind: "boundary" }
  | { kind: "branch"; len: number }
  | { kind: "nextDay" }
  | { kind: "later"; minutes: number };

const pieceArb: fc.Arbitrary<Piece> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("user" as const), chars: fc.integer({ min: 0, max: 3000 }) }), weight: 6 },
  { arbitrary: fc.record({ kind: fc.constant("reply" as const), parts: fc.integer({ min: 1, max: 3 }), chars: fc.integer({ min: 1, max: 3000 }) }), weight: 6 },
  { arbitrary: fc.record({ kind: fc.constant("tool" as const), results: fc.integer({ min: 1, max: 2 }), chars: fc.integer({ min: 1, max: 6000 }) }), weight: 4 },
  { arbitrary: fc.record({ kind: fc.constant("summary" as const), sameDay: fc.boolean() }), weight: 1 },
  { arbitrary: fc.constant<Piece>({ kind: "boundary" }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("branch" as const), len: fc.integer({ min: 1, max: 3 }) }), weight: 1 },
  { arbitrary: fc.constant<Piece>({ kind: "nextDay" }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("later" as const), minutes: fc.integer({ min: 1, max: 120 }) }), weight: 2 },
);

/** Lay the pieces down as a transcript, oldest first; abandoned branches go into the file between chain records. */
function build(pieces: Piece[]): Rec[] {
  const out: Rec[] = [];
  let n = 0;
  let msg = 0;
  let parent: string | null = null;
  // Local time, day 2 of November at 09:00: day changes stay local whatever the timezone.
  let day = 2;
  let minute = 9 * 60;
  const stamp = () => {
    minute += 1;
    if (minute >= 17 * 60) { day += 1; minute = 9 * 60; }
    return new Date(2026, 10, day, Math.floor(minute / 60), minute % 60).toISOString();
  };
  const text = (chars: number) => "x".repeat(chars);
  const push = (r: Pick<Rec, "type" | "isCompactSummary" | "blockTag" | "subtype" | "message">, opts: { parent?: string | null; onChain?: boolean } = {}): Rec => {
    const rec: Rec = { ...r, uuid: `u${n++}`, parentUuid: opts.parent === undefined ? parent : opts.parent, timestamp: stamp() };
    out.push(rec);
    if (opts.onChain !== false) parent = rec.uuid;
    return rec;
  };
  for (const p of pieces) {
    switch (p.kind) {
      case "user": push({ type: "user", message: { role: "user", content: `ask ${text(p.chars)}` } }); break;
      case "reply": {
        const id = `msg${msg++}`;
        for (let i = 0; i < p.parts; i++) push({ type: "assistant", message: { role: "assistant", id, content: [{ type: "text", text: `part${i} ${text(p.chars)}` }] } });
        break;
      }
      case "tool": {
        const id = `msg${msg++}`;
        const ids = Array.from({ length: p.results }, (_, i) => `toolu_${msg}_${i}`);
        // One call per record of the message, then their results, the way the CLI writes a parallel tool round.
        for (const t of ids) push({ type: "assistant", message: { role: "assistant", id, content: [{ type: "tool_use", id: t, name: "Bash", input: { command: "ls" } }] } });
        for (const t of ids) push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: t, content: text(p.chars) }] } });
        break;
      }
      case "summary": {
        const tag = p.sameDay ? `daily ${localDateTag(new Date(2026, 10, day, 12))}` : "daily 2026-10-01";
        push({ type: "user", isCompactSummary: true, blockTag: tag, message: { role: "user", content: `<summary>earlier ${tag}</summary>` } });
        break;
      }
      case "boundary": push({ type: "system", subtype: "compact_boundary" }, { parent: null }); break;
      case "branch": {
        // An abandoned branch off the current chain record: in the file, never on the chain.
        let at: string | null = parent;
        for (let i = 0; i < p.len; i++) {
          const r = push({ type: i % 2 ? "assistant" : "user", message: { role: i % 2 ? "assistant" : "user", content: `abandoned ${i}` } }, { parent: at, onChain: false });
          at = r.uuid;
        }
        break;
      }
      case "nextDay": day += 1; minute = 9 * 60; break;
      case "later": minute = Math.min(minute + p.minutes, 17 * 60 - 2); break;
    }
  }
  return out;
}

/** The chain the CLI loads, computed independently: parent links back from the newest record, cut at a compact boundary. */
function chainOf(events: Rec[]): Rec[] {
  const byUuid = new Map(events.map((e) => [e.uuid, e]));
  let leaf: Rec | undefined;
  for (const e of events) if ((e.type === "user" || e.type === "assistant") && e.isSidechain !== true) leaf = e;
  const chain: Rec[] = [];
  for (let e = leaf; e; e = e.parentUuid ? byUuid.get(e.parentUuid) : undefined) {
    if (e.type === "system" && e.subtype === "compact_boundary") break;
    chain.push(e);
  }
  return chain.reverse();
}

const isConv = (e: Rec | undefined) => !!e && (e.type === "user" || e.type === "assistant");
const isRaw = (e: Rec | undefined) => isConv(e) && !e!.isCompactSummary;
const isToolResult = (e: Rec | undefined) => !!e && e.type === "user" && Array.isArray(e.message?.content)
  && (e.message!.content as Array<{ type?: string }>).some((b) => b.type === "tool_result");
const dayOf = (e: Rec) => localDateTag(new Date(e.timestamp));

/** Cutting after chain position `i` orphans a tool result or splits an assistant message. */
function badCutAfter(chain: Rec[], i: number): boolean {
  const next = chain.slice(i + 1).find(isRaw);
  if (isToolResult(next)) return true;
  const id = chain[i]!.message?.id;
  return !!next && next.type === "assistant" && !!id && next.message?.id === id;
}

function check(events: Rec[], freshTail: number, maxInputTokens: number): void {
  const s = selectOldestStretch(events as never, { freshTail, maxInputTokens });
  if (s === null) return;
  const chain = chainOf(events);
  const tailStart = globalFreshTailStartIdx(chain as never, freshTail);
  const first = chain.findIndex((e) => e.uuid === s.firstUuid);
  const last = chain.findIndex((e) => e.uuid === s.lastUuid);

  // FC1: the run is on the active chain, past the newest compact boundary.
  expect(first, "first record on the chain").toBeGreaterThanOrEqual(0);
  expect(last, "last record on the chain").toBeGreaterThanOrEqual(first);
  const run = chain.slice(first, last + 1).filter(isConv);
  expect(run).toHaveLength(s.events);

  // FC2: raw records only, wholly before the fresh tail.
  expect(run.every((e) => !e.isCompactSummary), "no summary block inside the run").toBe(true);
  expect(last).toBeLessThan(tailStart);

  // FC3: contiguous in the file too: every chain record in the span is the run's.
  const pos = (e: Rec) => events.indexOf(e);
  const inRun = new Set(run);
  const onChain = new Set(chain);
  for (const e of events.slice(pos(chain[first]!), pos(chain[last]!) + 1)) {
    if (onChain.has(e) && isConv(e)) expect(inRun.has(e), `${e.uuid} on the chain inside the span`).toBe(true);
  }

  // FC4: it opens a turn and the cut after it is clean: no orphaned tool
  // result, no assistant message split across the rewrite.
  const startRec = chain[first]!;
  expect(isToolResult(startRec), "starts with a tool result").toBe(false);
  const prevRaw = chain.slice(0, first).reverse().find(isRaw);
  if (startRec.type === "assistant" && startRec.message?.id) expect(prevRaw?.message?.id, "starts mid-message").not.toBe(startRec.message.id);
  expect(badCutAfter(chain, last), "the cut after the run orphans or splits").toBe(false);

  // FC5: one day within the budget (the first record always fits), or else
  // one unit that cannot be cut anywhere inside: the budget and the day are
  // soft only for a tool round or split message that would otherwise orphan.
  const tokens = run.map((e) => estimateTokens(renderEventForSummary(e as never)));
  const total = tokens.reduce((a, b) => a + b, 0);
  const oneDay = run.every((e) => dayOf(e) === dayOf(startRec));
  const fits = run.length === 1 || total <= maxInputTokens;
  if (!(oneDay && fits)) {
    for (let k = 0; k < run.length - 1; k++) expect(badCutAfter(chain, chain.indexOf(run[k]!)), `clean cut inside an over-budget or cross-day run at ${k}`).toBe(true);
  }

  // FC6: "whole day" only when nothing of that day stays outside the run on the chain.
  if (s.label.startsWith("whole day")) {
    const day = dayOf(startRec);
    expect(chain.filter((e) => isRaw(e) && dayOf(e) === day && !inRun.has(e)).map((e) => e.uuid)).toEqual([]);
  }
}

describe("the oldest stretch a forced compaction summarizes", () => {
  it("is a contiguous raw run of the active chain before the fresh tail, cut cleanly, within the soft budget [FC1–FC6]", () => {
    fc.assert(
      fc.property(
        fc.array(pieceArb, { minLength: 1, maxLength: 60 }),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom(50, 400, 2_000, 150_000),
        (pieces, freshTail, maxInputTokens) => { check(build(pieces), freshTail, maxInputTokens); },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it("is found in a long transcript of tool rounds when its turns fit, and is the oldest turn", () => {
    const events = build([
      { kind: "user", chars: 10 }, { kind: "tool", results: 2, chars: 10 }, { kind: "reply", parts: 2, chars: 10 },
      { kind: "user", chars: 10 }, { kind: "reply", parts: 1, chars: 10 },
      { kind: "nextDay" }, { kind: "user", chars: 10 }, { kind: "reply", parts: 1, chars: 10 },
      { kind: "user", chars: 10 }, { kind: "reply", parts: 1, chars: 10 },
    ]);
    const s = selectOldestStretch(events as never, { freshTail: 2, maxInputTokens: 150_000 })!;
    expect(s.firstUuid).toBe("u0");
    expect(s.events).toBe(9);
    expect(s.label).toMatch(/^whole day /);
  });
});
