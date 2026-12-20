import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Correction attribution (§7 of the memory-loop design, stage 4): when the
// nightly check's evidence lens passes a change and recognises it as the
// owner correcting a stored value (`correction: true`), the harness finds the
// earlier write that added the corrected lines and keeps it; `tomo memory
// status` counts the last 30 days' corrections by what the check had made of
// those lines (passed, flagged, never seen) and by who wrote them.
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-memory-corrections-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { MemoryStore } = await import("../src/memory/store.js");
const { MemoryLedger } = await import("../src/memory/ledger.js");
const { closeSharedTomoDbs, sharedTomoDb } = await import("../src/db/index.js");
const { runMemoryVerify } = await import("../src/memory/verify.js");
const { buildVerifyTools } = await import("../src/mcp/verify-tools.js");
const { VerifyReport } = await import("../src/memory/verify-report.js");
const { VERIFY_SYSTEM_PROMPT } = await import("../src/memory/verify-prompt.js");
const { attributeCorrection, correctionSummary, insertMemoryChecks, removedSomething } = await import("../src/memory/checks.js");
const { memoryStatusReport } = await import("../src/memory/status.js");
const { log } = await import("../src/logger.js");

type RuntimeTool = ReturnType<typeof buildVerifyTools>[number];
type SessionInput = { systemPrompt: string; prompt: string; tools: readonly RuntimeTool[]; signal: AbortSignal };

const OWNER = { privateBarred: false, canWrite: true, canWriteCore: true, origin: "turn" };
const as = (origin: string) => ({ ...OWNER, origin });
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const topic = (body: string) => `---\ndescription: T.\n---\n${body}`;
const OLD = "- 2026-12-01 [said] Dentist appointment on 2026-12-20.";
const NEW = "- 2026-12-14 [said] Dentist appointment on 2026-12-21 (corrected: not the 20th).";

let dir: string;
let mem: string;
let dbPath: string;
let now: number;
beforeEach(() => {
  closeSharedTomoDbs();
  dir = join(ROOT, `c-${Math.random().toString(36).slice(2)}`);
  mem = join(dir, "workspace", "memory");
  dbPath = join(dir, "data", "tomo.db");
  mkdirSync(join(mem, "private"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  now = new Date(2026, 11, 15, 3, 10, 0).getTime();
  vi.mocked(log.info).mockClear();
});

const db = () => sharedTomoDb(dbPath);
function writer() {
  return new MemoryStore({ memoryDir: mem, historyDir: join(dir, "data", "memory-history"), now: () => now, ledger: new MemoryLedger({ dbPath, missedPath: join(dir, "data", "missed.jsonl"), db }) });
}
const reader = () => new MemoryStore({ memoryDir: mem, historyDir: join(dir, "data", "memory-history") });
const recall = { search: () => [], recall: () => ({ hits: [], matched: 0, scanned: 0 }), groups: () => [], recallGroup: () => ({ hits: [], matched: 0, scanned: 0 }) };
async function call(tools: readonly RuntimeTool[], name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const t = tools.find((x) => x.name === name)!;
  const parsed = (await import("zod")).z.object(t.inputSchema).parse(args);
  const r = await t.handler(parsed as never, {});
  return { text: r.content.map((c) => ("text" in c ? c.text : "")).join(""), ...(r.isError ? { isError: true } : {}) };
}
const ids = (prompt: string): number[] => [...prompt.matchAll(/^### change (\d+)$/gm)].map((m) => Number(m[1]));
const pass = { verdict: "pass" as const };
/** One nightly check (changes only) whose session reports `entries(ids)`. */
async function check(entries: (ids: number[]) => Array<Record<string, unknown>>) {
  return runMemoryVerify({ dbPath, memoryStore: reader, recall, now: () => now, session: async (input: SessionInput) => {
    await call(input.tools, "report_checks", { entries: entries(ids(input.prompt)) });
  } });
}
const allPass = (list: number[]) => list.map((id) => ({ ids: [id], evidence: pass, temporal: pass, preservation: pass, placement: pass }));
const status = () => memoryStatusReport({ dbPath, memoryDir: mem, missedPath: join(dir, "data", "missed.jsonl"), now: new Date(now) });

/** The pass writes OLD (checked: passed), then the owner corrects it in a turn; the next check recognises the correction. */
async function correctedAfterPass(opts: { sourceFinding?: boolean } = {}) {
  const s = writer();
  s.writeFile(as("pass:2026-12-01"), "health.md", topic(`${OLD}\n- Flosses daily.\n`), "new");
  now += MIN;
  await check((list) => opts.sourceFinding
    ? [{ ids: list, evidence: { verdict: "hold", reason: "No source found." }, temporal: pass, preservation: pass, placement: pass }]
    : allPass(list));
  now += DAY;
  s.strReplace(OWNER, "health.md", OLD, NEW);
  now += MIN;
  const r = await check((list) => list.map((id) => ({ ids: [id], evidence: { verdict: "pass", correction: true }, temporal: pass, preservation: pass, placement: pass })));
  return { r, rows: db().all<{ id: number; correction: number; corrects_write: number | null }>("SELECT id, correction, corrects_write FROM memory_writes ORDER BY id") };
}

describe("the evidence lens marks a correction", () => {
  it("report_checks takes `correction` on the evidence verdict only; the prompt tells the checker when to set it", () => {
    const tools = buildVerifyTools({ store: reader, recall, report: new VerifyReport([]) });
    const schema = tools.find((t) => t.name === "report_checks")!.inputSchema as unknown as Record<string, { element: { shape: Record<string, { unwrap(): { shape: Record<string, unknown> } }> } }>;
    const entry = schema.entries.element.shape;
    expect(Object.keys(entry.evidence.unwrap().shape)).toContain("correction");
    for (const lens of ["temporal", "preservation", "placement"]) expect(Object.keys(entry[lens].unwrap().shape)).not.toContain("correction");
    expect(VERIFY_SYSTEM_PROMPT).toContain("pass evidence with `correction: true`");
    expect(VERIFY_SYSTEM_PROMPT).toContain("as opposed to news that something changed since");
  });

  it("a recognised correction is attributed to the write that added the corrected line, which the check had passed", async () => {
    const { r, rows } = await correctedAfterPass();
    expect(r.corrections).toBe(1);
    expect(rows).toEqual([
      { id: 1, correction: 0, corrects_write: null },
      { id: 2, correction: 1, corrects_write: 1 },
    ]);
    expect(correctionSummary(db(), now - 30 * DAY)).toEqual({ total: 1, passed: 1, flagged: 0, neverSeen: 0, byOrigin: { pass: 1 } });
    expect(status()).toContain("Owner corrections in the last 30 days (as the check's evidence lens recognised them): 1; the corrected lines had been passed by the check 1, flagged 0, never seen 0; written by pass 1");
  });

  it("a source write with a finding counts as flagged", async () => {
    await correctedAfterPass({ sourceFinding: true });
    expect(correctionSummary(db(), now - 30 * DAY)).toMatchObject({ total: 1, passed: 0, flagged: 1, neverSeen: 0 });
  });

  it("a source write the check never saw (not checked), or none in the ledger, counts as never seen", async () => {
    const s = writer();
    s.writeFile(as("pass:2026-12-01"), "a.md", topic(`${OLD}\n`), "new");
    db().run("UPDATE memory_writes SET verified = 'not-checked'");
    now += DAY;
    s.strReplace(OWNER, "a.md", OLD, NEW);
    now += MIN;
    await check((list) => list.map((id) => ({ ids: [id], evidence: { verdict: "pass", correction: true }, temporal: pass, preservation: pass, placement: pass })));
    expect(db().get<{ corrects_write: number }>("SELECT corrects_write FROM memory_writes WHERE id = 2")!.corrects_write).toBe(1);
    // A line that came from before the ledger: no source write.
    db().run("INSERT INTO memory_writes (at, origin, tool, path, removed, added, verified) VALUES (?, 'turn', 'str_replace', 'b.md', '- Lives in Oakland since 2019.', '- Lives in Berkeley since 2019.', 'verified')", now);
    expect(attributeCorrection(db(), 3)).toBeUndefined();
    expect(correctionSummary(db(), now - 30 * DAY)).toEqual({ total: 2, passed: 0, flagged: 0, neverSeen: 2, byOrigin: { pass: 1, unknown: 1 } });
    expect(status()).toContain("flagged 0, never seen 2; written by pass 1, not in the ledger 1");
  });

  it("is not counted when the evidence lens did not pass it, or did not say it was a correction", async () => {
    const s = writer();
    s.writeFile(OWNER, "a.md", topic(`${OLD}\n`), "new");
    s.writeFile(OWNER, "b.md", topic(`${OLD}\n`), "new");
    now += MIN;
    await check(allPass);
    s.strReplace(OWNER, "a.md", OLD, NEW);
    s.strReplace(OWNER, "b.md", OLD, NEW);
    now += MIN;
    const r = await check(([a, b]) => [
      { ids: [a], evidence: { verdict: "fail", reason: "Not what the owner said.", correction: true }, temporal: pass, preservation: pass, placement: pass },
      { ids: [b], evidence: pass, temporal: pass, preservation: pass, placement: pass },
    ]);
    expect(r.corrections).toBe(0);
    expect(correctionSummary(db(), 0).total).toBe(0);
    expect(status()).toContain("Owner corrections in the last 30 days (as the check's evidence lens recognised them): 0");
  });

  it("a grouped entry's correction flag marks only the changes that removed something: a pure append in the group is not a correction", async () => {
    const s = writer();
    s.writeFile(OWNER, "a.md", topic(`${OLD}\n`), "new");
    now += MIN;
    await check(allPass);
    s.strReplace(OWNER, "a.md", OLD, NEW);
    s.append(OWNER, "a.md", "- Bring the insurance card.");
    now += MIN;
    const r = await check((list) => [{ ids: list, evidence: { verdict: "pass", correction: true }, temporal: pass, preservation: pass, placement: pass }]);
    expect(r.corrections).toBe(1);
    expect(db().all<{ id: number; correction: number }>("SELECT id, correction FROM memory_writes ORDER BY id")).toEqual([
      { id: 1, correction: 0 }, { id: 2, correction: 1 }, { id: 3, correction: 0 },
    ]);
    expect(correctionSummary(db(), 0).total).toBe(1);
  });

  it("a correction that removed only a short line still counts (it has no earlier write to match: never seen)", async () => {
    const s = writer();
    s.writeFile(OWNER, "a.md", topic("- Mar 4\n"), "new");
    now += MIN;
    await check(allPass);
    s.strReplace(OWNER, "a.md", "- Mar 4", "- Mar 5");
    now += MIN;
    const r = await check((list) => list.map((id) => ({ ids: [id], evidence: { verdict: "pass", correction: true }, temporal: pass, preservation: pass, placement: pass })));
    expect(r.corrections).toBe(1);
    expect(correctionSummary(db(), 0)).toMatchObject({ total: 1, neverSeen: 1 });
  });

  it("a `key: value` line in the body is something to correct; only a block the removed text shows as frontmatter is left out", async () => {
    expect(removedSomething("City: Boston")).toBe(true);
    expect(removedSomething("---\ndescription: Where things are.\n---")).toBe(false);
    expect(removedSomething("---\ndescription: x\n---\nCity: Boston")).toBe(true);
    expect(removedSomething("  \n")).toBe(false);
    const s = writer();
    s.writeFile(OWNER, "a.md", topic("City: Boston\n"), "new");
    now += MIN;
    await check(allPass);
    s.strReplace(OWNER, "a.md", "City: Boston", "City: Austin");
    now += MIN;
    const r = await check((list) => list.map((id) => ({ ids: [id], evidence: { verdict: "pass", correction: true }, temporal: pass, preservation: pass, placement: pass })));
    expect(r.corrections).toBe(1);
    // Attributed to the passed write that added "City: Boston", not "never seen / not in the ledger".
    expect(db().get<{ corrects_write: number | null }>("SELECT corrects_write FROM memory_writes WHERE id = 2")!.corrects_write).toBe(1);
    expect(correctionSummary(db(), 0)).toEqual({ total: 1, passed: 1, flagged: 0, neverSeen: 0, byOrigin: { turn: 1 } });
    // A short key: value line matches only itself: "Age: 4" is not the "Age: 42" an earlier write added.
    s.writeFile(OWNER, "c.md", topic("Age: 4\n"), "new");
    const source = Number(db().get<{ id: number }>("SELECT max(id) AS id FROM memory_writes")!.id);
    s.append(OWNER, "c.md", "- Age: 42");
    s.strReplace(OWNER, "c.md", "Age: 4\n", "Age: 5\n");
    const last = Number(db().get<{ id: number }>("SELECT max(id) AS id FROM memory_writes")!.id);
    expect(attributeCorrection(db(), last)).toBe(source);
  });

  it("follows the corrected line back through a move; a re-check finding that quoted it first counts as flagged", async () => {
    const s = writer();
    s.writeFile(as("upkeep:2026-W49"), "notes.md", topic(`${OLD}\n`), "new");
    now += MIN;
    s.move(OWNER, "notes.md", "private/health.md");
    db().run("UPDATE memory_writes SET verified = 'verified'");
    insertMemoryChecks(db(), null, now, [{ kind: "recheck", writeIds: [], firstWriteAt: now, path: "private/health.md", lens: "temporal", verdict: "hold", reason: "Undated status.", lines: OLD }]);
    now += MIN;
    s.strReplace(OWNER, "private/health.md", OLD, NEW);
    const c = Number(db().get<{ id: number }>("SELECT max(id) AS id FROM memory_writes")!.id);
    expect(attributeCorrection(db(), c)).toBe(1);
    expect(correctionSummary(db(), 0)).toEqual({ total: 1, passed: 0, flagged: 1, neverSeen: 0, byOrigin: { upkeep: 1 } });
  });

  it("counts only the last 30 days, and status prints counts: no path, no line", async () => {
    await correctedAfterPass();
    const out = status();
    expect(out).not.toContain("Dentist");
    expect(out).not.toContain("health.md");
    now += 31 * DAY;
    expect(status()).toContain("Owner corrections in the last 30 days (as the check's evidence lens recognised them): 0");
  });
});
