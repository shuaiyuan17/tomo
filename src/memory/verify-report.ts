// What one check session reports (`report_checks`), collected and checked
// against the changes it was given: which changes have every lens that
// applies judged (those are marked verified when the session completes), and
// the findings (every fail and hold) to append to `memory_checks`.
//
// The model's verdicts are validated here, not trusted: an id it was not
// given is refused, an entry may not span files, a fail or hold needs a
// reason, and a verdict on a lens that does not apply to a change (evidence or
// temporal on a group's or a task's write) is dropped: that lens is reported
// as not checked for it, whatever the model says.
import { MEMORY_CHECK_LENSES, type MemoryCheckFinding, type MemoryCheckLens, type MemoryCheckVerdict } from "./checks.js";
import { applicableLenses, type VerifyRow } from "./verify-input.js";

/** One lens's verdict on an entry, as `report_checks` takes it. */
export interface ReportedVerdict {
  verdict: MemoryCheckVerdict;
  reason?: string;
  evidence?: string;
  lines?: string;
}

/** One entry of `report_checks`: one change, or several changes to one file judged together. */
export type ReportedEntry = { ids: number[] } & Partial<Record<MemoryCheckLens, ReportedVerdict>>;

/** Stored text is cut to these many characters (a runaway quote cannot fill the table). */
const REASON_MAX = 1000;
const EVIDENCE_MAX = 1000;
const LINES_MAX = 4000;

function clip(text: string | undefined, max: number): string | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const chars = Array.from(t);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : t;
}

export class VerifyReport {
  private readonly rows = new Map<number, VerifyRow>();
  /** Row id → the lenses judged for it. */
  private readonly judged = new Map<number, Set<MemoryCheckLens>>();
  private readonly found = new Map<string, MemoryCheckFinding>();

  constructor(rows: readonly VerifyRow[]) {
    for (const row of rows) this.rows.set(row.id, row);
  }

  /**
   * Take one `report_checks` call. All or nothing: an entry that does not
   * validate refuses the whole call (the model is told why and calls again).
   * Returns the text the tool answers with.
   */
  add(entries: readonly ReportedEntry[]): { ok: boolean; text: string } {
    const problems: string[] = [];
    for (const [i, e] of entries.entries()) {
      const unknown = e.ids.filter((id) => !this.rows.has(id));
      if (unknown.length > 0) problems.push(`entry ${i + 1}: ${unknown.map((id) => `change ${id}`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not in the list you were given.`);
      const paths = new Set(e.ids.filter((id) => this.rows.has(id)).map((id) => this.rows.get(id)!.path));
      if (paths.size > 1) problems.push(`entry ${i + 1}: its changes are to different files (${[...paths].join(", ")}); give each file its own entry.`);
      const lenses = MEMORY_CHECK_LENSES.filter((l) => e[l] !== undefined);
      if (lenses.length === 0) problems.push(`entry ${i + 1}: no lens has a verdict.`);
      for (const l of lenses) {
        const v = e[l]!;
        if (v.verdict !== "pass" && !v.reason?.trim()) problems.push(`entry ${i + 1}: ${l} is ${v.verdict} without a reason.`);
      }
    }
    if (problems.length > 0) return { ok: false, text: `Nothing was recorded from this call:\n${problems.map((p) => `- ${p}`).join("\n")}` };

    const ignored: string[] = [];
    for (const e of entries) {
      const ids = [...new Set(e.ids)];
      for (const lens of MEMORY_CHECK_LENSES) {
        const v = e[lens];
        if (!v) continue;
        const applies = ids.filter((id) => applicableLenses(this.rows.get(id)!.origin).includes(lens));
        const notApplied = ids.filter((id) => !applies.includes(id));
        if (notApplied.length > 0) ignored.push(`${lens} for ${notApplied.map((id) => `change ${id}`).join(", ")}`);
        if (applies.length === 0) continue;
        for (const id of applies) {
          const set = this.judged.get(id) ?? new Set<MemoryCheckLens>();
          set.add(lens);
          this.judged.set(id, set);
        }
        if (v.verdict === "pass") continue;
        const finding: MemoryCheckFinding = {
          writeIds: applies,
          path: this.rows.get(applies[0])!.path,
          lens,
          verdict: v.verdict,
          reason: clip(v.reason, REASON_MAX) ?? "",
          ...(clip(v.lines, LINES_MAX) ? { lines: clip(v.lines, LINES_MAX) } : {}),
          ...(clip(v.evidence, EVIDENCE_MAX) ? { evidence: clip(v.evidence, EVIDENCE_MAX) } : {}),
        };
        this.found.set(JSON.stringify([finding.writeIds, lens, finding.verdict, finding.reason]), finding);
      }
    }
    const missing = this.missingText();
    return {
      ok: true,
      text: [
        `Recorded ${entries.length} ${entries.length === 1 ? "entry" : "entries"}.`,
        ...(ignored.length > 0 ? [`Ignored (that lens is not checked for that origin): ${ignored.join("; ")}.`] : []),
        missing ? `Still without a verdict: ${missing}.` : "Every listed change has its verdicts. Stop here.",
      ].join("\n"),
    };
  }

  /** The lenses a row still lacks. */
  private missingFor(row: VerifyRow): MemoryCheckLens[] {
    const done = this.judged.get(row.id);
    return applicableLenses(row.origin).filter((l) => !done?.has(l));
  }

  private missingText(): string {
    return [...this.rows.values()]
      .map((row) => ({ row, missing: this.missingFor(row) }))
      .filter((m) => m.missing.length > 0)
      .map((m) => `change ${m.row.id} (${m.missing.length === applicableLenses(m.row.origin).length ? "all its lenses" : m.missing.join(", ")})`)
      .join("; ");
  }

  /** Changes with every applicable lens judged: what a completed session verified. */
  covered(): number[] {
    return [...this.rows.values()].filter((row) => this.missingFor(row).length === 0).map((row) => row.id);
  }

  /**
   * Every fail and hold reported, once each, on changes that are covered: a
   * change left without all its verdicts comes back tomorrow and is judged
   * again whole, so a finding on it now would be recorded twice.
   */
  findings(): MemoryCheckFinding[] {
    const covered = new Set(this.covered());
    const out: MemoryCheckFinding[] = [];
    for (const f of this.found.values()) {
      const writeIds = f.writeIds.filter((id) => covered.has(id));
      if (writeIds.length > 0) out.push({ ...f, writeIds });
    }
    return out;
  }
}
