/**
 * What a change weakens in the tests (`npm run tests:weakened -- --base origin/main`):
 * test files and tests removed, skips added, assertions that fell, fixtures and
 * snapshots rewritten, one-way baselines moved the wrong way, lint rules
 * loosened. It compares the head with its merge base, reading both trees from
 * git, so it needs no network and takes seconds. docs/regression-confidence.md
 * says what counts and how a PR states its reasons.
 *
 * In CI (the `static` job) it reads the pull request's description from the
 * event payload and fails when a kind of finding has no reason under
 * `## Tests weakened`. A push, or a run with no pull request, reports only, as
 * does a Dependabot PR. It also lists the paths that need a person's review
 * (weakened-tests/hard-to-undo.json); that never fails the check.
 *
 * On a pull request CI runs the target branch's copy of this script, so editing
 * it does not change the verdict; a change to the guard's own files is a
 * finding and needs a reason. That is all it holds: the workflow file comes
 * from the pull request, which can skip or delete the step, and earlier steps
 * run the PR's code. It makes a weakening visible and costs the author one
 * line to explain; the control is the person who reads the summary and the
 * reasons.
 *
 *   --base <rev>        what to compare with (its merge base with --head); default origin/main
 *   --head <rev>        default HEAD
 *   --body-file <file>  read reasons from this file and fail as on a pull request
 *   --marker-only       print only whether the change needs a person's review (no typescript needed)
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { analyse, needsReview } from "./weakened-tests/detect.mjs";
import { report, statedReasons } from "./weakened-tests/report.mjs";

/** @typedef {import("./weakened-tests/detect.mjs").Change} Change */
/** @typedef {import("./weakened-tests/detect.mjs").Tree} Tree */

const AREAS = JSON.parse(readFileSync(join(import.meta.dirname, "weakened-tests", "hard-to-undo.json"), "utf8"));

/** @param {string} cwd @param {string[]} args */
function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, encoding: "buffer", input: input === undefined ? undefined : Buffer.from(input), maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

/** The changed paths between two commits, with lines added and deleted. @returns {Change[]} */
export function gitChanges(cwd, from, to) {
  const status = git(cwd, ["diff", "--no-renames", "--name-status", "-z", from, to]).toString("utf8").split("\0");
  const numstat = git(cwd, ["diff", "--no-renames", "--numstat", "-z", from, to]).toString("utf8").split("\0");
  /** @type {Map<string, { added: number, deleted: number }>} */
  const lines = new Map();
  for (const entry of numstat) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(entry);
    if (m) lines.set(m[3], { added: m[1] === "-" ? NaN : Number(m[1]), deleted: m[2] === "-" ? NaN : Number(m[2]) });
  }
  /** @type {Change[]} */
  const changes = [];
  for (let i = 0; i + 1 < status.length; i += 2) {
    const letter = status[i].charAt(0);
    const path = status[i + 1];
    const kind = letter === "A" ? "A" : letter === "D" ? "D" : "M";
    changes.push({ path, status: kind, ...(lines.get(path) ?? { added: 0, deleted: 0 }) });
  }
  return changes;
}

/** A commit's tree, read through one `git cat-file --batch` for the paths asked for up front. @returns {Tree & { prefetch(paths: string[]): void }} */
export function gitTree(cwd, rev) {
  /** @type {Map<string, string | undefined>} */
  const cache = new Map();
  const prefetch = (paths) => {
    // `cat-file --batch` reads one path per line: a path holding a newline is not read.
    for (const p of paths) if (p.includes("\n")) cache.set(p, undefined);
    const wanted = [...new Set(paths)].filter((p) => !cache.has(p));
    if (wanted.length === 0) return;
    const out = git(cwd, ["cat-file", "--batch"], wanted.map((p) => `${rev}:${p}\n`).join(""));
    let at = 0;
    for (const path of wanted) {
      const eol = out.indexOf(10, at);
      const header = out.subarray(at, eol).toString("utf8");
      const m = /^\S+ (\w+) (\d+)$/.exec(header);
      if (!m) { cache.set(path, undefined); at = eol + 1; continue; }
      const size = Number(m[2]);
      cache.set(path, m[1] === "blob" ? out.subarray(eol + 1, eol + 1 + size).toString("utf8") : undefined);
      at = eol + 1 + size + 1;
    }
  };
  return {
    prefetch,
    read(path) {
      if (!cache.has(path)) prefetch([path]);
      return cache.get(path);
    },
    grep(pattern, prefix) {
      try {
        const out = git(cwd, ["grep", "-l", "-E", pattern.source, rev, "--", prefix]).toString("utf8");
        return out.split("\n").filter(Boolean).map((line) => line.slice(rev.length + 1));
      } catch (error) {
        if (/** @type {{ status?: number }} */ (error).status === 1) return [];
        throw error;
      }
    },
  };
}

/** The repository's own typescript (CI runs this script from outside it), else the one beside the script. */
function loadTypeScript(cwd) {
  try {
    return createRequire(join(resolve(cwd), "package.json"))("typescript");
  } catch {
    return createRequire(import.meta.url)("typescript");
  }
}

/** The pull request event's description, or why there is none to read. */
function pullRequestBody(env) {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) return { enforce: false, body: undefined, note: undefined };
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const pr = event.pull_request ?? {};
  if (pr.user?.login === "dependabot[bot]") return { enforce: false, body: undefined, note: "Reported only: a Dependabot pull request." };
  return { enforce: true, body: typeof pr.body === "string" ? pr.body : "", note: undefined };
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env @param {string} cwd @returns {number} the exit code */
export function main(argv, env = process.env, cwd = process.cwd()) {
  const { values } = parseArgs({ args: argv, options: { base: { type: "string", default: "origin/main" }, head: { type: "string", default: "HEAD" }, "body-file": { type: "string" }, "marker-only": { type: "boolean", default: false } } });
  const commit = (rev) => {
    try {
      return git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).toString("utf8").trim();
    } catch {
      throw new Error(`not a commit here: ${rev}`);
    }
  };
  const head = commit(values.head);
  const target = commit(values.base);
  let from = target;
  let baseNote;
  try {
    from = git(cwd, ["merge-base", target, head]).toString("utf8").trim();
  } catch {
    // A shallow clone may not reach it. The target's tip then stands in, and
    // whatever the target gained since the head branched shows as the head's doing.
    const warning = `No merge base of ${values.base} and ${values.head} (a shallow clone?): comparing with ${values.base} itself, so its own newer changes show as findings.`;
    process.stderr.write(`${env.GITHUB_ACTIONS ? "::warning::" : "warning: "}${warning}\n`);
    baseNote = `**Warning:** ${warning}`;
  }
  const changes = gitChanges(cwd, from, head);

  if (values["marker-only"]) {
    const review = needsReview(changes.map((c) => c.path), AREAS);
    process.stdout.write(review.length > 0 ? `Needs a person's review: ${review.map((r) => r.reason).join("; ")}\n` : "No path that needs a person's review.\n");
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `needs-review=${review.length > 0}\n`);
    return 0;
  }

  const ts = loadTypeScript(cwd);
  const base = gitTree(cwd, from);
  const tree = gitTree(cwd, head);
  const paths = changes.map((c) => c.path);
  base.prefetch(paths);
  tree.prefetch(paths);
  const { findings, review } = analyse({ changes, base, head: tree, areas: AREAS, ts });

  const pr = values["body-file"] ? { enforce: true, body: readFileSync(values["body-file"], "utf8"), note: undefined } : pullRequestBody(env);
  const result = report({ findings, review, reasons: statedReasons(pr.body), enforce: pr.enforce, note: [baseNote, pr.note].filter(Boolean).join("\n\n") || undefined });
  process.stdout.write(result.markdown);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, result.markdown);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `needs-review=${review.length > 0}\n`);
  if (result.fail) process.stderr.write(`Tests weakened with no reason stated: ${result.missing.join(", ")}\n`);
  return result.fail ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) process.exitCode = main(process.argv.slice(2));
