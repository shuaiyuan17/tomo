import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { compactSessionGated, type CompactRequest, type CompactResult, type StagedRewrite } from "./compact.js";

/**
 * Before publishing a rewrite, the SDK's own loader (`getSessionMessages`)
 * reads the staged file from a throwaway sibling project dir: only the loader
 * can say what it will resume (a broken link makes it silently drop
 * everything before). Intact means: the new block is on the chain, no removed
 * event is, every kept chain event still is in order, and no kept event
 * anywhere points at a removed parent. Fails closed: an empty or throwing
 * read, or a range off the current chain, refuses (src/lcm/AGENTS.md).
 */

export interface ChainCheckOptions {
  /** Tomo's workspace: the `dir` the SDK resolves the session under. */
  workspaceDir: string;
  /** Once aborted, the rewrite is refused at its publication gate (shutdown). */
  signal?: AbortSignal;
  /** @internal Test seam: the loader to check with. Defaults to the SDK's. */
  loadChain?: (sessionId: string, dir: string) => Promise<SessionMessage[]>;
}

export interface ChainVerdict {
  ok: boolean;
  problems: string[];
  /** Kept chain events expected after the summary (the fresh tail), and how many the loader still returns. */
  tailExpected: number;
  tailFound: number;
}

const sdkLoadChain = (sessionId: string, dir: string) => getSessionMessages(sessionId, { dir });

/** Suffix of the throwaway workspace path / project directory a staged rewrite is loaded from. */
const VERIFY_MARK = "-lcm-verify-";
/** A verify dir is `<project dir>-lcm-verify-<32 hex>` holding this marker; nothing else is ever swept. */
const VERIFY_MARKER_FILE = ".tomo-lcm-verify";
const VERIFY_SUFFIX_RE = /^-lcm-verify-[0-9a-f]{32}$/;
const VERIFY_DIR_MAX_AGE_MS = 60 * 60 * 1000;

/** Pure. */
export function checkRewrittenChain(args: {
  before: readonly string[];
  after: readonly string[];
  summaryUuid: string;
  /** Loader-visible ids, not file uuids: a queued_command shows under its source_uuid. */
  removedIds: ReadonlySet<string>;
}): ChainVerdict {
  const { before, after, summaryUuid, removedIds } = args;
  const problems: string[] = [];
  const position = new Map<string, number>();
  after.forEach((uuid, i) => { if (!position.has(uuid)) position.set(uuid, i); });

  const firstRemoved = before.findIndex((uuid) => removedIds.has(uuid));
  if (firstRemoved < 0) problems.push("the selected range is not on the current chain");
  const summaryAt = position.get(summaryUuid);
  if (summaryAt === undefined) problems.push("summary block is not on the loaded chain");

  const stillThere = after.filter((uuid) => removedIds.has(uuid));
  if (stillThere.length > 0) problems.push(`${stillThere.length} removed event(s) still on the chain`);

  const head = firstRemoved < 0 ? [] : before.slice(0, firstRemoved);
  const tail = (firstRemoved < 0 ? before : before.slice(firstRemoved)).filter((uuid) => !removedIds.has(uuid));

  const missingHead = head.filter((uuid) => !position.has(uuid));
  if (missingHead.length > 0) problems.push(`${missingHead.length} event(s) before the summary dropped off the chain`);
  const tailFound = tail.filter((uuid) => position.has(uuid)).length;
  if (tailFound < tail.length) problems.push(`fresh tail broken: ${tailFound}/${tail.length} event(s) still on the chain`);

  let last = -1;
  let outOfOrder = false;
  for (const uuid of [...head, ...(summaryAt === undefined ? [] : [summaryUuid]), ...tail]) {
    const at = position.get(uuid);
    if (at === undefined) continue;
    if (at <= last) outOfOrder = true;
    last = at;
  }
  if (outOfOrder) problems.push("surviving events are out of their original order");

  return { ok: problems.length === 0, problems, tailExpected: tail.length, tailFound };
}

/** Exactly `compactSession`'s result once the loader accepts; on any failure the file is untouched. */
export async function compactSessionChecked(req: CompactRequest, opts: ChainCheckOptions): Promise<CompactResult> {
  const loadChain = opts.loadChain ?? sdkLoadChain;
  const refuse = (error: string): CompactResult => ({ success: false, eventsRemoved: 0, eventsAfter: 0, error });

  // Read before the rewrite takes its snapshot: an SDK append that lands in
  // between is then an extra at the end of the staged chain (allowed), never
  // an event the staged copy lacks.
  let before: string[];
  try {
    before = (await loadChain(req.sdkSessionId, opts.workspaceDir)).map((m) => m.uuid);
  } catch (err) {
    return refuseLogged(req, `the SDK could not load the session (${errorMessage(err)})`, refuse);
  }
  if (before.length === 0) {
    return refuseLogged(req, "the SDK loader sees no messages for this session (wrong workspace, or not a session id it accepts)", refuse);
  }

  sweepStaleVerifyDirs(req.sdkSessionsDir);

  return compactSessionGated(req, async (staged) => {
    const startedAt = performance.now();
    if (opts.signal?.aborted) return "Aborted (shutdown); the session file is unchanged.";
    const outcome = await checkStaged(req, opts.workspaceDir, loadChain, before, staged);
    if (opts.signal?.aborted) return "Aborted (shutdown); the session file is unchanged.";
    const checkMs = Math.round(performance.now() - startedAt);
    if (outcome.ok) {
      log.info({ sessionId: req.sdkSessionId, checkMs, tail: outcome.tailExpected }, "Rewrite chain check passed");
      return undefined;
    }
    log.error({
      sessionId: req.sdkSessionId,
      problems: outcome.problems,
      tailExpected: outcome.tailExpected,
      tailFound: outcome.tailFound,
      checkMs,
    }, "Rewrite refused: the SDK loader does not see an intact chain in the staged rewrite");
    return `Chain check failed, rewrite not published (${outcome.problems.join("; ")}). The session file is unchanged.`;
  });
}

function refuseLogged(req: CompactRequest, reason: string, refuse: (error: string) => CompactResult): CompactResult {
  log.error({ sessionId: req.sdkSessionId, reason }, "Rewrite refused: the chain cannot be verified");
  return refuse(`Chain check unavailable, rewrite not published: ${reason}. The session file is unchanged.`);
}

/** Load the staged output from a throwaway project dir with the SDK and compare. */
async function checkStaged(
  req: CompactRequest,
  workspaceDir: string,
  loadChain: (sessionId: string, dir: string) => Promise<SessionMessage[]>,
  before: string[],
  staged: StagedRewrite,
): Promise<ChainVerdict> {
  const fail = (problem: string): ChainVerdict => ({ ok: false, problems: [problem], tailExpected: 0, tailFound: 0 });
  // The SDK turns `dir` into `<projects>/<dir with / and . as ->`. Appending
  // only letters, digits and dashes to the workspace path appends the same to
  // its project dir name, so this sibling is where the SDK will look.
  const mark = `${VERIFY_MARK}${randomUUID().replace(/-/g, "")}`;
  const verifyProjectDir = join(dirname(req.sdkSessionsDir), `${basename(req.sdkSessionsDir)}${mark}`);
  try {
    mkdirSync(verifyProjectDir, { recursive: true });
    writeFileSync(join(verifyProjectDir, VERIFY_MARKER_FILE), "");
    writeFileSync(join(verifyProjectDir, `${req.sdkSessionId}.jsonl`), staged.output);
    let after: string[];
    try {
      after = (await loadChain(req.sdkSessionId, `${workspaceDir}${mark}`)).map((m) => m.uuid);
    } catch (err) {
      return fail(`the SDK could not load the staged rewrite (${errorMessage(err)})`);
    }
    if (after.length === 0) return fail("the SDK loader sees no messages in the staged rewrite");
    const verdict = checkRewrittenChain({ before, after, summaryUuid: staged.summaryUuid, removedIds: staged.removedLoaderIds });
    if (staged.danglingParents === 0) return verdict;
    return { ...verdict, ok: false, problems: [...verdict.problems, `${staged.danglingParents} kept event(s) point at a removed parent`] };
  } catch (err) {
    return fail(`could not stage the rewrite for checking (${errorMessage(err)})`);
  } finally {
    rmSync(verifyProjectDir, { recursive: true, force: true });
  }
}

/**
 * Only an exact `<project dir>-lcm-verify-<32 hex>` holding the marker is
 * ours, or one that exact name left empty (a check killed between its `mkdir`
 * and the marker), which `rmdir` alone removes.
 */
function sweepStaleVerifyDirs(sdkSessionsDir: string, now = Date.now()): void {
  const projects = dirname(sdkSessionsDir);
  const base = basename(sdkSessionsDir);
  let names: string[];
  try { names = readdirSync(projects); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(base) || !VERIFY_SUFFIX_RE.test(name.slice(base.length))) continue;
    const full = join(projects, name);
    try {
      const marked = existsSync(join(full, VERIFY_MARKER_FILE));
      if (!marked && readdirSync(full).length > 0) continue;
      if (now - statSync(full).mtimeMs < VERIFY_DIR_MAX_AGE_MS) continue;
      if (marked) rmSync(full, { recursive: true, force: true });
      else rmdirSync(full);
    } catch { /* raced with another sweep */ }
  }
}
