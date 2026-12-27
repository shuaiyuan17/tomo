/**
 * The report: the job summary's markdown. It never fails a check.
 */
import { OPERATOR_LABEL } from "./mutate.mjs";

/** @typedef {import("./mutate.mjs").Mutant} Mutant */
/** @typedef {"killed" | "timeout" | "survived" | "unreached" | "skipped" | "error"} Status */
/** @typedef {Mutant & { status: Status, tests: string[], farther?: number, killedBy?: string, ms: number }} Outcome */
/**
 * @typedef {object} Run
 * @property {Outcome[]} outcomes      in the order they were chosen
 * @property {number} possible         mutants the changed lines allow
 * @property {number} files            changed source files
 * @property {number} lines            changed source lines
 * @property {string} seed
 * @property {number} mappedTests      test files run to map tests to sites
 * @property {number} mapMs            how long that run took
 * @property {number} totalMs
 * @property {string[]} baselineFailed test files with a test that failed with no mutant (that test is left out)
 * @property {string[]} notes
 */

const HEADING = "Mutants on changed lines";
const TESTS_SHOWN = 3;

/** Text in a table cell as code: pipes escaped, a backtick inside handled. */
function code(text) {
  const body = text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  return body.includes("`") ? `\`\` ${body} \`\`` : `\`${body}\``;
}

/** Plain text in a table cell, one line, at most 160 characters. */
const cell = (text) => {
  const one = text.replace(/\s+/g, " ").trim();
  return (one.length > 160 ? `${one.slice(0, 159)}…` : one).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/</g, "&lt;");
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const where = (o) => code(`${o.path}:${o.line}`);
// A backslash first, or one before a pipe would undo the pipe's escape.
const label = (o) => OPERATOR_LABEL[o.operator].replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
const tests = (o) => {
  const shown = o.tests.length === 0 ? "none" : `${o.tests.slice(0, TESTS_SHOWN).map((t) => code(t)).join(", ")}${o.tests.length > TESTS_SHOWN ? ` +${o.tests.length - TESTS_SHOWN}` : ""}`;
  return o.farther ? `${shown}; ${plural(o.farther, "farther file")} not run` : shown;
};

/** `4m 05s`, `12.3 s`. */
export function duration(ms) {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** @param {Run} run @returns {string} */
export function report(run) {
  const out = [`## ${HEADING}`, ""];
  const by = (...statuses) => run.outcomes.filter((o) => statuses.includes(o.status));
  const killed = by("killed", "timeout");
  const survived = by("survived");
  const unreached = by("unreached");
  const skipped = by("skipped");
  const errors = by("error");
  for (const note of run.notes) out.push(note, "");
  if (run.outcomes.length === 0) {
    out.push(run.lines === 0 ? "No line of `src/**/*.ts` changed: nothing to mutate." : `No mutant on the ${run.lines} changed lines of \`src/\`: nothing there to break (types, text, logging).`);
    return `${out.join("\n")}\n`;
  }
  const ran = run.outcomes.filter((o) => o.status === "killed" || o.status === "timeout" || o.status === "survived");
  const timeouts = by("timeout").length;
  const parts = [`${killed.length} killed${timeouts > 0 ? ` (${timeouts} by timing out)` : ""}`, `${survived.length} survived`];
  if (unreached.length > 0) parts.push(`${unreached.length} on lines no test reached`);
  if (skipped.length > 0) parts.push(`${skipped.length} not run (time limit)`);
  if (errors.length > 0) parts.push(`${errors.length} could not be run`);
  out.push(
    `**${survived.length + unreached.length} of ${plural(run.outcomes.length, "mutant")} went unnoticed** on the lines this change wrote (${plural(run.lines, "line")} in ${plural(run.files, "file")}, ${plural(run.possible, "possible mutant")}, seed \`${run.seed}\`): ${parts.join(", ")}.`,
    "",
    `Took ${duration(run.totalMs)}: ${duration(run.mapMs)} to map ${plural(run.mappedTests, "test file")} to the changed lines, then ${ran.length > 0 ? `${duration(ran.reduce((s, o) => s + o.ms, 0) / ran.length)} per mutant run` : "no mutant run"}.`,
    "",
    "A mutant that survived, or sits on a line no test reached, is a break in a line this change wrote that no test noticed. For each one, add a test that fails on it, or say in the pull request why it changes nothing. This report is advisory and never fails a check (docs/regression-confidence.md).",
    "",
  );
  if (survived.length > 0) {
    out.push("### Survived", "", "| Where | Break | Original | Mutated | Tests run |", "| --- | --- | --- | --- | --- |");
    for (const o of survived) out.push(`| ${where(o)} | ${label(o)} | ${code(o.original)} | ${code(o.mutated)} | ${tests(o)} |`);
    out.push("");
  }
  if (unreached.length > 0) {
    out.push("### No test reached the line", "", `Not run by the test files nearest the changed files (${run.mappedTests} mapped).`, "", "| Where | Break | Original | Mutated |", "| --- | --- | --- | --- |");
    for (const o of unreached) out.push(`| ${where(o)} | ${label(o)} | ${code(o.original)} | ${code(o.mutated)} |`);
    out.push("");
  }
  if (skipped.length > 0 || errors.length > 0) {
    out.push("### Not run", "");
    if (skipped.length > 0) out.push(`- ${plural(skipped.length, "mutant")}: the run's time limit was reached first (${skipped.map((o) => where(o)).join(", ")}).`);
    for (const o of errors) out.push(`- ${where(o)} ${label(o)}: the test run did not report.`);
    out.push("");
  }
  if (run.baselineFailed.length > 0) {
    out.push(`Tests that failed with no mutant applied were left out, in ${plural(run.baselineFailed.length, "file")}: ${run.baselineFailed.map((t) => code(t)).join(", ")}.`, "");
  }
  if (killed.length > 0) {
    out.push(`<details><summary>Killed (${killed.length})</summary>`, "", "| Where | Break | Mutated | Killed by |", "| --- | --- | --- | --- |");
    for (const o of killed) out.push(`| ${where(o)} | ${label(o)} | ${code(o.mutated)} | ${o.status === "timeout" ? "timed out" : o.killedBy ? cell(o.killedBy) : "a failing test"} |`);
    out.push("", "</details>", "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
