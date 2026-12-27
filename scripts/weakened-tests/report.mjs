/**
 * The reasons a pull request states for what it weakens, and the report:
 * the job summary's table and the verdict.
 */
import { KINDS } from "./detect.mjs";

/** @typedef {import("./detect.mjs").Finding} Finding */
/** @typedef {import("./detect.mjs").Kind} Kind */

const HEADING = "Tests weakened";

/** A reason that only repeats the template's placeholder, or says nothing. */
const EMPTY_REASON = /^(<[^>]*>|\.{3}|…|tbd|todo|n\/?a|none|-+|yes|ok|okay|done|fine|intended|intentional)[.!]?$/i;

/** Kinds as people may write them: singular, or without "test". */
const KIND_ALIASES = new Map([
  ["deleted test file", "deleted test files"], ["deleted files", "deleted test files"], ["deleted file", "deleted test files"],
  ["removed test", "removed tests"], ["skip", "skips"], ["assertion", "assertions"], ["fixture", "fixtures"], ["baseline", "baselines"],
]);

/**
 * The reasons under `## Tests weakened`, one line per kind (`- removed tests: <why>`).
 * HTML comments are dropped first, so the template's commented example states nothing.
 * @param {string | null | undefined} body @returns {Map<Kind, string>}
 */
export function statedReasons(body) {
  /** @type {Map<Kind, string>} */
  const reasons = new Map();
  if (!body) return reasons;
  const lines = body.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?(-->|$)/g, "").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^#{1,6}\\s*${HEADING}\\s*:?\\s*#*\\s*$`, "i").test(line.trim()));
  if (start < 0) return reasons;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break;
    const m = /^\s*(?:[-*+]|\d+[.)])\s*`?([a-z ]+?)`?\s*:\s*(.*?)\s*$/i.exec(line);
    if (!m) continue;
    const written = m[1].trim().toLowerCase().replace(/\s+/g, " ");
    const kind = /** @type {Kind} */ (KIND_ALIASES.get(written) ?? written);
    if (KINDS.includes(kind) && m[2].length >= 3 && !EMPTY_REASON.test(m[2])) reasons.set(kind, m[2]);
  }
  return reasons;
}

/**
 * @param {{ findings: Finding[], review: { reason: string, paths: string[] }[], reasons: Map<Kind, string>, enforce: boolean, note?: string }} input
 * @returns {{ missing: Kind[], fail: boolean, markdown: string }}
 */
export function report({ findings, review, reasons, enforce, note }) {
  const kinds = KINDS.filter((k) => findings.some((f) => f.kind === k));
  const missing = kinds.filter((k) => !reasons.has(k));
  const fail = enforce && missing.length > 0;
  // A table cell: a backslash is escaped first, or one before a pipe would undo the pipe's escape.
  const cell = (text) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const out = [`## ${HEADING}`, ""];
  if (review.length > 0) {
    out.push(`**Needs a person's review:** ${review.map((r) => r.reason).join("; ")}.`, "");
    for (const r of review) out.push(`- ${r.reason}: ${r.paths.map((p) => `\`${p}\``).join(", ")}`);
    out.push("");
  }
  if (note) out.push(note, "");
  if (findings.length === 0) {
    out.push("Nothing weakened: no test, skip, assertion, fixture, baseline or lint rule.");
    return { missing, fail, markdown: `${out.join("\n")}\n` };
  }
  out.push("| Kind | Findings | Reason |", "| --- | --- | --- |");
  for (const k of kinds) out.push(`| ${k} | ${findings.filter((f) => f.kind === k).length} | ${reasons.has(k) ? cell(reasons.get(k) ?? "") : "**none stated**"} |`);
  out.push("", "| Kind | File | Finding |", "| --- | --- | --- |");
  for (const f of findings) out.push(`| ${f.kind} | \`${cell(f.path)}\` | ${cell(f.detail)} |`);
  out.push("");
  if (missing.length > 0) {
    out.push(
      enforce ? "**This check fails** until the pull request says why, for each kind above with none stated." : "Reported only: there is no pull request description to read reasons from.",
      "",
      `In the description, under \`## ${HEADING}\`, one line per kind:`,
      "",
      "```",
      `## ${HEADING}`,
      ...missing.map((k) => `- ${k}: <why>`),
      "```",
      "",
      "The check reads the description from the event that started the run. After editing it, push again, or close and reopen the pull request; Re-run reads the old description.",
    );
  }
  return { missing, fail, markdown: `${out.join("\n")}\n` };
}
