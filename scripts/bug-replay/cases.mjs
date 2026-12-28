/**
 * The replay's cases (tests/fixtures/bug-replay/cases.json) and what a fix
 * commit says about its own tests. Pure: no git, no file system.
 */
import { UNIT_TEST } from "../mutants/run.mjs";

/** @typedef {{ pr: number, part?: string, commit: string, title: string }} Case */
/** @typedef {{ status: "added" | "modified" | "deleted", path: string, before?: string }} Change */

const E2E_TEST = /^tests\/e2e\/[^/]+\.e2e\.ts$/;

/** `1121a` for a part, `1252` for a whole PR. @param {Case} c */
export const caseId = (c) => `${c.pr}${c.part ?? ""}`;

/**
 * The cases file, checked: every case has a PR number, a full commit, a
 * title, an optional one-letter part, and no two share an id.
 * @param {string} text @returns {Case[]}
 */
export function parseCases(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || !Array.isArray(data.cases)) throw new Error("the cases file has no `cases` list");
  const seen = new Set();
  return data.cases.map((c, i) => {
    const where = `case ${i + 1}`;
    if (!c || typeof c !== "object") throw new Error(`${where}: not an object`);
    if (!Number.isInteger(c.pr) || c.pr <= 0) throw new Error(`${where}: pr is not a PR number`);
    if (typeof c.commit !== "string" || !/^[0-9a-f]{40}$/.test(c.commit)) throw new Error(`${where} (#${c.pr}): commit is not a full sha`);
    if (typeof c.title !== "string" || c.title.trim() === "") throw new Error(`${where} (#${c.pr}): no title`);
    if (c.part !== undefined && (typeof c.part !== "string" || !/^[a-z]$/.test(c.part))) throw new Error(`${where} (#${c.pr}): part is not one letter`);
    const unknown = Object.keys(c).filter((k) => !["pr", "part", "commit", "title"].includes(k));
    if (unknown.length > 0) throw new Error(`${where} (#${c.pr}): unknown field ${unknown.join(", ")}`);
    const id = caseId(c);
    if (seen.has(id)) throw new Error(`${where}: a second case ${id}`);
    seen.add(id);
    return /** @type {Case} */ ({ pr: c.pr, ...(c.part ? { part: c.part } : {}), commit: c.commit, title: c.title });
  });
}

/**
 * The cases a list of selectors names: a PR number (every part of it), a PR
 * with its part (`1121a`), either with a leading `#`, or a commit prefix of
 * at least seven characters.
 * @param {Case[]} cases @param {string[]} selectors @returns {Case[]}
 */
export function pickCases(cases, selectors) {
  const picked = new Set();
  for (const raw of selectors) {
    const s = raw.trim().replace(/^#/, "").toLowerCase();
    const hits = cases.filter((c) => String(c.pr) === s || caseId(c) === s || (s.length >= 7 && /^[0-9a-f]+$/.test(s) && c.commit.startsWith(s)));
    if (hits.length === 0) throw new Error(`no case matches ${raw}`);
    for (const c of hits) picked.add(c);
  }
  return cases.filter((c) => picked.has(c));
}

/**
 * The files a `git diff --name-status -M` lists, as changes; a rename is a
 * change to the new path, whose version before the commit is at the old one.
 * @param {string} nameStatus @returns {Change[]}
 */
export function parseNameStatus(nameStatus) {
  /** @type {Change[]} */
  const out = [];
  for (const line of nameStatus.split("\n")) {
    if (line.trim() === "") continue;
    const [code = "", a = "", b] = line.split("\t");
    if (code === "A") out.push({ status: "added", path: a });
    else if (code === "D") out.push({ status: "deleted", path: a });
    else if (code.startsWith("R") && b) out.push({ status: "modified", path: b, before: a });
    else if (code.startsWith("C") && b) out.push({ status: "added", path: b });
    else out.push({ status: "modified", path: a, before: a });
  }
  return out;
}

/** A test file the default run reads, or a browser test. @param {string} path */
export const isUnitTest = (path) => UNIT_TEST.test(path);
/** @param {string} path */
export const isE2eTest = (path) => E2E_TEST.test(path);

/**
 * Where a test file's version from before the fix runs beside today's: the
 * same folder, so its relative imports and mocks still resolve.
 * @param {string} path
 */
export function beforeName(path) {
  const m = /^(.*?)(\.e2e\.ts|\.(?:test|spec)\.tsx?)$/.exec(path);
  if (!m) throw new Error(`not a test file: ${path}`);
  return `${m[1]}.replay-before${m[2]}`;
}

/**
 * The paths a unified diff names, on either side.
 * @param {string} patch @returns {string[]}
 */
export function patchPaths(patch) {
  const out = new Set();
  for (const line of patch.split("\n")) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) {
      out.add(m[1]);
      out.add(m[2]);
    }
  }
  return [...out].sort();
}
