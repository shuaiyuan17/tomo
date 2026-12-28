/**
 * The replay's report: one row per case, and the totals. Pure.
 */
import { caseId } from "./cases.mjs";

/**
 * @typedef {object} Outcome
 * @property {import("./cases.mjs").Case} case
 * @property {"outside" | "stale" | "not expressible" | "ran" | "not finished" | "error"} status
 * @property {"reverse" | "reverse, 3-way" | "hand-written" | "hand-written, 3-way"} [applied]
 * @property {string[]} [conflicts]
 * @property {string[]} [typeErrors]
 * @property {{ caught: boolean, failures: import("./verdict.mjs").Failure[] }} [recurrence]
 * @property {{ caught: boolean, failures: import("./verdict.mjs").Failure[], by: string[] }} [class]
 * @property {{ file: string, why: string }[]} [ran]
 * @property {{ file: string, why: string }[]} [excluded]
 * @property {import("./verdict.mjs").Failure[]} [unstable]
 * @property {string[]} [notes]
 * @property {number} ms
 */

const cell = (text) => text.replace(/\s+/g, " ").trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/</g, "&lt;");
const short = (text, n = 120) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const seconds = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const base = (file) => file.replace(/^tests\//, "");

/** @param {import("./verdict.mjs").Failure[]} failures */
function named(failures) {
  const first = failures[0];
  if (!first) return "";
  const rest = failures.length - 1;
  return `${base(first.file)} › ${short(first.test, 80)}${rest > 0 ? ` (+${rest})` : ""}`;
}

/** @param {Outcome} o */
function applies(o) {
  if (o.status === "outside") return "nothing in src/ or web/src/";
  if (o.status === "stale") return `stale (${(o.conflicts ?? []).length} files conflict)`;
  const how = o.applied ?? "";
  return o.status === "not expressible" ? `${how}; does not compile` : how;
}

/** @param {Outcome} o */
function recurrence(o) {
  if (o.status === "not finished") return "not finished";
  if (o.status === "error") return "error";
  if (!o.recurrence) return "–";
  const verdict = o.recurrence.caught ? `caught: ${named(o.recurrence.failures)}` : "**not caught**";
  return o.status === "not expressible" ? `(${verdict})` : verdict;
}

/** @param {Outcome} o */
function klass(o) {
  if (!o.class) return "–";
  const verdict = o.class.caught ? `caught by ${o.class.by.join(", ")}: ${named(o.class.failures)}` : "not caught";
  return o.status === "not expressible" ? `(${verdict})` : verdict;
}

/**
 * The totals over the cases: how many applied, and of those that ran, how
 * many each verdict caught. A case that does not compile is counted apart.
 * @param {Outcome[]} outcomes
 */
export function totals(outcomes) {
  const count = (pred) => outcomes.filter(pred).length;
  const ran = outcomes.filter((o) => o.status === "ran");
  return {
    cases: outcomes.length,
    outside: count((o) => o.status === "outside"),
    stale: count((o) => o.status === "stale"),
    notExpressible: count((o) => o.status === "not expressible"),
    notFinished: count((o) => o.status === "not finished"),
    errors: count((o) => o.status === "error"),
    ran: ran.length,
    handWritten: ran.filter((o) => o.applied?.startsWith("hand-written")).length,
    recurrenceCaught: ran.filter((o) => o.recurrence?.caught).length,
    classCaught: ran.filter((o) => o.class?.caught).length,
  };
}

/**
 * @param {Outcome[]} outcomes
 * @param {{ head: string, minutes: number, totalMs: number }} run
 */
export function report(outcomes, run) {
  const t = totals(outcomes);
  const lines = [
    "## Historical bug replay",
    "",
    `On \`${run.head.slice(0, 10)}\`, ${outcomes.length} cases in ${seconds(run.totalMs)} (at most ${run.minutes} min of tests a case).`,
    "",
    `- **Applied and ran:** ${t.ran} (${t.handWritten} from a hand-written patch). Stale: ${t.stale}. Does not compile: ${t.notExpressible}. Nothing in \`src/\` or \`web/src/\`: ${t.outside}. Not finished: ${t.notFinished}. Error: ${t.errors}.`,
    `- **Recurrence** (today's tests fail): ${t.recurrenceCaught} of ${t.ran}.`,
    `- **Class** (something other than the fix's own tests fails): ${t.classCaught} of ${t.ran}.`,
    "",
    "| Case | Fix | Applies | Recurrence | Class | Files run | Time |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const o of outcomes) {
    const c = o.case;
    lines.push(`| #${caseId(c)} | ${cell(short(c.title, 70))} \`${c.commit.slice(0, 8)}\` | ${cell(applies(o))} | ${cell(recurrence(o))} | ${cell(klass(o))} | ${o.ran ? o.ran.length : "–"} | ${seconds(o.ms)} |`);
  }
  const notes = outcomes.filter((o) => (o.notes ?? []).length > 0 || (o.unstable ?? []).length > 0 || (o.excluded ?? []).length > 0);
  if (notes.length > 0) {
    lines.push("", "### Notes", "");
    for (const o of notes) {
      const parts = [...(o.notes ?? [])];
      for (const e of o.excluded ?? []) parts.push(`not run: ${base(e.file)} (${e.why})`);
      if ((o.unstable ?? []).length > 0) parts.push(`also failed with no defect, not counted: ${named(o.unstable ?? [])}`);
      lines.push(`- #${caseId(o.case)}: ${cell(parts.join("; "))}`);
    }
  }
  lines.push("", "Recurrence ran the fix's own test files as they are today, the test files nearest the changed code by import, and each standing check (harnesses, model tests, journeys, the audience matrix, the CLI contract, the API shapes) that reaches the changed code by import. Class is the same run without the fix's own test files, plus the version of each file the fix changed as it was before the fix. A test in another process (the CLI binary, the web child) counts only where a selected file starts it.", "");
  return lines.join("\n");
}
