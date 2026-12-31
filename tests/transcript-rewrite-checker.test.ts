import { describe, expect, it } from "vitest";
import { checkRewrite, checkRotation, type RewriteFacts, type RotationFacts } from "./helpers/rewrite-checker.js";

/**
 * The transcript-rewrite checker on hand-made traces, both ways: a trace that
 * breaks one invariant gets exactly its code, the same trace intact gets
 * none. The harness's own runs only ever show what the code does; these show
 * the checker would see it if the code did otherwise.
 */

const rec = (uuid: string, parent: string | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", uuid, parentUuid: parent, timestamp: `t-${uuid}`, message: { role: "user", content: [{ type: "text", text: `text ${uuid}` }] }, ...extra });
const summary = (uuid: string, parent: string | null) =>
  JSON.stringify({ type: "user", uuid, parentUuid: parent, isCompactSummary: true, blockTag: "daily D1", timestamp: "t-s", message: { role: "user", content: "[Summary]" } });
const archived = (line: string) => JSON.stringify({ _archived: true, _archivedAt: "now", _originalIdx: 0, ...JSON.parse(line) as object });
const lines = (...l: string[]) => `${l.join("\n")}\n`;

const A = rec("a", null);
const B = rec("b", "a");
const RAW = "{\"broken";
const C = rec("c", "b");
const D = rec("d", "c");
const ORIGINAL = lines(A, B, RAW, C, D);

/** A compact of a..b: block S, the raw line carried after it, c re-pointed at S. */
function goodCompact(): RewriteFacts {
  const s = summary("s", null);
  return {
    mode: "compact",
    original: ORIGINAL,
    appended: [],
    afterOp: { session: "", triggered: true, outcome: "ok", published: true },
    final: {
      session: lines(s, RAW, rec("c", "s"), D),
      archive: lines(archived(A), archived(B)),
      files: { sdk: ["x.jsonl"], projects: ["p"], sessions: [] },
      chain: ["s", "c", "d"],
    },
    range: new Set(["a", "b"]),
    tag: "daily D1",
  };
}

function withFinal(f: RewriteFacts, final: Partial<RewriteFacts["final"]>): RewriteFacts {
  return { ...f, final: { ...f.final, ...final } };
}

describe("checkRewrite", () => {
  it("passes an intact compact, and an untouched file", () => {
    expect(checkRewrite(goodCompact())).toEqual([]);
    const untouched = withFinal(goodCompact(), { session: ORIGINAL, archive: "", chain: ["a", "b", "c", "d"] });
    expect(checkRewrite({ ...untouched, afterOp: { ...untouched.afterOp, published: false, outcome: "refused" } })).toEqual([]);
  });

  it("names a record in neither the session nor the archive", () => {
    expect(checkRewrite(withFinal(goodCompact(), { archive: lines(archived(A)) }))).toEqual(["lost:b"]);
  });

  it("counts a record a pre-prune snapshot copied as archived", () => {
    expect(checkRewrite(withFinal(goodCompact(), { archive: lines("# pre-prune snapshot", A, B) }))).toEqual([]);
  });

  it("names an unparseable line that is gone, changed or moved past a kept neighbour", () => {
    const s = summary("s", null);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, rec("c", "s"), D) }))).toEqual(["lost-raw:0"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, "{\"broken\"", rec("c", "s"), D) }))).toEqual(["lost-raw:0"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, rec("c", "s"), RAW, D) }))).toEqual(["raw-moved:0"]);
  });

  it("names a duplicate, a record archived twice, kept records out of order", () => {
    const s = summary("s", null);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, RAW, rec("c", "s"), D, D) }))).toEqual(["dup:d"]);
    expect(checkRewrite(withFinal(goodCompact(), { archive: lines(archived(A), archived(B), archived(B)) }))).toEqual(["archived-twice:b"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, RAW, D, rec("c", "s")), chain: ["s", "c"] }))).toEqual(["order:c:d"]);
  });

  it("names a removed record still in the session beside its block, and two blocks of one tag", () => {
    const s = summary("s", null);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, B, RAW, rec("c", "s"), D) }))).toEqual(["dangling:b", "stale:b"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, summary("s2", "s"), RAW, rec("c", "s"), D) }))).toEqual(["summary-dup"]);
  });

  it("names a kept record whose fields, text or parent changed", () => {
    const s = summary("s", null);
    const marked = (extra: Record<string, unknown>) => withFinal({ ...goodCompact(), original: lines(A, B, RAW, C, rec("d", "c", { promptId: "p" })) }, { session: lines(s, RAW, rec("c", "s"), rec("d", "c", extra)) });
    expect(checkRewrite(marked({ promptId: "p" }))).toEqual([]);
    expect(checkRewrite(marked({}))).toEqual(["altered:d:promptId"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, RAW, rec("c", "s", { message: { role: "user", content: [{ type: "text", text: "other" }] } }), D) }))).toEqual(["altered:c:content"]);
    // The message's other fields too (usage, model, id), and blocks that are not text.
    const withUsage = (u: number) => rec("d", "c", { message: { role: "user", content: [{ type: "text", text: "text d" }], usage: { input_tokens: u } } });
    const usageFacts = (u: number) => withFinal({ ...goodCompact(), original: lines(A, B, RAW, C, withUsage(9)) }, { session: lines(s, RAW, rec("c", "s"), withUsage(u)) });
    expect(checkRewrite(usageFacts(9))).toEqual([]);
    expect(checkRewrite(usageFacts(1))).toEqual(["altered:d:message.usage"]);
    expect(checkRewrite({ ...usageFacts(1), others: ["cap"] })).toEqual([]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, RAW, rec("c", "zz"), D) }))).toEqual(["reparented:c"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: lines(s, RAW, rec("c", "s"), rec("d", "b")) }))).toEqual(["dangling:d", "reparented:d"]);
  });

  it("allows a prune's stubs and a cap's mark only when that rewriter ran", () => {
    const stub = rec("c", "b", { message: { role: "user", content: [{ type: "text", text: "[pruned — image/png, 1KB base64]" }] } });
    const capped = rec("d", "c", { tomoUsageCapped: { from: 9, to: 1 } });
    const relinked: RewriteFacts = { ...withFinal(goodCompact(), { session: lines(A, B, RAW, stub, capped), archive: "", chain: ["a", "b", "c", "d"] }), mode: "relink", range: new Set(), afterOp: { session: "", triggered: false, outcome: "ok", published: true } };
    expect(checkRewrite(relinked)).toEqual(["altered:c:content", "altered:d:tomoUsageCapped"]);
    // A stub is allowed only with its original archived as it was: an `_archived` record, not an unmarked snapshot copy.
    expect(checkRewrite({ ...relinked, others: ["prune"] })).toEqual(["altered:d:tomoUsageCapped", "pruned-unkept:c"]);
    const kept = { ...relinked, final: { ...relinked.final, archive: lines(archived(C)) } };
    expect(checkRewrite({ ...kept, others: ["prune", "cap"] })).toEqual([]);
    const snapshotted = { ...relinked, final: { ...relinked.final, archive: lines(A, B, C, D) } };
    expect(checkRewrite({ ...snapshotted, others: ["prune", "cap"] })).toEqual(["pruned-unkept:c"]);
    expect(checkRewrite({ ...relinked, final: { ...relinked.final, archive: lines(archived(rec("c", "b", { message: { role: "user", content: "changed" } }))) }, others: ["prune", "cap"] }))
      .toEqual(["pruned-unkept:c"]);
  });

  it("names a torn last line, a lost unfinished line, leftovers, a missing file", () => {
    expect(checkRewrite(withFinal(goodCompact(), { session: `${goodCompact().final.session!}{"half` }))).toEqual(["torn-session"]);
    expect(checkRewrite({ ...withFinal(goodCompact(), { session: `${goodCompact().final.session!}{"half` }), partialLeft: "{\"half" })).toEqual([]);
    expect(checkRewrite({ ...goodCompact(), partialLeft: "{\"half" })).toEqual(["lost-partial"]);
    expect(checkRewrite(withFinal(goodCompact(), { files: { sdk: ["x.jsonl", "x.jsonl.1.0d9f5a3c-0000-4000-8000-000000000000.tmp"], projects: ["p", "p-lcm-verify-00"], sessions: ["dm.jsonl.rotate-tmp.1.abcd0123"] } })))
      .toEqual(["orphan-tmp", "orphan-verify"]);
    expect(checkRewrite(withFinal(goodCompact(), { session: null }))).toEqual(["missing-session"]);
    const failed = goodCompact();
    expect(checkRewrite({ ...failed, afterOp: { ...failed.afterOp, tmpLeft: true } })).toEqual(["tmp-left"]);
    expect(checkRewrite({ ...failed, afterOp: { ...failed.afterOp, tmpLeft: true, outcome: "killed" } })).toEqual([]);
  });

  it("counts a snapshot copy as archived only for a compact, and only by uuid", () => {
    const meta = JSON.stringify({ type: "last-prompt", timestamp: "t-lp", lastPrompt: "x" });
    const original = lines(A, B, RAW, C, D, meta);
    const pruned: RewriteFacts = {
      ...withFinal(goodCompact(), { session: lines(A, B, RAW, C, D), archive: lines(A, B, C, D, meta), chain: ["a", "b", "c", "d"] }),
      original, mode: "prune", range: new Set(), tag: undefined, afterOp: { session: "", triggered: true, outcome: "ok", published: true },
    };
    expect(checkRewrite(pruned)).toEqual(["lost:last-prompt@t-lp"]);
    const dropped = { ...pruned, final: { ...pruned.final, session: lines(A, B, RAW, C), chain: ["a", "b", "c"] } };
    expect(checkRewrite(dropped)).toEqual(["lost:d", "lost:last-prompt@t-lp"]);
    // A compact whose dedupe found the range in a snapshot: archived.
    const s = summary("s", null);
    expect(checkRewrite(withFinal({ ...goodCompact(), original }, { session: lines(s, RAW, rec("c", "s"), D, meta), archive: lines(A, B) }))).toEqual([]);
  });

  it("names a rebuilt block whose predecessor is not archived as superseded", () => {
    const old = summary("s-old", null);
    const s = summary("s", null);
    const rebuilt = withFinal({ ...goodCompact(), original: lines(old, RAW, C, D), range: new Set(["s-old"]) }, { session: lines(s, RAW, rec("c", "s"), D), archive: lines(archived(old)) });
    expect(checkRewrite(rebuilt)).toEqual(["no-superseded"]);
    const kept = JSON.stringify({ _superseded: true, blockTag: "daily D1", supersededUuid: "s-old", summary: "[Summary]", length: 9 });
    expect(checkRewrite(withFinal(rebuilt, { archive: lines(archived(old), kept) }))).toEqual([]);
  });

  it("names a throw from an operation whose contract says it never throws", () => {
    const f = { ...goodCompact(), afterOp: { ...goodCompact().afterOp, outcome: "threw" as const, published: false, triggered: false } };
    expect(checkRewrite({ ...f, final: { ...f.final, session: ORIGINAL, archive: "", chain: ["a", "b", "c", "d"] } })).toEqual([]);
    expect(checkRewrite({ ...f, final: { ...f.final, session: ORIGINAL, archive: "", chain: ["a", "b", "c", "d"] }, neverThrows: true })).toEqual(["threw"]);
  });

  it("names what the SDK's loader resumes without the block or the newest record", () => {
    expect(checkRewrite(withFinal(goodCompact(), { chain: ["c", "d"] }))).toEqual(["chain-summary"]);
    expect(checkRewrite(withFinal(goodCompact(), { chain: ["s", "c"] }))).toEqual(["chain-leaf"]);
  });

  it("names a published rewrite with no reload trigger, and an outcome that says the opposite of what happened", () => {
    const f = goodCompact();
    expect(checkRewrite({ ...f, afterOp: { ...f.afterOp, triggered: false } })).toEqual(["no-trigger"]);
    expect(checkRewrite({ ...f, afterOp: { ...f.afterOp, outcome: "threw" } })).toEqual(["false-fail"]);
    expect(checkRewrite({ ...f, afterOp: { ...f.afterOp, published: false, triggered: false } })).toEqual(["false-ok"]);
    expect(checkRewrite({ ...f, compound: true, afterOp: { ...f.afterOp, triggered: false, outcome: "refused" } })).toEqual([]);
  });

  it("counts appended lines as the file's own: lost when gone, in order when kept", () => {
    const e = rec("e", "d");
    const f = { ...goodCompact(), appended: [e] };
    expect(checkRewrite(f)).toEqual(["lost:e"]);
    expect(checkRewrite(withFinal(f, { session: `${f.final.session!}${e}\n`, chain: ["s", "c", "d", "e"] }))).toEqual([]);
  });
});

const msg = (seq: number, month: string) => JSON.stringify({ role: "user", content: `m${seq}`, timestamp: Date.parse(`${month}-03T12:00:00Z`), seq });

function goodRotation(): RotationFacts {
  return {
    original: lines(msg(1, "2026-10"), msg(2, "2026-11"), "{\"cut", msg(3, "2026-12")),
    appended: [msg(4, "2026-12")],
    final: {
      active: lines("{\"cut", msg(3, "2026-12"), msg(4, "2026-12")),
      archives: { "2026-10": lines(msg(1, "2026-10")), "2026-11": lines(msg(2, "2026-11")) },
      files: ["dm.jsonl"],
    },
    currentMonth: "2026-12",
    recoveryMonth: "2026-12",
  };
}

describe("checkRotation", () => {
  it("passes an intact rotation", () => {
    expect(checkRotation(goodRotation())).toEqual([]);
    expect(checkRotation({ ...goodRotation(), recoveryMonth: "2027-01" })).toEqual([]);
  });

  it("names a lost, duplicated or misfiled record, a lost unparseable line, an out-of-order file, leftovers", () => {
    const g = goodRotation();
    expect(checkRotation({ ...g, final: { ...g.final, active: lines("{\"cut", msg(3, "2026-12")) } })).toEqual(["lost:4"]);
    expect(checkRotation({ ...g, final: { ...g.final, archives: { ...g.final.archives, "2026-11": lines(msg(2, "2026-11"), msg(1, "2026-10")) } } }))
      .toEqual(["dup:1", "order:2026-11"]);
    expect(checkRotation({ ...g, final: { ...g.final, active: lines(msg(2, "2026-11"), "{\"cut", msg(3, "2026-12"), msg(4, "2026-12")), archives: { "2026-10": lines(msg(1, "2026-10")) } } }))
      .toEqual(["misfiled:2"]);
    expect(checkRotation({ ...g, final: { ...g.final, active: lines(msg(3, "2026-12"), msg(4, "2026-12")) } })).toEqual(["lost-raw:0"]);
    expect(checkRotation({ ...g, final: { ...g.final, files: ["dm.jsonl", "dm.jsonl.rotate-tmp.1.abcd0123", "dm.jsonl.rotate-lock"] } })).toEqual(["lock-left", "orphan-tmp"]);
    expect(checkRotation({ ...g, partialLeft: "{\"half" })).toEqual(["lost-partial"]);
  });
});
