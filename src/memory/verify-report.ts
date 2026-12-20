// What one check session reports (`report_checks`), collected and checked
// against the changes it was given: which changes have every lens that
// applies judged (those are marked verified, however the session ended: a
// verdict's validity does not hang on the session's last message), and
// the findings (every fail and hold) to append to `memory_checks`.
//
// The model's verdicts are validated here, not trusted: an id it was not
// given is refused, an entry may not span files, a fail or hold needs a
// reason, and a verdict on a lens that does not apply to a change (evidence or
// temporal on a group's or a task's write) is dropped: that lens is reported
// as not checked for it, whatever the model says.
import { MEMORY_CHECK_LENSES, removedSomething, type MemoryCheckFinding, type MemoryCheckLens, type MemoryCheckVerdict } from "./checks.js";
import { applicableLenses, verifyRowFile, type VerifyRow } from "./verify-input.js";

/** One lens's verdict on an entry, as `report_checks` takes it. */
interface ReportedVerdict {
  verdict: MemoryCheckVerdict;
  reason?: string;
  evidence?: string;
  lines?: string;
  /** Evidence only: the change is the owner correcting a value memory held (see attributeCorrection). */
  correction?: boolean;
}

/** One entry of `report_checks`: one change, or several changes to one file judged together. */
export type ReportedEntry = { ids: number[] } & Partial<Record<MemoryCheckLens, ReportedVerdict>>;

/** Stored text is cut to these many characters (a runaway quote cannot fill the table). Shared with the re-check (recheck.ts). */
export const REASON_MAX = 1000;
export const EVIDENCE_MAX = 1000;
export const LINES_MAX = 4000;

/** `text` trimmed and cut to `max` characters (marked with …); undefined when empty. */
export function clip(text: string | undefined, max: number): string | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const chars = Array.from(t);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : t;
}

/** One reported verdict on one lens, as it applies to the changes of its entry. */
interface Judgement {
  verdict: MemoryCheckVerdict;
  /** Every change the reporting entry named: its text may quote any of them. */
  named: number[];
  reason?: string;
  lines?: string;
  evidence?: string;
  /** An evidence verdict that saw the change as the owner's correction. */
  correction?: true;
}

export class VerifyReport {
  private readonly rows = new Map<number, VerifyRow>();
  /**
   * `${id}:${lens}` → the verdict last reported for that change and lens.
   * The last report wins: a later pass clears an earlier fail or hold, a
   * later fail replaces an earlier one. One judgement object is shared by
   * the changes of the entry that reported it, so they stay one finding.
   */
  private readonly verdicts = new Map<string, Judgement>();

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
      const files = new Set(e.ids.filter((id) => this.rows.has(id)).map((id) => verifyRowFile(this.rows.get(id)!)));
      if (files.size > 1) problems.push(`entry ${i + 1}: its changes are to different files (${[...files].join(", ")}); give each file its own entry.`);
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
        const correction = lens === "evidence" && v.correction === true ? { correction: true as const } : {};
        const judgement: Judgement = v.verdict === "pass" ? { verdict: "pass", named: ids, ...correction } : {
          ...correction,
          verdict: v.verdict,
          named: ids,
          reason: clip(v.reason, REASON_MAX) ?? "",
          ...(clip(v.lines, LINES_MAX) ? { lines: clip(v.lines, LINES_MAX) } : {}),
          ...(clip(v.evidence, EVIDENCE_MAX) ? { evidence: clip(v.evidence, EVIDENCE_MAX) } : {}),
        };
        for (const id of applies) this.verdicts.set(`${id}:${lens}`, judgement);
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
    return applicableLenses(row.origin).filter((l) => !this.verdicts.has(`${row.id}:${l}`));
  }

  private missingText(): string {
    return [...this.rows.values()]
      .map((row) => ({ row, missing: this.missingFor(row) }))
      .filter((m) => m.missing.length > 0)
      .map((m) => `change ${m.row.id} (${m.missing.length === applicableLenses(m.row.origin).length ? "all its lenses" : m.missing.join(", ")})`)
      .join("; ");
  }

  /** Changes with every applicable lens judged: what the session verified, however it ended. */
  covered(): number[] {
    return [...this.rows.values()].filter((row) => this.missingFor(row).length === 0).map((row) => row.id);
  }

  /**
   * The changes the check saw as the owner correcting a stored value: the
   * evidence lens passed them and said so (a correction it could not back is
   * not counted). Only covered ones, and of those only `onlyIds`; and only a
   * change that removed something to correct (removedSomething: any
   * non-blank, non-frontmatter line, short ones included): a grouped entry's
   * flag does not mark the pure additions in its group.
   */
  corrections(onlyIds?: ReadonlySet<number>): number[] {
    return this.covered()
      .filter((id) => !onlyIds || onlyIds.has(id))
      .filter((id) => removedSomething(this.rows.get(id)!.removed))
      .filter((id) => {
        const j = this.verdicts.get(`${id}:evidence`);
        return j?.verdict === "pass" && j.correction === true;
      });
  }

  /**
   * The fails and holds standing (each change's last verdict per lens), on
   * changes that are covered, one finding per reported entry and lens: a
   * change left without all its verdicts comes back and is judged again
   * whole, so a finding on it now would be recorded twice. `onlyIds`: keep
   * just these changes (the ones the caller could mark verified).
   */
  findings(onlyIds?: ReadonlySet<number>): MemoryCheckFinding[] {
    const covered = new Set(this.covered().filter((id) => !onlyIds || onlyIds.has(id)));
    const grouped = new Map<Judgement, { lens: MemoryCheckLens; ids: number[] }>();
    for (const [key, j] of this.verdicts) {
      if (j.verdict === "pass") continue;
      const [idText, lens] = key.split(":") as [string, MemoryCheckLens];
      const id = Number(idText);
      if (!covered.has(id)) continue;
      const g = grouped.get(j) ?? { lens, ids: [] };
      g.ids.push(id);
      grouped.set(j, g);
    }
    const out: MemoryCheckFinding[] = [];
    for (const [j, g] of grouped) {
      const ids = g.ids.sort((a, b) => a - b);
      const [firstRow] = ids.map((id) => this.rows.get(id)!);
      if (firstRow === undefined) continue;
      out.push({
        writeIds: ids,
        // From every change the entry named, covered or not: its reason and
        // lines may quote an older one, whose ledger text goes first.
        firstWriteAt: Math.min(...j.named.map((id) => this.rows.get(id)!.at)),
        path: verifyRowFile(firstRow),
        lens: g.lens,
        verdict: j.verdict as "fail" | "hold",
        reason: j.reason ?? "",
        ...(j.lines ? { lines: j.lines } : {}),
        ...(j.evidence ? { evidence: j.evidence } : {}),
      });
    }
    return out;
  }
}
