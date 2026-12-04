/**
 * GitHub repositories for cloud tasks (Claude Managed Agents).
 *
 * A cloud task may work on one repository from the owner's list
 * (`managedAgents.repos`). The repository is mounted with the platform's
 * `github_repository` resource: Anthropic clones it into the sandbox, and
 * its git proxy adds the token to the sandbox's git traffic on its own
 * side. The token comes from the keychain (one fine-grained PAT per
 * repository, stored with request_credential) and goes only to that
 * resource and to this file's GitHub client. It is never in a brief, a
 * prompt, a tool result, a log line or this process's environment.
 *
 * What Tomo can hold the line on, and what it can't:
 * - It picks the repository, the checkout and the token. A repository off
 *   the list, or one with no token in the keychain, is refused at spawn.
 * - A repository marked `read` must have a token that can't push (probed at
 *   spawn). One marked `write` must have a token that can.
 * - Pull requests are opened here (open_pr), by this process, with the same
 *   token: only on the task's own repository, only from a branch the task
 *   pushed under its own prefix, never into that branch, and never merged.
 * - A token that can push can push to any branch, from the sandbox, and
 *   Tomo can't see that traffic. So a `write` repository's default branch
 *   must be under a ruleset that requires a pull request (or blocks
 *   updates) and that this token's user can't bypass for a push, checked at
 *   spawn, unless the owner turns that check off for it
 *   (`allowUnprotected`). Classic branch protection doesn't count: admins
 *   bypass it by default. Other branches stay pushable. Whether the default
 *   branch moved while the task ran is checked again when it finishes.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { registerSecretValue, scrubKnownSecrets } from "../../credentials/redactor.js";
import { log } from "../../logger.js";
import type { ManagedRepoState } from "../subsessions/types.js";
import type { TaskToolDefinition } from "./tools.js";
import { repoKey, validBranchName, repoCredentialName, type ManagedRepoEntry } from "./repo-names.js";

export { REPO_RE, repoCredentialName, repoKey, validBranchName, type ManagedRepoEntry } from "./repo-names.js";

/** The branch prefix a write task may push under: tomo/<task id>-<6 hex>. */
export function pushPrefixFor(taskId: string, nonce = randomBytes(3).toString("hex")): string {
  return `tomo/${taskId}-${nonce}`;
}

/** The task's own branches: the prefix itself, or the prefix and a `-suffix`. */
export function isOwnBranch(prefix: string, branch: string): boolean {
  return branch === prefix || (branch.startsWith(`${prefix}-`) && validBranchName(branch));
}

// ---------------------------------------------------------------------------
// GitHub REST, with one token
// ---------------------------------------------------------------------------

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface GitHubPull { number: number; url: string; head: string; base: string }

/** The few GitHub REST calls Tomo makes for a cloud task's repository. */
export interface GitHubApi {
  getRepo(repo: string): Promise<{ fullName: string; defaultBranch: string; archived: boolean }>;
  /** undefined: no such branch. */
  getBranch(repo: string, branch: string): Promise<{ sha: string; protected: boolean } | undefined>;
  /** The ruleset rules that apply to a branch; empty when none, or when they can't be read. */
  branchRules(repo: string, branch: string): Promise<Array<{ type: string; rulesetId?: number }>>;
  /** Whether the token's user may bypass a ruleset: "always", "pull_requests_only", "never"; undefined when unknown. */
  rulesetBypass(repo: string, rulesetId: number): Promise<string | undefined>;
  /**
   * Whether the token may write the repository's contents, found without
   * writing anything: creating a ref at an object that doesn't exist is
   * refused before validation (403) when it may not, after (422) when it may.
   */
  canPush(repo: string): Promise<boolean | undefined>;
  /** Pull requests (any state) from this head branch. */
  pullsFrom(repo: string, head: string): Promise<GitHubPull[]>;
  /** Branch names under `refs/heads/<prefix>`. */
  branchesUnder(repo: string, prefix: string): Promise<string[]>;
  openPulls(repo: string, head: string): Promise<GitHubPull[]>;
  createPull(repo: string, pr: { title: string; body: string; head: string; base: string; draft?: boolean }): Promise<GitHubPull>;
}

const API = "https://api.github.com";
const TIMEOUT_MS = 20_000;

/** Path segments of a branch name, each escaped (a name may hold slashes). */
const branchPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/**
 * The real client. The token goes in the Authorization header and nowhere
 * else; an error carries GitHub's own message (scrubbed of known secrets),
 * never the request.
 */
export function createGitHubApi(token: string, fetchImpl: typeof fetch = fetch): GitHubApi {
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> => {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tomo",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let data: unknown;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
    return { status: res.status, data };
  };
  const fail = (status: number, data: unknown): never => {
    const message = data && typeof data === "object" && typeof (data as { message?: unknown }).message === "string" ? (data as { message: string }).message : `HTTP ${status}`;
    const errors = data && typeof data === "object" && Array.isArray((data as { errors?: unknown }).errors)
      ? (data as { errors: Array<{ message?: unknown }> }).errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter(Boolean)
      : [];
    throw new GitHubError(status, scrubKnownSecrets([message, ...errors].join(": ")).slice(0, 500));
  };
  /** Every page (100 a page, at most 10 pages) of a head branch's pull requests. */
  const pulls = async (repo: string, head: string, state: "open" | "all"): Promise<GitHubPull[]> => {
    const owner = repo.split("/")[0];
    const out: GitHubPull[] = [];
    for (let page = 1; page <= 10; page++) {
      const { status, data } = await call("GET", `/repos/${repo}/pulls?state=${state}&per_page=100&page=${page}&head=${encodeURIComponent(`${owner}:${head}`)}`);
      if (status !== 200) return fail(status, data);
      const rows = Array.isArray(data) ? data : [];
      out.push(...rows.map((p) => pull(p as Record<string, unknown>)));
      if (rows.length < 100) break;
    }
    return out;
  };
  const pull = (p: Record<string, unknown>): GitHubPull => ({
    number: Number(p.number),
    url: String(p.html_url),
    head: String((p.head as { ref?: unknown } | undefined)?.ref ?? ""),
    base: String((p.base as { ref?: unknown } | undefined)?.ref ?? ""),
  });
  return {
    async getRepo(repo) {
      const { status, data } = await call("GET", `/repos/${repo}`);
      if (status !== 200) return fail(status, data);
      const d = data as Record<string, unknown>;
      return { fullName: String(d.full_name), defaultBranch: String(d.default_branch), archived: d.archived === true };
    },
    async getBranch(repo, branch) {
      const { status, data } = await call("GET", `/repos/${repo}/branches/${branchPath(branch)}`);
      if (status === 404) return undefined;
      if (status !== 200) return fail(status, data);
      const d = data as { commit?: { sha?: unknown }; protected?: unknown; name?: unknown };
      // GitHub answers a renamed branch with the new one: not the branch asked for.
      if (typeof d.name === "string" && d.name !== branch) return undefined;
      return { sha: String(d.commit?.sha ?? ""), protected: d.protected === true };
    },
    async branchRules(repo, branch) {
      const { status, data } = await call("GET", `/repos/${repo}/rules/branches/${branchPath(branch)}`);
      if (status !== 200 || !Array.isArray(data)) return [];
      return data
        .filter((r): r is { type: string; ruleset_id?: unknown } => !!r && typeof r === "object" && typeof (r as { type?: unknown }).type === "string")
        .map((r) => ({ type: r.type, ...(Number.isInteger(r.ruleset_id) ? { rulesetId: r.ruleset_id as number } : {}) }));
    },
    async rulesetBypass(repo, rulesetId) {
      const { status, data } = await call("GET", `/repos/${repo}/rulesets/${rulesetId}`);
      if (status !== 200 || !data || typeof data !== "object") return undefined;
      const v = (data as { current_user_can_bypass?: unknown }).current_user_can_bypass;
      return typeof v === "string" ? v : undefined;
    },
    async canPush(repo) {
      const { status, data } = await call("POST", `/repos/${repo}/git/refs`, { ref: "refs/heads/tomo-permission-probe", sha: "0".repeat(40) });
      if (status === 422) return true;
      // Only GitHub's own "this token may not" counts as no: a rate limit or
      // anything else is a 403 too, and must not let a token that can push
      // pass as read-only.
      const message = data && typeof data === "object" && typeof (data as { message?: unknown }).message === "string" ? (data as { message: string }).message : "";
      if (status === 403 && /resource not accessible by (personal access token|integration)/i.test(message)) return false;
      return undefined;
    },
    async branchesUnder(repo, prefix) {
      const { status, data } = await call("GET", `/repos/${repo}/git/matching-refs/heads/${branchPath(prefix)}`);
      if (status !== 200) return fail(status, data);
      return (Array.isArray(data) ? data : [])
        .map((r) => String((r as { ref?: unknown }).ref ?? "").replace(/^refs\/heads\//, ""))
        .filter((name) => name === prefix || name.startsWith(`${prefix}-`));
    },
    pullsFrom: (repo, head) => pulls(repo, head, "all"),
    openPulls: (repo, head) => pulls(repo, head, "open"),
    async createPull(repo, pr) {
      const { status, data } = await call("POST", `/repos/${repo}/pulls`, {
        title: pr.title, body: pr.body, head: pr.head, base: pr.base,
        ...(pr.draft ? { draft: true } : {}),
        maintainer_can_modify: false,
      });
      if (status !== 201) return fail(status, data);
      return pull(data as Record<string, unknown>);
    },
  };
}

// ---------------------------------------------------------------------------
// Spawn: is this repository allowed, and is it set up?
// ---------------------------------------------------------------------------

export interface RepoDeps {
  /** The owner's list, keyed by lower-case owner/name. */
  repos(): Readonly<Record<string, ManagedRepoEntry>>;
  /** The token in the keychain under this name; null when there is none. */
  readToken(name: string): Promise<string | null>;
  /** Tests inject a fake; default: the real client. */
  github?(token: string): GitHubApi;
}

/** What task_spawn passes on for a repository (the record keeps it; the token stays in the keychain). */
export type RepoSpawn = Omit<ManagedRepoState, "pushPrefix" | "pullRequests">;

const patHowTo = (repo: string, access: "read" | "write") => access === "write"
  ? `a fine-grained personal access token with access to ${repo} alone, Contents: Read and write, and Pull requests: Read and write (for open_pr); expiry 30–90 days`
  : `a fine-grained personal access token with access to ${repo} alone and Contents: Read-only; expiry 30–90 days`;

async function tokenFor(deps: RepoDeps, credential: string): Promise<{ token: string; gh: GitHubApi } | undefined> {
  const token = await deps.readToken(credential);
  if (!token) return undefined;
  registerSecretValue(token, credential);
  return { token, gh: (deps.github ?? createGitHubApi)(token) };
}

/**
 * Check a repository a cloud task is to work on: on the list, its token in
 * the keychain and able to see it, the checkout there, the token's push
 * right matching the access the list gives, and (write) the default
 * branch protected. Never throws.
 */
export async function checkRepo(deps: RepoDeps, repo: string, branch?: string): Promise<{ ok: true; repo: RepoSpawn } | { ok: false; error: string }> {
  const key = repoKey(repo);
  if (!key) return { ok: false, error: `"${repo}" is not a GitHub repository name (owner/name)` };
  const entry = deps.repos()[key];
  if (!entry) {
    return { ok: false, error: `${key} is not on the cloud tasks' repository list. Add it to managedAgents.repos in the config ({"${key}": {"access": "read"}}, or "write" to let tasks push branches and open pull requests), and store its token` };
  }
  if (branch !== undefined && !validBranchName(branch)) return { ok: false, error: `"${branch}" is not a branch name Tomo accepts` };
  const credential = repoCredentialName(key, entry);
  if (!credential) return { ok: false, error: `${key} needs a credential name: set managedAgents.repos["${key}"].credential (lower-case letters, digits, . _ -, at most 64)` };
  try {
    const t = await tokenFor(deps, credential);
    if (!t) {
      return { ok: false, error: `there is no GitHub token in the keychain under "${credential}". Ask the owner to store ${patHowTo(key, entry.access)}, with request_credential under that name` };
    }
    const info = await t.gh.getRepo(key).catch((err: unknown) => {
      if (err instanceof GitHubError && (err.status === 401 || err.status === 403 || err.status === 404)) return undefined;
      throw err;
    });
    if (!info) return { ok: false, error: `the token under "${credential}" can't see ${key} (wrong repository, expired, or without access to it). Ask the owner to store a new one: ${patHowTo(key, entry.access)}` };
    if (info.archived) return { ok: false, error: `${info.fullName} is archived: nothing can be pushed to it` };
    const checkout = branch ?? info.defaultBranch;
    if (branch !== undefined && !(await t.gh.getBranch(key, branch))) return { ok: false, error: `${info.fullName} has no branch "${branch}"` };
    const canPush = await t.gh.canPush(key);
    if (canPush === undefined) return { ok: false, error: `Tomo couldn't tell whether the token under "${credential}" can push to ${info.fullName}. Try again in a minute` };
    if (entry.access === "read" && canPush) {
      return { ok: false, error: `the token under "${credential}" can push to ${info.fullName}, which is on the list as read-only. Store a read-only token there (${patHowTo(key, "read")}), or mark the repository "write"` };
    }
    if (entry.access === "write" && !canPush) {
      return { ok: false, error: `the token under "${credential}" can't push to ${info.fullName} (it needs Contents: Read and write). Ask the owner to store a new one: ${patHowTo(key, "write")}` };
    }
    let defaultHeadAtStart: string | undefined;
    if (entry.access === "write") {
      const head = await t.gh.getBranch(key, info.defaultBranch);
      // Without where it stood, the report couldn't tell whether the task moved it.
      if (!head?.sha) return { ok: false, error: `Tomo couldn't read ${info.fullName}'s default branch ${info.defaultBranch}. Try again in a minute` };
      defaultHeadAtStart = head.sha;
      if (!entry.allowUnprotected && !(await guardsDefaultBranch(t.gh, key, info.defaultBranch))) {
        return { ok: false, error: `the default branch ${info.defaultBranch} of ${info.fullName} has no ruleset that stops this token from pushing to it. The token can push any branch from the cloud sandbox, where Tomo can't stop it, so ${info.defaultBranch} needs a ruleset that requires a pull request (repository Settings → Rules → Rulesets → New branch ruleset, target the default branch, "Require a pull request before merging"), with the owner not on its bypass list (classic branch protection doesn't count: admins bypass it). Or, if the owner accepts the risk, set "allowUnprotected": true for it in managedAgents.repos` };
      }
    }
    return {
      ok: true,
      repo: {
        name: info.fullName, access: entry.access, checkout, defaultBranch: info.defaultBranch, credential,
        ...(defaultHeadAtStart ? { defaultHeadAtStart } : {}),
      },
    };
  } catch (err) {
    return { ok: false, error: `Tomo couldn't check ${key} on GitHub: ${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}. Try again in a minute` };
  }
}

/**
 * Whether a ruleset keeps this token from pushing to the branch: a
 * `pull_request` or `update` rule whose ruleset the token's user can't
 * bypass for a push ("never", or "pull_requests_only": only by merging).
 */
async function guardsDefaultBranch(gh: GitHubApi, repo: string, branch: string): Promise<boolean> {
  const rules = (await gh.branchRules(repo, branch)).filter((r) => (r.type === "pull_request" || r.type === "update") && r.rulesetId !== undefined);
  for (const id of new Set(rules.map((r) => r.rulesetId!))) {
    const bypass = await gh.rulesetBypass(repo, id);
    if (bypass === "never" || bypass === "pull_requests_only") return true;
  }
  return false;
}

/**
 * The token to mount a task's repository with, checked again right before
 * the session is created: the repository still on the list with the same
 * access and credential, and the token now in the keychain still pushing
 * exactly when that access says so (it may have been replaced since spawn).
 */
export async function mountToken(deps: RepoDeps, repo: ManagedRepoState): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const key = repoKey(repo.name);
  const entry = key ? deps.repos()[key] : undefined;
  if (!key || !entry) return { ok: false, error: `${repo.name} is no longer on the cloud tasks' repository list` };
  if (entry.access !== repo.access || repoCredentialName(key, entry) !== repo.credential) {
    return { ok: false, error: `${repo.name}'s entry on the repository list changed since the task was spawned (access or credential); spawn it again` };
  }
  const t = await tokenFor(deps, repo.credential);
  if (!t) return { ok: false, error: `no GitHub token in the keychain under "${repo.credential}" for ${repo.name}` };
  const canPush = await t.gh.canPush(key);
  if (canPush === undefined) throw new Error(`couldn't tell whether the token under "${repo.credential}" can push to ${repo.name}`);
  if (canPush !== (repo.access === "write")) {
    return { ok: false, error: `the token under "${repo.credential}" ${canPush ? "can push to" : "can't push to"} ${repo.name}, which is listed as ${repo.access}; store the right one and spawn again` };
  }
  // The guard on the default branch, again, as this token sees it now (the
  // token, the ruleset or the default branch may have changed since spawn).
  if (repo.access === "write" && !entry.allowUnprotected) {
    const info = await t.gh.getRepo(key);
    if (!(await guardsDefaultBranch(t.gh, key, info.defaultBranch))) {
      return { ok: false, error: `${repo.name}'s default branch ${info.defaultBranch} is no longer under a ruleset that stops the token under "${repo.credential}" from pushing to it` };
    }
  }
  return { ok: true, token: t.token };
}

/** The github_repository resource a session mounts the task's repository with. */
export function repoResource(repo: Pick<ManagedRepoState, "name" | "checkout">, token: string) {
  return {
    type: "github_repository" as const,
    url: `https://github.com/${repo.name}`,
    authorization_token: token,
    checkout: { type: "branch" as const, name: repo.checkout },
  };
}

/** Where the repository is in the sandbox (the platform's default mount). */
export const repoMountPath = (repo: Pick<ManagedRepoState, "name">) => `/workspace/${repo.name.split("/")[1]}`;

// ---------------------------------------------------------------------------
// open_pr, and the repository's state for the report
// ---------------------------------------------------------------------------

export interface TaskRepoDeps extends RepoDeps {
  /** The task's repository, as its record keeps it. */
  repoOf(key: string): ManagedRepoState | undefined;
  /** Note a pull request on the record (persisted before it returns). */
  notePull(key: string, pr: GitHubPull): void;
  /** Note a head branch a pull request is about to be opened from (persisted before it returns): the report finds its PR even if the answer is lost. */
  noteHead(key: string, head: string): void;
}

const MAX_PULLS = 5;

/** The open_pr custom tool of a cloud task (refused unless the task may push to a repository). */
export function openPrTool(deps: TaskRepoDeps, key: string): TaskToolDefinition {
  const fail = (text: string) => ({ content: [{ type: "text", text: `open_pr failed: ${text}` }], isError: true });
  return {
    name: "open_pr",
    description: "Open a pull request on the task's repository, from a branch you pushed under your own prefix (the start message names both). Tomo opens it for you; it never merges. Only when the start message says you may push.",
    inputSchema: {
      title: z.string().min(1).max(256),
      body: z.string().max(20000).describe("What changed and why; how it was checked."),
      head: z.string().min(1).max(200).describe("The branch you pushed: your prefix, or your prefix and a -suffix."),
      base: z.string().min(1).max(200).optional().describe("The branch to merge into. Default: the branch the repository was checked out at."),
      draft: z.boolean().optional(),
    },
    handler: (async (args: { title: string; body: string; head: string; base?: string; draft?: boolean }) => {
      const repo = deps.repoOf(key);
      if (!repo || repo.access !== "write" || !repo.pushPrefix) return fail("this task has no repository it may push to.");
      const head = args.head.trim();
      const base = (args.base ?? repo.checkout).trim();
      if (!isOwnBranch(repo.pushPrefix, head)) return fail(`head must be a branch you pushed under your prefix: ${repo.pushPrefix} (or ${repo.pushPrefix}-something).`);
      if (!validBranchName(base) || base === head || isOwnBranch(repo.pushPrefix, base)) return fail(`base must be another branch of ${repo.name}, such as ${repo.checkout}.`);
      if ((repo.pullRequests?.length ?? 0) >= MAX_PULLS && !repo.pullRequests?.some((p) => p.head === head)) return fail(`this task has opened ${MAX_PULLS} pull requests already.`);
      try {
        const t = await tokenFor(deps, repo.credential);
        if (!t) return fail(`the repository's token is no longer in the keychain. Say so in your report.`);
        if (!(await t.gh.getBranch(repo.name, head))) return fail(`${repo.name} has no branch ${head}. Push it first (git push origin HEAD:${head}).`);
        if (!(await t.gh.getBranch(repo.name, base))) return fail(`${repo.name} has no branch ${base}.`);
        // Asked again (a lost answer, a restart): the one already open is the answer.
        const existing = (await t.gh.openPulls(repo.name, head)).find((p) => p.base === base);
        if (!existing) deps.noteHead(key, head);
        const pr = existing ?? await t.gh.createPull(repo.name, { title: args.title, body: args.body, head, base, ...(args.draft ? { draft: true } : {}) });
        deps.notePull(key, pr);
        log.info({ key, repo: repo.name, pr: pr.number, head, base }, existing ? "Cloud task: pull request already open" : "Cloud task: pull request opened");
        return { content: [{ type: "text", text: `${existing ? "Already open" : "Opened"}: #${pr.number} ${pr.url} (${head} → ${base}). Put the link in your report.` }] };
      } catch (err) {
        return fail(err instanceof GitHubError ? `GitHub said: ${err.message} (HTTP ${err.status}).` : `${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}.`);
      }
    }) as TaskToolDefinition["handler"],
  };
}

/**
 * What the report says about the repository, added by Tomo: the branches
 * the task pushed, its pull requests, and whether the default branch moved
 * while it ran. Never throws; a check that fails says so.
 */
export async function repoSummary(deps: RepoDeps, repo: ManagedRepoState): Promise<string> {
  const lines = [`[Tomo] Repository ${repo.name} (${repo.access === "write" ? "push allowed" : "read-only"}, checked out at ${repo.checkout}):`];
  if (repo.access === "write" && repo.pushPrefix) {
    try {
      const t = await tokenFor(deps, repo.credential);
      if (!t) throw new Error("its token is no longer in the keychain");
      const branches = await t.gh.branchesUnder(repo.name, repo.pushPrefix);
      lines.push(`- Branches pushed under its prefix ${repo.pushPrefix}: ${branches.length > 0 ? branches.join(", ") : "none"} (it could push other branches too; Tomo doesn't see those)`);
      // From GitHub, not only from the record: a PR opened by a call a restart
      // cut short is listed too, even when its branch is gone by now.
      const pulls = new Map((repo.pullRequests ?? []).map((p) => [p.number, p]));
      const heads = new Set([...branches, ...(repo.prHeads ?? []), ...(repo.pullRequests ?? []).map((p) => p.head)]);
      for (const branch of heads) for (const p of await t.gh.pullsFrom(repo.name, branch)) if (!pulls.has(p.number)) pulls.set(p.number, p);
      for (const pr of [...pulls.values()].sort((a, b) => a.number - b.number)) lines.push(`- Pull request #${pr.number}: ${pr.url} (${pr.head} → ${pr.base})`);
      if (pulls.size === 0) lines.push("- Pull requests: none");
      const head = await t.gh.getBranch(repo.name, repo.defaultBranch);
      if (!head) {
        lines.push(`- WARNING: Tomo couldn't read the default branch ${repo.defaultBranch} (deleted or renamed?), so it can't tell whether the task pushed to it.`);
      } else if (repo.defaultHeadAtStart && head.sha !== repo.defaultHeadAtStart) {
        lines.push(`- WARNING: the default branch ${repo.defaultBranch} moved while the task ran (${repo.defaultHeadAtStart.slice(0, 7)} → ${head.sha.slice(0, 7)}). Check that the task did not push to it.`);
      } else if (repo.defaultHeadAtStart) {
        lines.push(`- Default branch ${repo.defaultBranch}: unchanged`);
      } else {
        lines.push(`- WARNING: Tomo has no record of where the default branch ${repo.defaultBranch} stood at the start, so it can't tell whether the task pushed to it.`);
      }
    } catch (err) {
      for (const pr of repo.pullRequests ?? []) lines.push(`- Pull request #${pr.number}: ${pr.url} (${pr.head} → ${pr.base})`);
      lines.push(`- Tomo couldn't check the branches on GitHub: ${err instanceof Error ? scrubKnownSecrets(err.message) : "unknown error"}`);
    }
  }
  return lines.join("\n");
}

/**
 * A cloud task's custom tools: its task_* tools, with task_finish adding
 * what the repository holds to the report, and open_pr (refused unless the
 * task may push).
 */
export function withRepoTools(tools: readonly TaskToolDefinition[], key: string, deps: TaskRepoDeps): TaskToolDefinition[] {
  return [
    ...tools.map((t) => (t.name === "task_finish"
      ? withRepoSummary(t, async () => { const repo = deps.repoOf(key); return repo ? repoSummary(deps, repo) : undefined; })
      : t)),
    openPrTool(deps, key),
  ];
}

/** task_finish with the repository's state added to the report (the tool is otherwise the same). */
export function withRepoSummary(tool: TaskToolDefinition, summary: () => Promise<string | undefined>): TaskToolDefinition {
  return {
    ...tool,
    handler: (async (args: { report: string; owner_action?: string }, extra: unknown) => {
      const added = await summary().catch(() => undefined);
      return tool.handler((added ? { ...args, report: `${args.report}\n\n${added}` } : args) as never, extra);
    }) as TaskToolDefinition["handler"],
  };
}
